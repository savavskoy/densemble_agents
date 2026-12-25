import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MediaError } from "../../src/media/errors.js";
import type { ProcessRunner } from "../../src/media/process.js";
import type { ModuleContext, ModuleDefinition } from "../../src/modules/contract.js";
import { createModuleHost } from "../../src/modules/host.js";
import type { RecordingsApi } from "../../src/modules/recordings/api.js";
import type { ComposeHooks, ReelsApi } from "../../src/modules/reels/api.js";
import { module as reels } from "../../src/modules/reels/index.js";
import { createJobs } from "../../src/modules/reels/jobs.js";
import { createDigest, preparedWords } from "../../src/modules/reels/match.js";
import { composedTexts, composedWords, composeFilter } from "../../src/modules/reels/render/index.js";
import { overlaySvg } from "../../src/modules/reels/render/layout.js";
import { COMPOSE_VIDEO_ID, createReelsApi } from "../../src/modules/reels/service.js";
import type { ReelsSettings } from "../../src/modules/reels/settings.js";
import { entry, fakeCore, fakeLoader, fakeModule } from "../fixtures/modules/index.js";

vi.mock("../../src/platform/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/platform/index.js")>();
  return { ...actual, currentPlatform: () => ({ ...actual.currentPlatform(), os: "darwin" as const }) };
});

const FFMPEG = "/opt/homebrew/bin/ffmpeg";
const FFPROBE = "/opt/homebrew/bin/ffprobe";
const tools = existsSync(FFMPEG) && existsSync(FFPROBE);
const scope = { ownerId: 1, botId: "bot", chatId: 1, topicId: null };

let tmp: string;
let workspace: string;
/** Data folders the host would give: `<runtime>/modules/<id>`. */
let reelsData: string;
let clipData: string;
beforeEach(() => {
  tmp = resolve(".cache", `reels-compose-${randomUUID()}`);
  workspace = join(tmp, "workspace");
  reelsData = join(tmp, "data", "modules", "reels");
  clipData = join(tmp, "data", "modules", "clip");
  for (const path of [workspace, join(workspace, "raw", "reels"), join(reelsData, "work"), clipData]) mkdirSync(path, { recursive: true });
});
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

async function until(predicate: () => boolean, timeout = 20_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("TEST_CONDITION_TIMEOUT");
    await new Promise((done) => setTimeout(done, 20));
  }
}

/** Hooks that record what was called. */
function recorder() {
  const calls: string[] = [];
  const hooks: ComposeHooks = {
    onProgress: () => undefined,
    onDone: (result) => { calls.push(`done:${result.durationSeconds.toFixed(1)}`); },
    onFailed: (code) => { calls.push(`failed:${code}`); },
  };
  return { calls, hooks };
}

const settings = (): ReelsSettings => ({ folder: join(workspace, "raw", "reels"), workspace, ytDlpPath: "yt-dlp", maxVideoSeconds: 10_800,
  maxHeight: 1080, ffmpegPath: "ffmpeg", ffprobePath: "ffprobe", glossaryPath: join(workspace, "raw", "reels", "glossary.md") });

/**
 * A fake ffprobe (a 10 s 1920×1080 video with sound) and ffmpeg (writes the output file, or waits for an abort when
 * `hold` is set); `calls` lists the programs run.
 */
function fakeRunner(options: { hold?: boolean } = {}) {
  const calls: string[] = [];
  const runner: ProcessRunner = async (command, args, process) => {
    calls.push(command);
    if (command === "ffprobe") {
      return { stdout: JSON.stringify({ streams: [{ codec_type: "video", width: 1920, height: 1080 }, { codec_type: "audio" }],
        format: { duration: "10.000" } }), stderr: "" };
    }
    process.onStderrLine?.("out_time_us=1000000");
    if (options.hold) {
      await new Promise((_, reject) => process.signal.addEventListener("abort", () => reject(new MediaError("MEDIA_ABORTED")), { once: true }));
    }
    writeFileSync(args.at(-1)!, "video");
    return { stdout: "", stderr: "" };
  };
  return { runner, calls };
}

function service(runner: ProcessRunner, signal = new AbortController().signal) {
  const jobs = createJobs({ dataPath: reelsData, diagnostics: { record: vi.fn() } });
  const api = createReelsApi({ settings: settings(), dataPath: reelsData, workRoot: join(reelsData, "work"), jobs, runner, signal,
    diagnostics: { record: vi.fn() }, pausable: () => ({ onSpawn: () => undefined, done: () => undefined }) });
  return { api, jobs };
}

/** A job that holds the queue until released. */
function blocker(jobs: ReturnType<typeof createJobs>) {
  let release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  const job = jobs.add("cut", "file-000000000000", scope, async (current) => { jobs.stage(current, "cutting"); await held; jobs.finish(current); });
  return { job, release };
}

const clip = (name = "a.mp4") => { const path = join(clipData, name); writeFileSync(path, "x"); return path; };
const request = (overrides: Record<string, unknown> = {}) => ({ root: clipData, target: join(clipData, "out.mp4"),
  segments: [{ source: join(clipData, "a.mp4"), from: 1, to: 5 }], ...overrides }) as never;

describe("reels compose API: validation and path trust (spec 018)", () => {
  it("rejects bad requests with REELS_COMPOSE_INVALID before anything is queued", async () => {
    clip();
    const { runner, calls } = fakeRunner();
    const { api, jobs } = service(runner);
    const a = join(clipData, "a.mp4");
    const bad: Record<string, unknown>[] = [
      { segments: [] },
      { segments: Array.from({ length: 41 }, () => ({ source: a, from: 0, to: 1 })) },
      { segments: [{ source: a, from: 4, to: 4 }] },
      { segments: [{ source: a, from: 0, to: 2.5 }] },
      { segments: [{ source: a, from: 0, to: 9 }, { source: a, from: 0, to: 9 }, { source: a, from: 0, to: 9 }].flatMap((item) =>
        Array.from({ length: 7 }, () => item)) },
      { segments: [{ source: a, from: 0, to: 5, text: "я".repeat(201) }] },
      { target: join(clipData, "out.mov") },
      { title: "x\u0000" },
      { segments: [{ source: a, from: 0, to: 10.2 }] },
    ];
    for (const overrides of bad) await expect(api.compose(request(overrides), {})).rejects.toMatchObject({ code: "REELS_COMPOSE_INVALID" });
    // Within the 0.05 s tolerance of the probed duration, and 200 characters of text are fine.
    await expect(api.compose(request({ segments: [{ source: a, from: 7, to: 10.04, text: "я".repeat(200) }] }), {})).resolves.toMatch(/^[0-9a-f]{8}$/);
    expect(jobs.list().map((job) => job.kind)).toEqual(["compose"]);
    expect(calls.filter((call) => call === "ffprobe").length).toBeGreaterThan(0);
    await jobs.idle();
  });

  it("trusts only paths inside a sibling module's data folder (REELS_PATH_DENIED)", async () => {
    const a = clip();
    const outside = join(tmp, "outside.mp4");
    writeFileSync(outside, "x");
    symlinkSync(outside, join(clipData, "link.mp4"));
    mkdirSync(join(tmp, "other"));
    const { runner } = fakeRunner();
    const { api } = service(runner);
    for (const overrides of [{ root: reelsData }, { root: join(tmp, "other") }, { root: "data/modules/clip" }, { root: join(tmp, "data") },
      { segments: [{ source: outside, from: 0, to: 5 }] }, { segments: [{ source: join(clipData, "link.mp4"), from: 0, to: 5 }] },
      { segments: [{ source: join(clipData, "..", "reels", "x.mp4"), from: 0, to: 5 }] },
      { target: join(tmp, "out.mp4") }, { target: join(clipData, "missing", "out.mp4") }]) {
      await expect(api.compose(request(overrides), {})).rejects.toMatchObject({ code: "REELS_PATH_DENIED" });
    }
    await expect(api.probe(a, { root: reelsData })).rejects.toMatchObject({ code: "REELS_PATH_DENIED" });
    await expect(api.probe(outside, { root: clipData })).rejects.toMatchObject({ code: "REELS_PATH_DENIED" });
    await expect(api.probe(join(clipData, "missing.mp4"), { root: clipData })).rejects.toMatchObject({ code: "REELS_SOURCE_INVALID" });
    expect(await api.probe(a, { root: clipData })).toEqual({ width: 1920, height: 1080, durationSeconds: 10, audio: true });
    writeFileSync(join(clipData, "out.mp4"), "taken");
    await expect(api.compose(request(), {})).rejects.toMatchObject({ code: "REELS_TARGET_EXISTS" });
  });
});

describe("reels compose API: queue, cancel and stop", () => {
  it("waits behind a running cut job, runs one at a time and reports done once", async () => {
    clip();
    const { runner, calls } = fakeRunner();
    const { api, jobs } = service(runner);
    const held = blocker(jobs);
    const { calls: hooks, hooks: callbacks } = recorder();
    const id = await api.compose(request(), callbacks);
    await new Promise((done) => setTimeout(done, 50));
    expect(jobs.list(COMPOSE_VIDEO_ID)).toMatchObject([{ id, kind: "compose", videoId: "compose", stage: "queued" }]);
    expect(calls).not.toContain("ffmpeg");
    held.release();
    await until(() => hooks.length === 1);
    expect(hooks).toEqual(["done:4.0"]);
    expect(jobs.list().map((job) => [job.kind, job.stage])).toEqual([["compose", "done"], ["cut", "done"]]);
    expect(readFileSync(join(clipData, "out.mp4"), "utf8")).toBe("video");
    expect(api.cancel(id)).toBe(false);
    expect(api.cancel("unknown")).toBe(false);
  });

  it("cancels a queued job at once (skipped at its turn) and a running one (aborted)", async () => {
    clip();
    const { runner, calls } = fakeRunner({ hold: true });
    const { api, jobs } = service(runner);
    const held = blocker(jobs);
    const queued = recorder();
    const running = recorder();
    const first = await api.compose(request({ target: join(clipData, "first.mp4") }), queued.hooks);
    const second = await api.compose(request({ target: join(clipData, "second.mp4") }), running.hooks);
    expect(api.cancel(first)).toBe(true);
    expect(api.cancel(first)).toBe(false);
    // Settled at once, while an earlier job still holds the queue.
    expect(queued.calls).toEqual(["failed:REELS_CANCELLED"]);
    expect(jobs.list(COMPOSE_VIDEO_ID).find((job) => job.id === first)).toMatchObject({ stage: "failed", code: "REELS_CANCELLED" });
    held.release();
    await until(() => calls.includes("ffmpeg"));
    expect(queued.calls).toEqual(["failed:REELS_CANCELLED"]);
    expect(api.cancel(second)).toBe(true);
    await until(() => running.calls.length === 1);
    expect(running.calls).toEqual(["failed:REELS_CANCELLED"]);
    expect(calls.filter((call) => call === "ffmpeg")).toHaveLength(1);
    expect(jobs.list(COMPOSE_VIDEO_ID).map((job) => [job.id, job.stage, job.code])).toEqual([
      [second, "failed", "REELS_CANCELLED"], [first, "failed", "REELS_CANCELLED"]]);
    expect(existsSync(join(clipData, "second.mp4"))).toBe(false);
  });

  it("calls no hook when the service stops; the job is REELS_INTERRUPTED, also after a restart", async () => {
    clip();
    const stop = new AbortController();
    const { runner, calls } = fakeRunner({ hold: true });
    const { api, jobs } = service(runner, stop.signal);
    const { calls: hooks, hooks: callbacks } = recorder();
    const onFailed = vi.fn(() => { throw new Error("hook"); });
    const id = await api.compose(request(), callbacks);
    await api.compose(request({ target: join(clipData, "next.mp4") }), { onFailed });
    await until(() => calls.includes("ffmpeg"));
    stop.abort();
    await jobs.idle();
    expect(hooks).toEqual([]);
    expect(onFailed).not.toHaveBeenCalled();
    expect(jobs.list(COMPOSE_VIDEO_ID).map((job) => job.code)).toEqual(["REELS_INTERRUPTED", "REELS_INTERRUPTED"]);
    expect(jobs.list().find((job) => job.id === id)?.stage).toBe("failed");

    // A compose job still rendering in jobs.json at a start is reported interrupted.
    writeFileSync(join(reelsData, "jobs.json"), JSON.stringify({ version: 1, jobs: [{ id: "abcd1234", kind: "compose", videoId: "compose",
      stage: "rendering", percent: 40, etaSeconds: 10, createdAt: "", updatedAt: "" }] }));
    const restarted = createJobs({ dataPath: reelsData, diagnostics: { record: vi.fn() } });
    await restarted.load();
    expect(restarted.list()).toMatchObject([{ id: "abcd1234", kind: "compose", stage: "failed", code: "REELS_INTERRUPTED" }]);
  });

  it("keeps the queue going when a hook throws", async () => {
    clip();
    const { runner } = fakeRunner();
    const { api, jobs } = service(runner);
    const second = recorder();
    await api.compose(request(), { onProgress: () => { throw new Error("hook"); }, onDone: () => { throw new Error("hook"); } });
    await api.compose(request({ target: join(clipData, "b.mp4") }), second.hooks);
    await until(() => second.calls.length === 1);
    expect(second.calls).toEqual(["done:4.0"]);
    await jobs.idle();
  });
});

describe("compose subtitles and layout", () => {
  it("finds a prepared copy's transcript by size and sha256, not by path or time", async () => {
    const folder = join(workspace, "raw", "reels");
    writeFileSync(join(workspace, "talk.mp4"), "same content");
    mkdirSync(join(folder, "file-0123456789ab"));
    writeFileSync(join(folder, "file-0123456789ab", "video.json"), JSON.stringify({ version: 1, id: "file-0123456789ab", title: "talk.mp4",
      durationSeconds: 12, source: { kind: "file", relativePath: "talk.mp4", size: 12, mtimeMs: 1 }, media: "talk.mp4",
      preparedAt: "2026-12-01T00:00:00.000Z", speakers: "separated" }));
    writeFileSync(join(folder, "file-0123456789ab", "transcript.words.json"), JSON.stringify({ version: 1, speakers: ["Owner"],
      phrases: [{ start: 1, end: 2, speaker: "Owner", text: "Привіт усім", words: [{ start: 1, end: 1.4, text: "Привіт" }, { start: 1.5, end: 2, text: "усім" }] }] }));
    const copy = join(clipData, "ab12cd34-talk.mp4");
    writeFileSync(copy, "same content");
    utimesSync(copy, new Date(2020, 1, 1), new Date(2020, 1, 1));
    const other = join(clipData, "other.mp4");
    writeFileSync(other, "diff content");
    const digest = createDigest();
    expect((await preparedWords(copy, folder, workspace, digest))?.map((word) => [word.text, word.speaker])).toEqual([["Привіт", "Owner"], ["усім", "Owner"]]);
    expect(await preparedWords(other, folder, workspace, digest)).toBeUndefined();
    await expect(preparedWords(join(clipData, "missing.mp4"), folder, workspace, digest)).rejects.toBeDefined();
  });

  it("moves words onto the output timeline, shows segment texts and keeps the title above a text", () => {
    const words = [{ start: 1, end: 1.5, text: "один", phrase: 0 }, { start: 4, end: 4.5, text: "два", phrase: 0 }, { start: 9, end: 9.5, text: "три", phrase: 0 }];
    const parts = [{ from: 3.8, to: 6, words, text: "Перший" }, { from: 0, to: 2, words }];
    const round = (value: number) => Math.round(value * 1000) / 1000;
    expect(composedWords(parts).map((word) => [word.text, round(word.start), round(word.end), word.phrase])).toEqual([
      ["два", 0.2, 0.7, 0], ["один", 3.2, 3.7, 1_000_000]]);
    expect(composedTexts(parts)).toEqual([{ start: 0, end: 2.2, text: "Перший" }]);
    const texts = [{ start: 0, end: 3, text: "Текст сегмента" }];
    const alone = overlaySvg({ title: false, text: 0 }, [], "", texts);
    const both = overlaySvg({ title: true, text: 0 }, [], "Назва", texts);
    expect(alone).toContain('y="300">Текст сегмента');
    expect(both).toContain('y="300">Назва');
    expect(both).not.toContain('y="300">Текст');
    expect(composeFilter([{ from: 0, to: 2, width: 1920, height: 1080, audio: true }, { from: 1, to: 3, width: 1080, height: 1920, audio: false }]))
      .toMatch(/boxblur.*\[0:a:0\]aresample.*anullsrc.*concat=n=2:v=1:a=1/);
  });
});

/** A `clip` stand-in for the content module: reads `reels` through `ctx.optional` with its own data folder. */
function clipModule(): ModuleDefinition & { ctx?: ModuleContext } {
  const definition: ModuleDefinition & { ctx?: ModuleContext } = fakeModule("clip", {
    optionalRequires: ["reels"],
    start: async (ctx) => { definition.ctx = ctx; return { stop: async () => undefined }; },
  });
  return definition;
}
const recordingsModule = () => fakeModule<unknown, RecordingsApi>("recordings", {
  start: async () => ({ stop: async () => undefined, provides: { transcribeMedia: async () => { throw new Error("unused"); } } }) });

describe.skipIf(!tools)("reels compose with FFmpeg", () => {
  it("edits a horizontal clip with sound and a silent vertical one into 1080×1920 and never replaces a target", async () => {
    const consumer = clipModule();
    const modules = createModuleHost({
      entries: [entry("recordings"), entry("reels", { agents: ["mr-beast"], settings: {} }), entry("clip")],
      loader: fakeLoader([recordingsModule() as ModuleDefinition, reels as ModuleDefinition, consumer]),
      core: fakeCore({ ownerWorkspaces: [workspace], managedRoots: [join(tmp, "data")],
        audio: { ffmpegPath: FFMPEG, ffprobePath: FFPROBE, whisperPath: "whisper-cli", vocabulary: [] } }),
      runtimeDataPath: join(tmp, "data"), diagnostics: { record: vi.fn() }, readInstructions: async () => "# instructions",
      chat: () => ({ send: () => true, sendFile: async () => true, wake: async () => true }),
    });
    await modules.start();
    const ctx = consumer.ctx!;
    const api = ctx.optional<ReelsApi>("reels")!;
    expect(api).toBeDefined();
    const root = ctx.dataPath;
    const wide = join(root, "wide.mp4");
    const tall = join(root, "tall.mp4");
    execFileSync(FFMPEG, ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25:duration=4", "-f", "lavfi",
      "-i", "sine=frequency=300:duration=4", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", wide]);
    execFileSync(FFMPEG, ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=360x640:rate=30:duration=3",
      "-c:v", "libx264", "-preset", "ultrafast", tall]);
    expect(await api.probe(tall, { root })).toMatchObject({ width: 360, height: 640, audio: false });
    const target = join(root, "edit.mp4");
    const { calls, hooks } = recorder();
    const progress: number[] = [];
    await api.compose({ root, target, title: "Назва відео", segments: [{ source: wide, from: 0.5, to: 3 },
      { source: tall, from: 0, to: 2.5, text: "Вертикальний шматок без звуку" }] }, { ...hooks, onProgress: (percent) => progress.push(percent) });
    await until(() => calls.length === 1, 60_000);
    expect(calls).toEqual(["done:5.0"]);
    expect(progress.at(-1)).toBe(100);
    const info = JSON.parse(execFileSync(FFPROBE, ["-v", "error", "-show_entries", "stream=codec_type,width,height:format=duration", "-of", "json", target],
      { encoding: "utf8" })) as { streams: { codec_type: string; width?: number; height?: number }[]; format: { duration: string } };
    expect(info.streams.find((stream) => stream.codec_type === "video")).toMatchObject({ width: 1080, height: 1920 });
    expect(info.streams.some((stream) => stream.codec_type === "audio")).toBe(true);
    expect(Math.abs(Number(info.format.duration) - 5)).toBeLessThanOrEqual(0.1);
    const reelsStatus = modules.abilities().find((item) => item.spec.name === "reels_status")!;
    const status = await reelsStatus.invoke({}, { scope, agentId: "mr-beast", userId: 1, owner: true, workspace, signal: new AbortController().signal });
    expect((status as unknown as { jobs: { kind: string; videoId: string; stage: string }[] }).jobs)
      .toMatchObject([{ kind: "compose", videoId: "compose", stage: "done" }]);

    // An existing target is refused up front, and one that appears while queued is never replaced.
    const before = readFileSync(target);
    await expect(api.compose({ root, target, segments: [{ source: tall, from: 0, to: 3 }] }, {})).rejects.toMatchObject({ code: "REELS_TARGET_EXISTS" });
    const late = join(root, "late.mp4");
    const second = recorder();
    await api.compose({ root, target: late, segments: [{ source: tall, from: 0, to: 3 }] }, second.hooks);
    writeFileSync(late, "mine");
    await until(() => second.calls.length === 1, 60_000);
    expect(second.calls).toEqual(["failed:REELS_TARGET_EXISTS"]);
    expect(readFileSync(late, "utf8")).toBe("mine");
    expect(readFileSync(target).equals(before)).toBe(true);
    expect((await modules.stop()).incomplete).toEqual([]);
  }, 90_000);
});
