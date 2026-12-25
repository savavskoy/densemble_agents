import { cleanWords, type ReelWord } from "./words.js";

/** Output frame (FR-011: vertical 9:16). */
export const FRAME = Object.freeze({ width: 1080, height: 1920, fps: 30 });
/** The title is shown during the first seconds of a reel. */
export const TITLE_SECONDS = 3;
const SUBTITLE = Object.freeze({ fontSize: 68, lineHeight: 90, maxWidth: 940, maxLines: 2, baseline: 1380 });
const TITLE = Object.freeze({ fontSize: 72, lineHeight: 92, maxWidth: 940, maxLines: 3, top: 300 });
/** On-screen text of a composed segment: where the title goes, moved below the title while both are shown. */
const TEXT = Object.freeze({ fontSize: 56, lineHeight: 74, maxWidth: 940, maxLines: 8, top: 300, belowTitle: 40 });
/** Bold sans glyphs average about this share of the font size; wrapping is an estimate with margin. */
const CHAR_WIDTH = 0.6;
/** A gap this long ends a subtitle card; the last word stays visible this long after it ends. */
const CARD_GAP_SECONDS = 0.8;
const HOLD_SECONDS = 0.4;
/** FR-027: one big word at a time, held this long after it ends when a pause follows. */
const WORD = Object.freeze({ fontSize: 110, maxWidth: 1000, hold: 0.3, strokeWidth: 14 });
/** Spec 020, D10: subtitles under the face of a full-screen speaker; this far below a fitted picture. */
export const SPEAKER_BASELINE = 1700;
const BELOW_PICTURE_GAP = 40;

/** A subtitle card: up to two lines of one phrase, or one big word (`single`); `words` have times relative to the reel start. */
export interface SubtitleCard { words: ReelWord[]; lines: number[][]; start: number; end: number; single?: true }
/**
 * Where subtitles go from `start` to `end` (seconds from the reel start): their last baseline at `y`, or, `below`,
 * starting under a picture whose bottom edge is at `y`.
 */
export interface Placement { start: number; end: number; y: number; below?: true }
/** One stretch of the overlay stream: what is drawn from `start` to `end` (seconds from the reel start). */
export interface OverlayState { start: number; end: number; title: boolean; card?: number; word?: number; text?: number; place?: number }
/** Text shown from `start` to `end` (seconds from the reel start), e.g. a composed segment's caption. */
export interface OverlayText { start: number; end: number; text: string }

/** Greedy wrap by estimated width; returns word indexes per line. */
export function wrap(texts: readonly string[], fontSize: number, maxWidth: number): number[][] {
  const lines: number[][] = [];
  let width = 0;
  texts.forEach((text, index) => {
    const wordWidth = [...text].length * fontSize * CHAR_WIDTH;
    const space = fontSize * CHAR_WIDTH * 0.5;
    const line = lines.at(-1);
    if (line && width + space + wordWidth <= maxWidth) { line.push(index); width += space + wordWidth; }
    else { lines.push([index]); width = wordWidth; }
  });
  return lines;
}

/**
 * Words of a reel (relative times, clipped to it) grouped into cards: a card never joins two phrases or speakers,
 * ends after a sentence or a pause, and fits two lines.
 */
export function subtitleCards(words: readonly ReelWord[], start: number, end: number): SubtitleCard[] {
  const duration = end - start;
  const inside = reelWords(words, start, end);
  const groups: ReelWord[][] = [];
  for (const word of inside) {
    const group = groups.at(-1);
    const previous = group?.at(-1);
    const fits = group && wrap([...group, word].map((item) => item.text), SUBTITLE.fontSize, SUBTITLE.maxWidth).length <= SUBTITLE.maxLines;
    if (!group || !previous || !fits || previous.phrase !== word.phrase || previous.speaker !== word.speaker ||
        word.start - previous.end > CARD_GAP_SECONDS || /[.!?…]$/u.test(previous.text)) groups.push([word]);
    else group.push(word);
  }
  return groups.map((group, index) => {
    const next = groups[index + 1]?.[0]?.start ?? duration;
    return { words: group, lines: wrap(group.map((word) => word.text), SUBTITLE.fontSize, SUBTITLE.maxWidth),
      start: group[0]!.start, end: Math.min(next, duration, group.at(-1)!.end + HOLD_SECONDS) };
  });
}

/** Reel words (relative times, clipped to it) after `cleanWords`. */
function reelWords(words: readonly ReelWord[], start: number, end: number): ReelWord[] {
  const duration = end - start;
  return cleanWords(words).filter((word) => word.end > start && word.start < end)
    .map((word) => ({ ...word, start: Math.max(0, word.start - start), end: Math.min(duration, word.end - start) }));
}

/**
 * FR-027: one card per word, from its start until the next word starts, or until its end + 0.3 s when a longer
 * pause follows (never past the next word or the reel).
 */
export function wordCards(words: readonly ReelWord[], start: number, end: number): SubtitleCard[] {
  const duration = end - start;
  const inside = reelWords(words, start, end);
  return inside.flatMap((word, index): SubtitleCard[] => {
    const next = inside[index + 1]?.start ?? Number.POSITIVE_INFINITY;
    const until = Math.min(duration, next, next - word.end <= WORD.hold ? next : word.end + WORD.hold);
    return until > word.start ? [{ words: [word], lines: [[0]], start: word.start, end: until, single: true }] : [];
  });
}

/** Cards of the chosen style (FR-027: `word` unless `lines` is asked for). */
export function styledCards(words: readonly ReelWord[], start: number, end: number, style: "word" | "lines" = "word"): SubtitleCard[] {
  return style === "lines" ? subtitleCards(words, start, end) : wordCards(words, start, end);
}

/**
 * The overlay timeline: frame-aligned stretches with the title (first `TITLE_SECONDS`), the visible card and its
 * highlighted word (the one being spoken, kept through short gaps), the visible `texts` entry and the `places`
 * entry that positions the subtitles. Equal neighbours are merged.
 */
export function overlayTimeline(cards: readonly SubtitleCard[], duration: number, showTitle: boolean,
  texts: readonly OverlayText[] = [], places: readonly Placement[] = []): OverlayState[] {
  const frame = (seconds: number) => Math.round(Math.min(duration, Math.max(0, seconds)) * FRAME.fps) / FRAME.fps;
  const points = new Set([0, frame(duration)]);
  if (showTitle) points.add(frame(TITLE_SECONDS));
  for (const card of cards) {
    points.add(frame(card.start)); points.add(frame(card.end));
    for (const word of card.words) points.add(frame(word.start));
  }
  for (const item of [...texts, ...places]) { points.add(frame(item.start)); points.add(frame(item.end)); }
  const sorted = [...points].filter((point) => point <= frame(duration)).sort((a, b) => a - b);
  const states: OverlayState[] = [];
  for (let index = 0; index + 1 < sorted.length; index++) {
    const start = sorted[index]!;
    const end = sorted[index + 1]!;
    if (end - start <= 0) continue;
    const at = start + 1e-6;
    const card = cards.findIndex((item) => frame(item.start) <= at && at < frame(item.end));
    let word: number | undefined;
    if (card >= 0) {
      const words = cards[card]!.words;
      for (let candidate = 0; candidate < words.length; candidate++) if (frame(words[candidate]!.start) <= at) word = candidate;
    }
    const text = texts.findIndex((item) => frame(item.start) <= at && at < frame(item.end));
    // Placement matters only under a card.
    const place = card >= 0 ? places.findIndex((item) => frame(item.start) <= at && at < frame(item.end)) : -1;
    const state: OverlayState = { start, end, title: showTitle && start < frame(TITLE_SECONDS),
      ...(card >= 0 ? { card } : {}), ...(word !== undefined ? { word } : {}), ...(text >= 0 ? { text } : {}), ...(place >= 0 ? { place } : {}) };
    const previous = states.at(-1);
    if (previous && previous.title === state.title && previous.card === state.card && previous.word === state.word &&
        previous.text === state.text && previous.place === state.place) previous.end = end;
    else states.push(state);
  }
  return states;
}

const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** macOS draws Helvetica Neue; Linux images have Noto Sans (Cyrillic, Latin, ¿ ¡ ñ; spec 020, D3). */
const FONT = 'font-family="Helvetica Neue, Arial, Noto Sans, sans-serif" font-weight="700" text-anchor="middle" stroke="#000" ' +
  'stroke-linejoin="round" paint-order="stroke" fill="#fff" xml:space="preserve"';

/** Centred lines of `text`, the first baseline at `top`; the number of lines drawn. */
function block(parts: string[], text: string, style: { fontSize: number; lineHeight: number; maxWidth: number; maxLines: number },
  top: number, strokeWidth: number): number {
  const words = text.split(/\s+/u).filter(Boolean);
  const lines = wrap(words, style.fontSize, style.maxWidth).slice(0, style.maxLines);
  parts.push(`<g ${FONT} font-size="${style.fontSize}" stroke-width="${strokeWidth}">${lines.map((line, index) =>
    `<text x="${FRAME.width / 2}" y="${top + index * style.lineHeight}">${escape(line.map((at) => words[at]).join(" "))}</text>`).join("")}</g>`);
  return lines.length;
}

/** Spec 020, D8: a secondary-language word is italic light blue; `spoken`, it turns yellow and stays italic. */
function styledWord(word: ReelWord, spoken: boolean): string {
  const text = escape(word.text);
  const italic = word.lang ? ' font-style="italic"' : "";
  if (spoken) return `<tspan${italic} fill="#FFD400">${text}</tspan>`;
  return word.lang ? `<tspan${italic} fill="#5AD1FF">${text}</tspan>` : text;
}

/** FR-027: the font size of a single-word card, smaller when the word would be wider than `WORD.maxWidth`. */
export function wordFontSize(text: string): number {
  const width = [...text].length * WORD.fontSize * CHAR_WIDTH;
  return width <= WORD.maxWidth ? WORD.fontSize : Math.floor(WORD.fontSize * WORD.maxWidth / width);
}

/**
 * A transparent full-frame SVG for one overlay state; a text shown with the title goes below it, never over it.
 * Subtitles follow the state's `places` entry (default: last baseline at 1380).
 */
export function overlaySvg(state: Pick<OverlayState, "title" | "card" | "word" | "text" | "place">, cards: readonly SubtitleCard[], title: string,
  texts: readonly OverlayText[] = [], places: readonly Placement[] = []): string {
  const parts: string[] = [];
  let textTop = TEXT.top;
  if (state.title) {
    const lines = block(parts, title, TITLE, TITLE.top, 12);
    textTop = TITLE.top + (lines - 1) * TITLE.lineHeight + TEXT.belowTitle + TEXT.lineHeight;
  }
  const text = state.text === undefined ? undefined : texts[state.text];
  if (text) block(parts, text.text, TEXT, textTop, 10);
  const card = state.card === undefined ? undefined : cards[state.card];
  const place = state.place === undefined ? undefined : places[state.place];
  if (card?.single) {
    // One word, always the one being spoken: no highlight, only the secondary-language style.
    const word = card.words[0]!;
    const size = wordFontSize(word.text);
    const y = place?.below ? place.y + BELOW_PICTURE_GAP + Math.round(size * 0.75) : place?.y ?? SUBTITLE.baseline;
    parts.push(`<g ${FONT} font-size="${size}" stroke-width="${WORD.strokeWidth}"><text x="${FRAME.width / 2}" y="${y}">` +
      `${styledWord(word, false)}</text></g>`);
  } else if (card) {
    const top = place?.below ? place.y + BELOW_PICTURE_GAP + Math.round(SUBTITLE.fontSize * 0.75)
      : (place?.y ?? SUBTITLE.baseline) - (card.lines.length - 1) * SUBTITLE.lineHeight;
    parts.push(`<g ${FONT} font-size="${SUBTITLE.fontSize}" stroke-width="10">${card.lines.map((line, index) =>
      `<text x="${FRAME.width / 2}" y="${top + index * SUBTITLE.lineHeight}">${line.map((at) => styledWord(card.words[at]!, at === state.word))
        .join(" ")}</text>`).join("")}</g>`);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${FRAME.width}" height="${FRAME.height}">${parts.join("")}</svg>`;
}
