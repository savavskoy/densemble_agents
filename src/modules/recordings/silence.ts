import type { ProcessControl, ProcessRunner } from "../core-api.js";
import type { RecordingSilenceSettings } from "./settings.js";

/** A stretch of digital silence (no audio signal), in seconds from the start of the recording. */
export interface SilenceSpan { startSeconds: number; durationSeconds: number; /** Lasts until the end of the recording. */ toEnd?: true }

const START = /silence_start:\s*(-?\d+(?:\.\d+)?)/;
const END = /silence_end:\s*(-?\d+(?:\.\d+)?)/;

/** Silent stretches in FFmpeg `silencedetect` lines, exact; an unterminated last one runs to the end of the audio. */
export function silentSpans(lines: readonly string[], durationSeconds: number): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  let start: number | undefined;
  const close = (end: number) => {
    if (start !== undefined) spans.push({ start: Math.max(0, start), end: Math.max(0, start, end) });
    start = undefined;
  };
  for (const line of lines) {
    const started = START.exec(line);
    if (started) { close(Number(started[1])); start = Number(started[1]); continue; }
    const ended = END.exec(line);
    if (ended) close(Number(ended[1]));
  }
  if (start !== undefined && durationSeconds > start) close(durationSeconds);
  return spans;
}

/** The stretches of at least `minSeconds`, rounded for people. */
export function parseSilences(lines: readonly string[], durationSeconds: number, minSeconds: number): SilenceSpan[] {
  return silentSpans(lines, durationSeconds).filter((span) => span.end - span.start >= minSeconds).map((span) => ({
    startSeconds: Math.round(span.start), durationSeconds: Math.round(span.end - span.start),
    ...(span.end >= durationSeconds - 1 ? { toEnd: true as const } : {}) }));
}

export interface SilenceRequest {
  runner: ProcessRunner; ffmpegPath: string;
  /** Any file with audio; the picture is not decoded. */
  media: string;
  durationSeconds: number; thresholdDb: number; minSeconds: number;
  signal: AbortSignal; onSpawn?: ((control: ProcessControl) => void) | undefined;
}

/** Runs `silencedetect` over a file's audio; its lines. Throws on process failure. */
async function silenceLines(request: SilenceRequest): Promise<string[]> {
  const lines: string[] = [];
  await request.runner(request.ffmpegPath, ["-nostdin", "-hide_banner", "-nostats", "-v", "info", "-threads", "1",
    "-protocol_whitelist", "file", "-i", request.media, "-vn", "-af", `silencedetect=noise=${request.thresholdDb}dB:d=${request.minSeconds}`,
    "-f", "null", "-"], {
    signal: request.signal, timeoutMs: Math.max(5 * 60_000, request.durationSeconds * 100), discardStdout: true,
    onStderrLine: (line) => { if (line.includes("silence_")) lines.push(line); },
    ...(request.onSpawn ? { onSpawn: request.onSpawn } : {}),
  });
  return lines;
}

/** Exact pauses of a media file, for editing (module `video-editor`). */
export async function findPauses(request: SilenceRequest): Promise<{ start: number; end: number }[]> {
  return silentSpans(await silenceLines(request), request.durationSeconds);
}

/** Long silent stretches of the decoded WAV, for the transcript's note. */
export async function detectSilences(options: {
  runner: ProcessRunner; ffmpegPath: string; wav: string; durationSeconds: number; settings: RecordingSilenceSettings;
  signal: AbortSignal; onSpawn?: ((control: ProcessControl) => void) | undefined;
}): Promise<SilenceSpan[]> {
  const { settings, wav, ...rest } = options;
  return parseSilences(await silenceLines({ ...rest, media: wav, ...settings }), options.durationSeconds, settings.minSeconds);
}

/** "13:30" or "1:13:30". */
export function clock(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor(total % 3600 / 60);
  const s = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** Human summary, e.g. "no audio signal from 13:23 to the end (68 min)" or "… from 5:00 for 90 s". */
export function describeSilences(spans: readonly SilenceSpan[]): string | undefined {
  if (!spans.length) return undefined;
  const length = (seconds: number) => seconds >= 120 ? `${Math.round(seconds / 60)} min` : `${seconds} s`;
  return `no audio signal ${spans.map((span) => span.toEnd
    ? `from ${clock(span.startSeconds)} to the end (${length(span.durationSeconds)})`
    : `from ${clock(span.startSeconds)} for ${length(span.durationSeconds)}`).join(", ")}`;
}
