import { constants } from "node:fs";
import { link, mkdir, open, rm, statfs, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import sharp from "sharp";
import { MediaError, type ProcessControl, type ProcessRunner } from "../../core-api.js";
import type { Area, ReelCut } from "./cuts.js";
import { ReelsRenderError } from "./errors.js";
import {
  FRAME, overlaySvg, overlayTimeline, SPEAKER_BASELINE, styledCards, type OverlayText, type Placement, type SubtitleCard,
} from "./layout.js";
import type { ReelWord } from "./words.js";

/** Densemble's outgoing file cap (Telegram's bot upload limit); renders aim below it with room for the container. */
export const MAX_REEL_BYTES = 50_000_000;
const TARGET_BYTES = 45 * 1000 * 1000;
const AUDIO_BITS = 128_000;
const MAX_VIDEO_BITS = 8_000_000;
const PROGRESS = /^out_time_us=(\d+)$/;

export interface RenderRequest extends EncodeOptions {
  source: string;
  /** Already validated and snapped to words. */
  cut: ReelCut;
  /** Words of the whole source (absolute times), tagged with their phrase and speaker. */
  words: readonly ReelWord[];
  /** The source picture as displayed (ffprobe); absent, it is treated as vertical (centre crop). */
  frame?: { width: number; height: number };
}

/** Video bitrate that keeps the reel under `TARGET_BYTES`, at most 8 Mbit/s. */
export function videoBitrate(durationSeconds: number): number {
  const total = TARGET_BYTES * 8 / Math.max(1, durationSeconds);
  return Math.max(500_000, Math.min(MAX_VIDEO_BITS, Math.floor(total - AUDIO_BITS - 64_000)));
}

/** What the overlay stream shows: subtitle cards (undefined: no subtitles), a title, timed texts and subtitle placements. */
export interface OverlayPlan { cards?: readonly SubtitleCard[]; title?: string; texts?: readonly OverlayText[]; places?: readonly Placement[] }

/** A boundary in whole milliseconds, never after `seconds`, so the overlay never lags a frame behind its time. */
const millis = (seconds: number) => Math.floor(seconds * 1000 + 1e-6);

/** Writes the overlay PNGs (one per distinct state) and the concat-demuxer list; undefined without overlays. */
export async function writeOverlays(workDir: string, signal: AbortSignal, plan: OverlayPlan, duration: number): Promise<string | undefined> {
  const texts = plan.texts ?? [];
  if (!plan.cards && plan.title === undefined && !texts.length) return undefined;
  const cards = plan.cards ?? [];
  const places = plan.places ?? [];
  const states = overlayTimeline(cards, duration, plan.title !== undefined, texts, places);
  const images = new Map<string, string>();
  const lines = ["ffconcat version 1.0"];
  for (const state of states) {
    signal.throwIfAborted();
    const key = `${state.title ? 1 : 0}:${state.card ?? "-"}:${state.word ?? "-"}:${state.text ?? "-"}:${state.place ?? "-"}`;
    let name = images.get(key);
    if (!name) {
      name = `o${images.size}.png`;
      images.set(key, name);
      try {
        await sharp(Buffer.from(overlaySvg(state, cards, plan.title ?? "", texts, places))).png({ compressionLevel: 1 }).toFile(join(workDir, name));
      } catch { throw new ReelsRenderError("REELS_OVERLAY_FAILED"); }
    }
    // Durations from millisecond boundaries: rounding each one alone (0.567 + 0.100 = 0.667 > 20/30 s) adds up and
    // shows a word a frame late.
    lines.push(`file '${name}'`, `duration ${((millis(state.end) - millis(state.start)) / 1000).toFixed(3)}`);
  }
  // The concat demuxer needs the last file once more for its duration to count.
  lines.push(lines.at(-2)!);
  const list = join(workDir, "overlays.ffconcat");
  await writeFile(list, `${lines.join("\n")}\n`, { mode: 0o600 });
  return list;
}

/** Where and how a render writes; shared by `renderReel` and `renderComposition`. */
export interface EncodeOptions {
  /** Final file, created exclusively (never overwritten). */
  target: string;
  /** Private scratch directory owned by the caller; emptied by it. */
  workDir: string;
  ffmpegPath: string;
  runner: ProcessRunner;
  signal: AbortSignal;
  onSpawn?: (control: ProcessControl) => void;
  onProgress?: (percent: number) => void;
}

/** FFmpeg inputs and the filter graph; `maps` select its outputs. */
export interface EncodeGraph { inputs: string[]; filter: string; maps: string[] }

/**
 * Runs one FFmpeg encode of `duration` seconds: H.264 + AAC under 50 MB with `-progress` for the percent, into a
 * temp file beside `target` that is then hard-linked there, so the file appears complete or not at all and an
 * existing target is never replaced (`REELS_TARGET_EXISTS`). `build` writes the overlays and returns the graph.
 */
export async function encode(options: EncodeOptions, duration: number, build: () => Promise<EncodeGraph>,
  timeoutMs = Math.max(10 * 60_000, duration * 10_000)): Promise<{ path: string; bytes: number; durationSeconds: number }> {
  const { runner, signal } = options;
  if (!Number.isFinite(duration) || duration <= 0) throw new ReelsRenderError("REELS_CUT_INVALID");
  if (await freeBytes(options.workDir) < MAX_REEL_BYTES * 2) throw new ReelsRenderError("REELS_DISK_FULL");
  const temp = join(dirname(options.target), `.densemble-${randomUUID()}.partial.mp4`);
  try {
    const graph = await build();
    const bitrate = videoBitrate(duration);
    const args = ["-nostdin", "-hide_banner", "-v", "error", "-nostats", "-progress", "pipe:2",
      ...graph.inputs, "-filter_complex", graph.filter, ...graph.maps,
      "-c:v", "libx264", "-preset", "fast", "-crf", "21", "-maxrate", String(bitrate), "-bufsize", String(bitrate * 2),
      "-profile:v", "high", "-c:a", "aac", "-b:a", String(AUDIO_BITS), "-ar", "48000", "-ac", "2",
      "-t", duration.toFixed(3), "-movflags", "+faststart", "-f", "mp4", "-n", temp];
    try {
      await runner(options.ffmpegPath, args, {
        signal, timeoutMs, discardStdout: true, cwd: options.workDir,
        onStderrLine: (line) => {
          const match = PROGRESS.exec(line.trim());
          if (match) options.onProgress?.(Math.min(99, Math.floor(Number(match[1]) / 1e6 / duration * 100)));
        },
        ...(options.onSpawn ? { onSpawn: options.onSpawn } : {}),
      });
    } catch (error) {
      if (error instanceof MediaError && error.code === "MEDIA_ABORTED") throw new ReelsRenderError("REELS_ABORTED");
      if (error instanceof MediaError && error.code === "MEDIA_TIMEOUT") throw new ReelsRenderError("REELS_TIMEOUT");
      if (error instanceof MediaError && error.code === "MEDIA_AUDIO_TOOLS_MISSING") throw new ReelsRenderError("REELS_TOOLS_MISSING");
      if (await freeBytes(options.workDir) < MAX_REEL_BYTES) throw new ReelsRenderError("REELS_DISK_FULL");
      throw new ReelsRenderError("REELS_RENDER_FAILED");
    }
    const bytes = await syncedSize(temp);
    if (bytes <= 0 || bytes > MAX_REEL_BYTES) throw new ReelsRenderError("REELS_OUTPUT_INVALID");
    try { await link(temp, options.target); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new ReelsRenderError(code === "EEXIST" ? "REELS_TARGET_EXISTS" : code === "ENOSPC" ? "REELS_DISK_FULL" : "REELS_OUTPUT_INVALID");
    }
    options.onProgress?.(100);
    return { path: options.target, bytes, durationSeconds: duration };
  } catch (error) {
    if (error instanceof ReelsRenderError) throw error;
    if ((error as { name?: string }).name === "AbortError" || signal.aborted) throw new ReelsRenderError("REELS_ABORTED");
    throw new ReelsRenderError((error as NodeJS.ErrnoException).code === "ENOSPC" ? "REELS_DISK_FULL" : "REELS_RENDER_FAILED");
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}

/** Scale up and centre-crop to the 9:16 frame at 30 fps (a vertical source; the reel of a cut). */
export const CROP_FILTER = `scale=${FRAME.width}:${FRAME.height}:force_original_aspect_ratio=increase:flags=lanczos,` +
  `crop=${FRAME.width}:${FRAME.height},setsar=1,fps=${FRAME.fps}`;

const DARK = "0x1b1b1d";
const even = (value: number) => Math.max(2, Math.floor(value / 2) * 2);
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** `area` cut to the frame (even sizes); undefined when nothing of it is inside. */
function within(area: Area, frame: { width: number; height: number }): Area | undefined {
  const x = clamp(Math.round(area.x), 0, frame.width - 2);
  const y = clamp(Math.round(area.y), 0, frame.height - 2);
  const w = even(Math.min(area.x + area.w, frame.width) - x);
  const h = even(Math.min(area.y + area.h, frame.height) - y);
  return x + w <= frame.width && y + h <= frame.height ? { x, y, w, h } : undefined;
}

/** Spec 020, D10: the speaker area widened to 9:16 around its centre, shrunk to fit the frame and moved inside it. */
export function speakerCrop(area: Area, frame: { width: number; height: number }): Area {
  let w = area.w;
  let h = area.h;
  if (w / h < FRAME.width / FRAME.height) w = h * FRAME.width / FRAME.height;
  else h = w * FRAME.height / FRAME.width;
  if (h > frame.height) { h = frame.height; w = h * FRAME.width / FRAME.height; }
  if (w > frame.width) { w = frame.width; h = w * FRAME.height / FRAME.width; }
  w = even(Math.min(w, frame.width));
  h = even(Math.min(h, frame.height));
  return { x: clamp(Math.round(area.x + area.w / 2 - w / 2), 0, frame.width - w),
    y: clamp(Math.round(area.y + area.h / 2 - h / 2), 0, frame.height - h), w, h };
}

/** Fits a picture whole into the frame, centred on the dark background (FR-024: never centre-cropped). */
const FIT_FILTER = `scale=${FRAME.width}:${FRAME.height}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,` +
  `pad=${FRAME.width}:${FRAME.height}:(ow-iw)/2:(oh-ih)/2:color=${DARK},setsar=1,fps=${FRAME.fps}`;
/** The bottom edge of a `width`×`height` picture fitted by `FIT_FILTER`. */
export function fittedBottom(width: number, height: number): number {
  const shown = Math.min(FRAME.height, FRAME.width * height / width);
  return Math.round((FRAME.height + shown) / 2);
}
/** Subtitles under a fitted picture, or at the speaker baseline when the picture reaches too low to leave room. */
function under(start: number, end: number, width: number, height: number): Placement {
  const bottom = fittedBottom(width, height);
  return bottom <= SPEAKER_BASELINE - 160 ? { start, end, y: bottom, below: true } : { start, end, y: SPEAKER_BASELINE };
}

/**
 * Spec 020, D10 (FR-023, FR-024, FR-026): the filter from `[0:v]` to `[v]` and where subtitles go. The speaker area
 * fills the frame (subtitles at 1700, under the face); without one a vertical source keeps the centre crop and a
 * horizontal one is fitted whole on a dark background (subtitles under it), never centre-cropped. Each insert's area
 * is fitted whole over it for its seconds (`overlay … enable`), subtitles under the insert; one picture at a time.
 */
export function layoutFilter(cut: Pick<ReelCut, "start" | "end" | "speaker" | "inserts">, frame?: { width: number; height: number }):
  { filter: string; places: Placement[] } {
  const duration = cut.end - cut.start;
  const places: Placement[] = [];
  let base = CROP_FILTER;
  let basePlace: Placement | undefined;
  if (frame && cut.speaker) {
    const crop = speakerCrop(cut.speaker, frame);
    base = `crop=${crop.w}:${crop.h}:${crop.x}:${crop.y},scale=${FRAME.width}:${FRAME.height}:flags=lanczos,setsar=1,fps=${FRAME.fps}`;
    basePlace = { start: 0, end: duration, y: SPEAKER_BASELINE };
  } else if (frame && frame.width > frame.height) {
    base = FIT_FILTER;
    basePlace = under(0, duration, frame.width, frame.height);
  }
  const inserts = frame ? (cut.inserts ?? []).flatMap((insert) => {
    const area = within(insert.area, frame);
    const start = Math.max(0, insert.start - cut.start);
    const end = Math.min(duration, insert.end - cut.start);
    return area && end > start ? [{ area, start, end }] : [];
  }) : [];
  // Inserts first: the first matching placement wins.
  for (const insert of inserts) places.push(under(insert.start, insert.end, insert.area.w, insert.area.h));
  if (basePlace) places.push(basePlace);
  if (!inserts.length) return { filter: `[0:v]${base}[v]`, places };
  const chains = [`[0:v]split=${inserts.length + 1}${inserts.map((_, index) => `[s${index}]`).join("")}[s${inserts.length}]`,
    `[s${inserts.length}]${base}[b0]`];
  inserts.forEach((insert, index) => {
    const { x, y, w, h } = insert.area;
    chains.push(`[s${index}]crop=${w}:${h}:${x}:${y},${FIT_FILTER}[i${index}]`);
    chains.push(`[b${index}][i${index}]overlay=0:0:enable='between(t,${insert.start.toFixed(3)},${insert.end.toFixed(3)})'` +
      `${index === inserts.length - 1 ? "[v]" : `[b${index + 1}]`}`);
  });
  return { filter: chains.join(";"), places };
}

/**
 * Cuts one reel (FR-011): the layout of `layoutFilter`, subtitles (one word at a time by default, FR-027) and the
 * title burned in from PNG overlays (this FFmpeg has no libass/drawtext), H.264 + AAC under 50 MB. The file appears
 * complete at `target` or not at all; an existing target is never replaced. The source is only read (FR-014).
 */
export async function renderReel(request: RenderRequest): Promise<{ path: string; bytes: number; durationSeconds: number }> {
  const { cut } = request;
  const duration = cut.end - cut.start;
  return encode(request, duration, async () => {
    const layout = layoutFilter(cut, request.frame);
    const overlays = await writeOverlays(request.workDir, request.signal, {
      ...(cut.subtitles !== false ? { cards: styledCards(request.words, cut.start, cut.end, cut.subtitleStyle) } : {}),
      ...(cut.showTitle !== false ? { title: cut.title } : {}), places: layout.places }, duration);
    const filter = overlays
      ? `${layout.filter};[1:v]format=rgba[o];[v][o]overlay=0:0:eof_action=repeat,format=yuv420p[out]`
      : `${layout.filter};[v]format=yuv420p[out]`;
    return {
      inputs: ["-ss", cut.start.toFixed(3), "-t", duration.toFixed(3), "-protocol_whitelist", "file", "-i", request.source,
        ...overlays ? ["-f", "concat", "-protocol_whitelist", "file", "-i", overlays] : []],
      filter, maps: ["-map", "[out]", "-map", "0:a:0?"],
    };
  });
}

async function syncedSize(path: string): Promise<number> {
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      await handle.sync();
      return (await handle.stat()).size;
    } finally { await handle.close(); }
  } catch { return -1; }
}

async function freeBytes(path: string): Promise<number> {
  try { const stats = await statfs(path); return stats.bavail * stats.bsize; }
  catch { return Number.POSITIVE_INFINITY; }
}

/** A fresh private scratch directory under `root`, removed by `cleanup`. */
export async function scratchDirectory(root: string): Promise<{ path: string; cleanup(): Promise<void> }> {
  const path = join(root, randomUUID());
  await mkdir(path, { recursive: true, mode: 0o700 });
  return { path, cleanup: () => rm(path, { recursive: true, force: true }) };
}
