import { rm } from "node:fs/promises";
import { join } from "node:path";
import { errorCode, ModuleError, type ProcessControl, type ProcessRunner } from "../core-api.js";
import { readTimedTranscript, type RecordingsApi } from "../recordings/api.js";

export interface Span { start: number; end: number }
export interface Word extends Span { text: string }

/** Marks speech that stayed without words; `UNRECOGNISED` in `pipeline/transcript.py` is the same. */
export const UNRECOGNISED = "[?]";
const MIN_SPEECH_SECONDS = 0.8;
const JOIN_SECONDS = 1;
const PAD_SECONDS = 0.15;
/** Each one starts the speech model again. */
const MAX_REPEATS = 40;

/**
 * Stretches with sound but without words. Whisper often skips one of two identical takes, which is exactly what a rough
 * cut is about; without this such speech would disappear from the video unnoticed.
 */
export function speechWithoutWords(words: readonly Span[], pauses: readonly Span[], durationSeconds: number): Span[] {
  const covered = [...words, ...pauses].filter((span) => span.end > span.start).sort((a, b) => a.start - b.start);
  const pieces: Span[] = [];
  let cursor = 0;
  for (const span of [...covered, { start: durationSeconds, end: durationSeconds }]) {
    if (span.start - cursor > 0.05) pieces.push({ start: cursor, end: Math.min(span.start, durationSeconds) });
    cursor = Math.max(cursor, span.end);
  }
  const gaps: (Span & { speech: number })[] = [];
  for (const piece of pieces) {
    const last = gaps.at(-1);
    const speech = piece.end - piece.start;
    if (last && piece.start - last.end <= JOIN_SECONDS && !words.some((word) => word.end > last.end && word.start < piece.start)) {
      last.end = piece.end;
      last.speech += speech;
    } else gaps.push({ ...piece, speech });
  }
  return gaps.filter((gap) => gap.speech >= MIN_SPEECH_SECONDS).map(({ start, end }) => ({ start, end }));
}

/** Recognises every such stretch once more on its own; what still has no words becomes one `UNRECOGNISED` word. */
export async function fillGaps(options: {
  words: readonly Word[]; pauses: readonly Span[]; media: string; durationSeconds: number; folder: string;
  recordings: RecordingsApi; runner: ProcessRunner; ffmpegPath: string; signal: AbortSignal; onSpawn: (control: ProcessControl) => void;
  onProgress: (percent: number) => void;
}): Promise<Word[]> {
  const gaps = speechWithoutWords(options.words, options.pauses, options.durationSeconds);
  const found: Word[] = [...options.words];
  for (const [index, gap] of gaps.entries()) {
    const words = index < MAX_REPEATS ? await recognise(gap, options) : [];
    found.push(...words.length ? words : [{ ...gap, text: UNRECOGNISED }]);
    options.onProgress((index + 1) / gaps.length * 100);
  }
  return found.sort((a, b) => a.start - b.start);
}

async function recognise(gap: Span, options: Parameters<typeof fillGaps>[0]): Promise<Word[]> {
  const from = Math.max(0, gap.start - PAD_SECONDS);
  const durationSeconds = Math.min(options.durationSeconds, gap.end + PAD_SECONDS) - from;
  const clip = join(options.folder, "gap.wav");
  try {
    await options.runner(options.ffmpegPath, ["-nostdin", "-hide_banner", "-v", "error", "-ss", from.toFixed(3), "-t", durationSeconds.toFixed(3),
      "-protocol_whitelist", "file", "-i", options.media, "-vn", "-ac", "1", "-ar", "16000", "-y", clip],
    { signal: options.signal, timeoutMs: 5 * 60_000, onSpawn: options.onSpawn });
    const result = await options.recordings.transcribeMedia({ media: clip, outputDirectory: options.folder, key: "gap", durationSeconds, signal: options.signal });
    const timed = await readTimedTranscript(result.words);
    return (timed?.phrases ?? []).flatMap((phrase) => phrase.words).filter((word) => word.text.trim())
      .map((word) => ({ text: word.text, start: Math.max(gap.start, from + word.start), end: Math.min(gap.end, from + word.end) }))
      .filter((word) => word.end > word.start);
  } catch (error) {
    if (options.signal.aborted) throw new ModuleError("VIDEO_EDITOR_INTERRUPTED");
    if (errorCode(error, "") === "RECORDINGS_STOPPED") throw error;
    return [];
  } finally {
    for (const name of ["gap.wav", "gap.txt", "gap.words.json"]) await rm(join(options.folder, name), { force: true });
  }
}
