import { lstat } from "node:fs/promises";
import { dirname, extname, isAbsolute, resolve } from "node:path";
import {
  checkedPath, errorCode, isWithin, ModuleError, type DiagnosticSink, type ProcessControl, type ProcessRunner,
} from "../core-api.js";
import { COMPOSE_LIMITS, type ComposeHooks, type ComposeRequest, type ReelsApi, type VideoProbe } from "./api.js";
import { probeMedia, youtubeDownload, youtubeId } from "./fetch.js";
import type { Job, Jobs } from "./jobs.js";
import { createDigest, preparedWords, type Digest } from "./match.js";
import { renderComposition, scratchDirectory, titleValid, type ComposePart } from "./render/index.js";
import type { ReelsSettings } from "./settings.js";

/** `JobView.videoId` of every compose job: it edits another module's files, not a prepared video. */
export const COMPOSE_VIDEO_ID = "compose";
/** A segment may end this much past the probed duration (container rounding). */
const END_TOLERANCE_SECONDS = 0.05;
const CONTROL = /[\p{Cc}\u2028\u2029]|[\uD800-\uDFFF]/u;
const NO_SCOPE = { ownerId: 0, botId: "", chatId: 0, topicId: null };

export interface ReelsServiceOptions {
  settings: ReelsSettings;
  /** This module's own data folder; trusted callers' roots are its siblings. */
  dataPath: string;
  /** Scratch root (`work/`, emptied at start). */
  workRoot: string;
  jobs: Jobs;
  runner: ProcessRunner;
  /** Aborted when the service stops. */
  signal: AbortSignal;
  diagnostics: DiagnosticSink;
  /** Pauses the job's processes while a voice message is recognised. */
  pausable(): { onSpawn(control: ProcessControl): void; done(): void };
  digest?: Digest;
}

const denied = () => new ModuleError("REELS_PATH_DENIED");
const invalid = () => new ModuleError("REELS_COMPOSE_INVALID");

/** Calls a caller's hook; a throwing or rejecting hook never breaks the queue. */
function safely(diagnostics: DiagnosticSink, hook: (() => unknown) | undefined): void {
  if (!hook) return;
  try {
    const result = hook() as { catch?: (handler: () => void) => unknown } | undefined;
    if (result && typeof result.catch === "function") result.catch(() => diagnostics.record("REELS_HOOK_FAILED"));
  } catch { diagnostics.record("REELS_HOOK_FAILED"); }
}

/**
 * `provides` of the reels module (spec 018): probe and compose other modules' videos. A caller's `root` must be a
 * sibling of this module's data folder (the host's `<runtime>/modules/<id>`), and every path must lie inside it with
 * no symlink on the way (`REELS_PATH_DENIED`). Compose jobs share the module's queue with prepare and cut jobs.
 */
export function createReelsApi(options: ReelsServiceOptions): ReelsApi {
  const { settings, jobs, diagnostics } = options;
  const own = resolve(options.dataPath);
  const digest = options.digest ?? createDigest();
  /** Compose jobs not finished yet, by job id. */
  const running = new Map<string, Entry>();

  function trustedRoot(root: unknown): string {
    if (typeof root !== "string" || !isAbsolute(root)) throw denied();
    const path = resolve(root);
    if (path === own || dirname(path) !== dirname(own)) throw denied();
    try { checkedPath(path, "directory"); } catch { throw denied(); }
    return path;
  }
  /** A path strictly inside `root`. */
  function inside(root: string, path: unknown): string {
    if (typeof path !== "string" || !isAbsolute(path)) throw denied();
    const absolute = resolve(path);
    if (absolute === root || !isWithin(root, absolute)) throw denied();
    return absolute;
  }
  /** A regular file reached with no symlink: `REELS_PATH_DENIED` for a symlink, `REELS_SOURCE_INVALID` otherwise. */
  function sourceFile(root: string, path: unknown): string {
    const absolute = inside(root, path);
    try { checkedPath(absolute, "file"); }
    catch (error) { throw errorCode(error, "") === "SYMLINK_PATH_REJECTED" ? denied() : new ModuleError("REELS_SOURCE_INVALID"); }
    return absolute;
  }
  const probeFile = (path: string): Promise<VideoProbe> => probeMedia(path, settings, { runner: options.runner, signal: options.signal });

  async function probe(path: string, given: { root: string }): Promise<VideoProbe> {
    return probeFile(sourceFile(trustedRoot(given?.root), path));
  }

  /** Validates the whole request and probes every distinct source; the parts to render. */
  async function plan(request: ComposeRequest): Promise<{ parts: ComposePart[]; target: string; subtitles: boolean; subtitleStyle?: "word" | "lines";
    title?: string; }> {
    if (typeof request !== "object" || request === null) throw invalid();
    const root = trustedRoot(request.root);
    const { segments } = request;
    if (!Array.isArray(segments) || segments.length < 1 || segments.length > COMPOSE_LIMITS.maxSegments) throw invalid();
    if (request.subtitles !== undefined && typeof request.subtitles !== "boolean") throw invalid();
    if (request.subtitleStyle !== undefined && request.subtitleStyle !== "word" && request.subtitleStyle !== "lines") throw invalid();
    if (request.title !== undefined && !titleValid(request.title)) throw invalid();
    const target = inside(root, request.target);
    if (extname(target).toLowerCase() !== ".mp4") throw invalid();
    try { checkedPath(dirname(target), "directory"); } catch { throw denied(); }
    if (await lstat(target).then(() => true, () => false)) throw new ModuleError("REELS_TARGET_EXISTS");
    let total = 0;
    for (const segment of segments) {
      if (typeof segment !== "object" || segment === null || typeof segment.from !== "number" || typeof segment.to !== "number" ||
          !Number.isFinite(segment.from) || !Number.isFinite(segment.to) || segment.from < 0 || segment.to <= segment.from) throw invalid();
      if (segment.text !== undefined && (typeof segment.text !== "string" || CONTROL.test(segment.text) ||
          [...segment.text].length > COMPOSE_LIMITS.maxText)) throw invalid();
      total += segment.to - segment.from;
    }
    if (total < COMPOSE_LIMITS.minSeconds || total > COMPOSE_LIMITS.maxSeconds) throw invalid();
    const sources = segments.map((segment) => sourceFile(root, segment.source));
    const probes = new Map<string, VideoProbe>();
    for (const source of new Set(sources)) probes.set(source, await probeFile(source));
    const parts = segments.map((segment, index): ComposePart => {
      const info = probes.get(sources[index]!)!;
      if (segment.to > info.durationSeconds + END_TOLERANCE_SECONDS) throw invalid();
      const text = segment.text?.trim();
      return { source: sources[index]!, from: segment.from, to: Math.min(segment.to, info.durationSeconds), width: info.width, height: info.height,
        audio: info.audio, ...(text ? { text } : {}), words: [] };
    });
    if (parts.some((part) => part.to <= part.from)) throw invalid();
    const title = request.title?.trim();
    return { parts, target, subtitles: request.subtitles !== false, ...(request.subtitleStyle ? { subtitleStyle: request.subtitleStyle } : {}),
      ...(title ? { title } : {}) };
  }

  /** `job`/`hooks` let a cancel of a job still waiting in the queue settle it at once, not when its turn comes. */
  type Entry = { abort: AbortController; cancelled: boolean; started: boolean; job?: Job; hooks: ComposeHooks };
  async function run(live: Job, entry: Entry, planned: Awaited<ReturnType<typeof plan>>, hooks: ComposeHooks): Promise<void> {
    let settled = false;
    const failed = (code: string) => {
      jobs.finish(live, code);
      diagnostics.record("REELS_COMPOSE_FAILED", { code });
      // On a stop the caller marks its own rows interrupted at its next start.
      if (!settled && !options.signal.aborted) { settled = true; safely(diagnostics, () => hooks.onFailed?.(code)); }
    };
    // A job cancelled while queued was settled by `cancel` already.
    if (entry.cancelled) { running.delete(live.id); return; }
    entry.started = true;
    if (options.signal.aborted) {
      running.delete(live.id);
      return failed("REELS_INTERRUPTED");
    }
    const paused = options.pausable();
    const signal = AbortSignal.any([options.signal, entry.abort.signal]);
    let scratch: Awaited<ReturnType<typeof scratchDirectory>> | undefined;
    let last = -1;
    try {
      jobs.stage(live, "rendering");
      scratch = await scratchDirectory(options.workRoot);
      for (const part of planned.parts) {
        if (!planned.subtitles) break;
        signal.throwIfAborted();
        part.words = await preparedWords(part.source, settings.folder, settings.workspace, digest).catch(() => undefined) ?? [];
      }
      const result = await renderComposition({ parts: planned.parts, subtitles: planned.subtitles,
        ...(planned.subtitleStyle ? { subtitleStyle: planned.subtitleStyle } : {}), ...(planned.title ? { title: planned.title } : {}),
        target: planned.target, workDir: scratch.path, ffmpegPath: settings.ffmpegPath, runner: options.runner, signal,
        onSpawn: paused.onSpawn, onProgress: (percent) => {
          jobs.progress(live, percent);
          const value = Math.floor(percent);
          if (value !== last) { last = value; safely(diagnostics, () => hooks.onProgress?.(value)); }
        } });
      jobs.finish(live);
      diagnostics.record("REELS_COMPOSE_DONE");
      if (!options.signal.aborted) { settled = true; safely(diagnostics, () => hooks.onDone?.({ bytes: result.bytes, durationSeconds: result.durationSeconds })); }
    } catch (error) {
      failed(options.signal.aborted ? "REELS_INTERRUPTED" : entry.cancelled ? "REELS_CANCELLED" : errorCode(error, "REELS_RENDER_FAILED"));
    } finally {
      running.delete(live.id);
      paused.done();
      await scratch?.cleanup();
    }
  }

  return {
    probe,
    async compose(request, hooks) {
      const planned = await plan(request);
      const entry: Entry = { abort: new AbortController(), cancelled: false, started: false, hooks: hooks ?? {} };
      // The work starts on a later tick at the earliest, so the entry is registered before it runs.
      const job = jobs.add("compose", COMPOSE_VIDEO_ID, NO_SCOPE, (current) => run(current, entry, planned, entry.hooks));
      entry.job = job;
      running.set(job.id, entry);
      return job.id;
    },
    cancel(jobId) {
      const entry = typeof jobId === "string" ? running.get(jobId) : undefined;
      if (!entry || entry.cancelled) return false;
      entry.cancelled = true;
      if (!entry.started && entry.job !== undefined) {
        running.delete(jobId);
        jobs.finish(entry.job, "REELS_CANCELLED");
        diagnostics.record("REELS_COMPOSE_FAILED", { code: "REELS_CANCELLED" });
        safely(diagnostics, () => entry.hooks.onFailed?.("REELS_CANCELLED"));
        return true;
      }
      entry.abort.abort();
      return true;
    },
    async download(link, given) {
      const root = trustedRoot(given?.root);
      const directory = inside(root, given?.directory);
      try { checkedPath(directory, "directory"); } catch { throw denied(); }
      const id = youtubeId(typeof link === "string" ? link : "");
      if (id === undefined) throw new ModuleError("REELS_SOURCE_INVALID");
      return youtubeDownload(id, directory, settings, { runner: options.runner, signal: options.signal });
    },
  };
}
