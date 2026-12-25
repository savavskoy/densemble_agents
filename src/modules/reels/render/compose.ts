import { ModuleError } from "../../core-api.js";
import { encode, CROP_FILTER, writeOverlays, type EncodeOptions } from "./render.js";
import { FRAME, styledCards, type OverlayText } from "./layout.js";
import { cleanWords, type ReelWord } from "./words.js";

/** One piece of a composed video: `from`–`to` seconds of `source`, already validated against its probe. */
export interface ComposePart {
  source: string;
  from: number;
  to: number;
  /** As displayed (rotation applied); a source wider than tall gets a blurred fill instead of a hard crop. */
  width: number;
  height: number;
  /** Without an audio stream the part gets silence. */
  audio: boolean;
  /** Shown for the whole part. */
  text?: string;
  /** Words of the whole source (absolute times); empty when it has no prepared transcript. */
  words: readonly ReelWord[];
}

export interface ComposeRenderRequest extends EncodeOptions {
  /** In output order. */
  parts: readonly ComposePart[];
  /** Burned-in subtitles from the parts' words. */
  subtitles: boolean;
  /** FR-027: one word at a time (default) or two lines with the spoken word highlighted. */
  subtitleStyle?: "word" | "lines";
  /** Shown during the first `TITLE_SECONDS`. */
  title?: string;
}

/** Each source's words inside its part, moved onto the output timeline; phrases never join across parts. */
export function composedWords(parts: readonly Pick<ComposePart, "from" | "to" | "words">[]): ReelWord[] {
  const words: ReelWord[] = [];
  let offset = 0;
  parts.forEach((part, index) => {
    for (const word of cleanWords(part.words)) {
      if (word.end <= part.from || word.start >= part.to) continue;
      words.push({ ...word, start: Math.max(part.from, word.start) - part.from + offset, end: Math.min(part.to, word.end) - part.from + offset,
        phrase: index * 1_000_000 + (word.phrase ?? 0) });
    }
    offset += part.to - part.from;
  });
  return words;
}

/** Each part's text over the part's stretch of the output. */
export function composedTexts(parts: readonly Pick<ComposePart, "from" | "to" | "text">[]): OverlayText[] {
  const texts: OverlayText[] = [];
  let offset = 0;
  for (const part of parts) {
    const length = part.to - part.from;
    if (part.text?.trim()) texts.push({ start: offset, end: offset + length, text: part.text.trim() });
    offset += length;
  }
  return texts;
}

const W = FRAME.width;
const H = FRAME.height;
/** A horizontal source: a blurred, cropped copy fills the frame (blurred small, for speed) and the whole picture sits on it. */
const FILL_FILTER = (index: number) => `split=2[b${index}][f${index}];` +
  `[b${index}]scale=${W / 4}:${H / 4}:force_original_aspect_ratio=increase,crop=${W / 4}:${H / 4},boxblur=12:2,` +
  `scale=${W}:${H}:flags=bilinear,setsar=1[bg${index}];` +
  `[f${index}]scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos,setsar=1[fg${index}];` +
  `[bg${index}][fg${index}]overlay=(W-w)/2:(H-h)/2,fps=${FRAME.fps}`;

/**
 * The filter graph of a composition: every part normalised to 1080×1920, 30 fps, SAR 1, yuv420p, 48 kHz stereo
 * (silence for a part without sound), padded or trimmed to its exact length, then joined with `concat`; the
 * overlay stream (input `overlayInput`) goes on top when given.
 */
export function composeFilter(parts: readonly Pick<ComposePart, "from" | "to" | "width" | "height" | "audio">[], overlayInput?: number): string {
  const chains: string[] = [];
  parts.forEach((part, index) => {
    const length = (part.to - part.from).toFixed(3);
    const shape = part.width > part.height ? FILL_FILTER(index) : CROP_FILTER;
    chains.push(`[${index}:v]${shape},format=yuv420p,tpad=stop_mode=clone:stop_duration=${length},trim=duration=${length},setpts=PTS-STARTPTS[v${index}]`);
    chains.push(part.audio
      ? `[${index}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=duration=${length},asetpts=PTS-STARTPTS[a${index}]`
      : `anullsrc=channel_layout=stereo:sample_rate=48000,aformat=sample_fmts=fltp,atrim=duration=${length},asetpts=PTS-STARTPTS[a${index}]`);
  });
  const joined = parts.map((_, index) => `[v${index}][a${index}]`).join("");
  chains.push(`${joined}concat=n=${parts.length}:v=1:a=1[cv][aout]`);
  chains.push(overlayInput === undefined ? "[cv]null[out]"
    : `[${overlayInput}:v]format=rgba[o];[cv][o]overlay=0:0:eof_action=repeat,format=yuv420p[out]`);
  return chains.join(";");
}

/**
 * Edits one vertical video from several parts (spec 018): see `composeFilter`; the parts' texts, the title and
 * subtitles come from the same PNG overlays as a reel. Same output limits and exclusive write as `renderReel`
 * (`renderReel` is the one-part, vertical-source case of the same encode). Sources are only read.
 */
export async function renderComposition(request: ComposeRenderRequest): Promise<{ path: string; bytes: number; durationSeconds: number }> {
  const { parts } = request;
  const duration = parts.reduce((sum, part) => sum + (part.to - part.from), 0);
  if (!parts.length || parts.some((part) => !(part.to > part.from))) throw new ModuleError("REELS_COMPOSE_INVALID");
  return encode(request, duration, async () => {
    const words = request.subtitles ? composedWords(parts) : [];
    const texts = composedTexts(parts);
    const overlays = await writeOverlays(request.workDir, request.signal, {
      ...(words.length ? { cards: styledCards(words, 0, duration, request.subtitleStyle) } : {}),
      ...(request.title ? { title: request.title } : {}),
      ...(texts.length ? { texts } : {}) }, duration);
    const inputs = parts.flatMap((part) => ["-ss", part.from.toFixed(3), "-t", (part.to - part.from).toFixed(3),
      "-protocol_whitelist", "file", "-i", part.source]);
    if (overlays) inputs.push("-f", "concat", "-protocol_whitelist", "file", "-i", overlays);
    return { inputs, filter: composeFilter(parts, overlays ? parts.length : undefined), maps: ["-map", "[out]", "-map", "[aout]"] };
  }, Math.max(10 * 60_000, duration * 15_000));
}
