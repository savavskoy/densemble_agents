/**
 * Two-language transcription (spec 020, D6): which chunks of the main-language pass need a secondary-language pass,
 * and how the two passes are merged by time. Pure functions on whisper words; `transcribe.ts` runs the passes.
 */
import { DEFAULT_CUES, foldKey, nearEntry, similarity, soundKey, type Glossary } from "./glossary.js";
import type { ScoredWord, TimedSegment, TimedWord } from "./timed.js";

export interface Languages { main: string; secondary: string }

/** Secondary words accepted without a glossary match (plan D6, 4). */
const MIN_PROBABILITY = 0.6;
/** A secondary-pass span matching a glossary entry this closely is spelled as the entry. */
const MIN_SIMILARITY = 0.8;
/** Longest phrase (words) looked up in the glossary; windows of main-pass words compared for (b). */
const MAX_PHRASE_WORDS = 6;
const MAX_NEAR_WORDS = MAX_PHRASE_WORDS;
/** Shorter sound keys only match exactly: "tal" must not catch every «так». */
const MIN_FUZZY_KEY = 4;
/** (e): a speech chunk this long with fewer main-pass words per second than this. */
const SPARSE_MIN_SECONDS = 1.5;
const SPARSE_WORDS_PER_SECOND = 0.5;

const CYRILLIC_LANGUAGES = new Set(["uk", "ru", "be", "bg", "sr", "mk", "kk", "tg", "mn", "ba", "tt"]);
type Script = "cyrillic" | "latin" | "other";

/** The script a language is written in; undefined when (a) cannot be judged by script (e.g. zh, ar). */
export function languageScript(language: string): Script | undefined {
  if (CYRILLIC_LANGUAGES.has(language)) return "cyrillic";
  return /^(?:zh|ja|ko|ar|he|fa|ur|hi|bn|ta|te|th|el|ka|hy|am|my|km|lo|si|ml|kn|gu|pa|mr|ne|bo|yi|ps|sd|as)$/u.test(language)
    ? "other" : "latin";
}

/** The script of a word's letters; undefined without letters (numbers, punctuation). */
export function wordScript(text: string): Script | undefined {
  if (/\p{Script=Cyrillic}/u.test(text)) return "cyrillic";
  if (/\p{Script=Latin}/u.test(text)) return "latin";
  return /\p{L}/u.test(text) ? "other" : undefined;
}

interface IndexedEntry { term: string; key: string; words: number; translation?: string }
/** A glossary prepared once per transcription: sound keys, word counts, translations and cues. */
export interface GlossaryIndex {
  entries: IndexedEntry[];
  byKey: Map<string, IndexedEntry>;
  translations: Map<string, number>;
  cues: string[];
}

export function indexGlossary(glossary: Glossary, main: string): GlossaryIndex {
  const entries = glossary.entries.map((entry) => ({ term: entry.term, key: soundKey(entry.term),
    words: entry.term.split(/\s+/u).filter(Boolean).length,
    ...(entry.translation ? { translation: foldKey(entry.translation) } : {}) })).filter((entry) => entry.key);
  const translations = new Map<string, number>();
  for (const entry of entries) if (entry.translation) translations.set(entry.translation, entry.translation.split(" ").length);
  const cues = (glossary.cues.length ? glossary.cues : DEFAULT_CUES[main] ?? []).map(foldKey).filter(Boolean);
  return { entries, byKey: new Map(entries.map((entry) => [entry.key, entry])), translations, cues };
}

/** A whole entry, not one of its words: «музику» must not match "poner la música" (Ukrainian cognates stay). */
const near = (key: string, index: GlossaryIndex): boolean => index.byKey.has(key) ||
  (key.length >= MIN_FUZZY_KEY && index.entries.some((entry) => entry.key.length >= MIN_FUZZY_KEY && nearEntry(key, entry.key)));

/** Why a main-pass word may be secondary speech: (a) `script`, (b) `near`; false when neither. */
export type WordFlag = "script" | "near" | false;

/**
 * Main-pass words that may be secondary-language speech: (a) letters in another script than the main language's,
 * (b) a transliteration of 1–3 words near a whole glossary entry («Понте ля чакета» ~ "ponte la chaqueta").
 */
export function wordFlags(words: readonly TimedWord[], index: GlossaryIndex, main: string): WordFlag[] {
  const script = languageScript(main);
  const flags: WordFlag[] = words.map((word) => {
    const own = wordScript(word.text);
    return script !== undefined && script !== "other" && own !== undefined && own !== script ? "script" : false;
  });
  if (!index.entries.length) return flags;
  for (let start = 0; start < words.length; start++) {
    for (let size = 1; size <= MAX_NEAR_WORDS && start + size <= words.length; size++) {
      const key = soundKey(words.slice(start, start + size).map((word) => word.text).join(" "));
      if (key && near(key, index)) for (let at = start; at < start + size; at++) flags[at] ||= "near";
    }
  }
  return flags;
}

export function flagWords(words: readonly TimedWord[], index: GlossaryIndex, main: string): boolean[] {
  return wordFlags(words, index, main).map(Boolean);
}

/**
 * Plan D6, 2: a chunk goes to the secondary pass when it has a flagged word (a, b), a glossary translation (c) or a
 * cue phrase (d) such as «слово» or «по-іспанськи»; and (e) when the main pass heard almost nothing in a chunk the
 * speech detector found speech in (whisper drops speech in a language it was not told to expect).
 */
export function isCandidate(segments: readonly TimedSegment[], index: GlossaryIndex, main: string, seconds = 0): boolean {
  const words = segments.flatMap((segment) => segment.words);
  if (seconds >= SPARSE_MIN_SECONDS && words.length / seconds < SPARSE_WORDS_PER_SECOND) return true;
  if (flagWords(words, index, main).some(Boolean)) return true;
  const text = ` ${foldKey(words.map((word) => word.text).join(" "))} `;
  for (const translation of index.translations.keys()) if (text.includes(` ${translation} `)) return true;
  return index.cues.some((cue) => text.includes(` ${cue} `));
}

/** Seconds two spans share. */
const shared = (a: TimedWord, from: number, to: number) => Math.min(a.end, to) - Math.max(a.start, from);
/**
 * Where a main word was most likely spoken: whisper stretches the first word after speech it skipped back over that
 * speech («Сюди» at 7.7–11.5 s after a dropped Spanish sentence), so a word lasts at most 0.3 s + 0.12 s per letter,
 * counted back from its end.
 */
const spoken = (word: TimedWord): TimedWord => ({ ...word, start: Math.max(word.start, word.end - 0.3 - 0.12 * [...word.text].length) });
/** A main word is covered by a span when at least half of where it was spoken lies inside. */
const covered = (word: TimedWord, from: number, to: number) => {
  const own = spoken(word);
  return shared(own, from, to) >= Math.max(0.025, (own.end - own.start) / 2);
};

/**
 * Glossary spans in a pass's words: at each position the closest entry over windows of 1–6 words (an exact sound key
 * first, then the higher similarity, then the longer window), spelled as the entry. A fuzzy window must not gain by its
 * first word («А понерсе» is «А» + "ponerse"), and a window written wholly in Latin letters matches fuzzily only with
 * the entry's word count and first word: "se pone nervioso" is not "me pongo nervioso", "Ponte la jaqueta" is
 * "ponte la chaqueta".
 */
function glossarySpans(words: readonly ScoredWord[], index: GlossaryIndex): { from: number; to: number; entry: IndexedEntry }[] {
  const spans: { from: number; to: number; entry: IndexedEntry }[] = [];
  const letters = (word: TimedWord | undefined) => word !== undefined && /\p{L}/u.test(word.text);
  const keyOf = (from: number, to: number) => soundKey(words.slice(from, to).map((word) => word.text).join(" "));
  const fuzzy = (key: string, from: number, to: number) => {
    const latin = words.slice(from, to).every((word) => wordScript(word.text) !== "cyrillic");
    let best: { entry: IndexedEntry; score: number } | undefined;
    for (const entry of index.entries) {
      if (entry.key.length < MIN_FUZZY_KEY || Math.abs(entry.key.length - key.length) > entry.key.length * (1 - MIN_SIMILARITY)) continue;
      if (latin && (entry.words !== to - from || soundKey(entry.term.split(/\s+/u)[0]!) !== soundKey(words[from]!.text))) continue;
      const score = similarity(key, entry.key);
      if (score >= MIN_SIMILARITY && (!best || score > best.score)) best = { entry, score };
    }
    return best;
  };
  for (let at = 0; at < words.length;) {
    let best: { size: number; entry: IndexedEntry; score: number } | undefined;
    // A window starts and ends on a word with letters: "7:" must not pull «Фраза №7» into "ponerse las pilas".
    if (!letters(words[at])) { at++; continue; }
    const better = (size: number, entry: IndexedEntry, score: number) => {
      if (!best || score > best.score || (score === best.score && size > best.size)) best = { size, entry, score };
    };
    for (let size = Math.min(MAX_PHRASE_WORDS, words.length - at); size >= 1; size--) {
      if (!letters(words[at + size - 1])) continue;
      const key = keyOf(at, at + size);
      if (!key) continue;
      const exact = index.byKey.get(key);
      if (exact) { better(size, exact, 1); continue; }
      if (key.length < MIN_FUZZY_KEY) continue;
      const found = fuzzy(key, at, at + size);
      if (!found) continue;
      // Without its first word the window matches as well or better: the span starts later.
      if (size > 1) {
        const shorter = keyOf(at + 1, at + size);
        if (index.byKey.get(shorter) === found.entry || (shorter && similarity(shorter, found.entry.key) >= found.score)) continue;
      }
      better(size, found.entry, found.score);
    }
    const found = best as { size: number; entry: IndexedEntry } | undefined;
    if (found) { spans.push({ from: at, to: at + found.size, entry: found.entry }); at += found.size; }
    else at++;
  }
  return spans;
}

/** An entry's words on the span's times: one to one when the counts agree, else the span split evenly. */
function entryWords(span: readonly ScoredWord[], term: string, lang: string): TimedWord[] {
  const parts = term.split(/\s+/u).filter(Boolean);
  const from = span[0]!.start;
  const to = Math.max(from, ...span.map((word) => word.end));
  // The entry carries its own punctuation; a sentence end spoken after it is kept, so phrases still split there.
  const tail = /[.!?…,]+$/u.exec(span.at(-1)!.text)?.[0] ?? "";
  const words = parts.map((text, at) => parts.length === span.length
    ? { start: span[at]!.start, end: span[at]!.end, text, lang }
    : { start: from + (to - from) * at / parts.length, end: from + (to - from) * (at + 1) / parts.length, text, lang });
  if (tail && !/[.!?…,]$/u.test(words.at(-1)!.text)) words.at(-1)!.text += tail;
  // A sentence-initial capital is case, not spelling: "Me pongo…" stays capitalised for the entry "me pongo nervioso".
  if (/^[^\p{L}]*\p{Lu}/u.test(span[0]!.text) && /^\p{Ll}/u.test(words[0]!.text)) {
    words[0]!.text = words[0]!.text.charAt(0).toLocaleUpperCase() + words[0]!.text.slice(1);
  }
  return words.map((word) => ({ ...word, start: round(word.start), end: round(word.end) }));
}

const round = (seconds: number) => Math.round(seconds * 1000) / 1000;
const plain = (word: TimedWord, lang: string): TimedWord => ({ start: word.start, end: word.end, text: word.text, lang });

/** The main pass of a chunk that needed no secondary pass, with `lang` on every word. */
export function markMain(segments: readonly TimedSegment[], languages: Languages): TimedSegment[] {
  return segments.map((segment) => ({ ...segment, words: segment.words.map((word) => plain(word, mainOrScript(word, languages))) }));
}

/** A main-pass word written in the secondary language's (different) script is that language: «MaxiTalk». */
function mainOrScript(word: TimedWord, languages: Languages): string {
  const own = wordScript(word.text);
  const main = languageScript(languages.main);
  return own !== undefined && main !== "other" && own !== main && own === languageScript(languages.secondary) ? languages.secondary : languages.main;
}

/**
 * Whisper sometimes loops on audio it does not understand ("me pones me pones me pones …"): an n-gram of 1–8 words
 * repeated 3+ times in a row is kept once.
 */
export function collapseLoops<T extends TimedWord>(words: readonly T[]): T[] {
  // n-grams of up to 8 words: "Oye, ¿me pones un café y una tostada?" ×8.
  const kept = [...words];
  const same = (a: number, b: number, size: number) => {
    for (let at = 0; at < size; at++) if (foldKey(kept[a + at]!.text) !== foldKey(kept[b + at]!.text)) return false;
    return true;
  };
  for (let size = 1; size <= 8; size++) {
    for (let at = 0; at + 3 * size <= kept.length; at++) {
      let repeats = 1;
      while (at + (repeats + 1) * size <= kept.length && same(at, at + repeats * size, size)) repeats++;
      if (repeats >= 3) kept.splice(at + size, (repeats - 1) * size);
    }
  }
  return kept;
}

/** A stretch counts as not heard by the main pass when its spoken words cover at most this share of it. */
const GAP_SHARE = 0.25;
/** A confident secondary word outside a glossary span fills a gap only with no main word this close. */
const GAP_MARGIN_SECONDS = 0.3;
const mean = (words: readonly ScoredWord[]) => words.reduce((sum, word) => sum + (word.p ?? 0), 0) / Math.max(1, words.length);

/**
 * Plan D6, 4, for one candidate chunk (loops in the secondary pass collapsed first):
 * - main words matching a glossary entry («Понте ля чакета», «кітар ла меса», a Latin "Me pones") are spelled as the
 *   entry with their own times (FR-019);
 * - a secondary span matching a glossary entry replaces the other main words it covers when at least half of them
 *   are flagged and none is already in the secondary script, spelled as the entry with the secondary pass's times;
 * - other secondary words with mean token probability ≥ 0.6 replace main words only when every word they cover is a
 *   transliteration (b): main words already in the secondary script (a) are kept;
 * - a glossary span or confident word also fills a stretch the main pass did not hear when its probability is ≥ 0.6
 *   (dialogue the main pass dropped): a glossary span when the main words cover at most a quarter of it, other words
 *   in runs of 2+ when no main word lies within 0.3 s.
 * The rest stays main. A main word stretched back over inserted words (its spoken part after them) starts after them; words are clamped so they
 * never overlap or go backwards; segments follow the main pass.
 */
export function mergeChunk(main: readonly TimedSegment[], secondary: readonly TimedSegment[], index: GlossaryIndex,
  languages: Languages): TimedSegment[] {
  const mainWords = main.flatMap((segment) => segment.words);
  const flags = wordFlags(mainWords, index, languages.main);
  const second = collapseLoops(secondary.flatMap((segment) => segment.words) as ScoredWord[]);
  const replacements: { words: TimedWord[]; remove: number[]; inserted: boolean }[] = [];
  const removed = new Set<number>();
  const accept = (words: TimedWord[], remove: number[], inserted: boolean) => {
    replacements.push({ words, remove, inserted });
    for (const position of remove) removed.add(position);
  };
  for (const span of glossarySpans(mainWords, index)) {
    accept(entryWords(mainWords.slice(span.from, span.to), span.entry.term, languages.secondary),
      Array.from({ length: span.to - span.from }, (_, at) => span.from + at), false);
  }
  const overlapping = (from: number, to: number) => mainWords.flatMap((word, position) => shared(spoken(word), from, to) > 0 ? [position] : []);
  const unheard = (from: number, to: number) =>
    mainWords.reduce((sum, word) => sum + Math.max(0, shared(spoken(word), from, to)), 0) <= GAP_SHARE * Math.max(0.05, to - from);
  const silent = (from: number, to: number) => !mainWords.some((word) => shared(word, from - GAP_MARGIN_SECONDS, to + GAP_MARGIN_SECONDS) > 0);
  const spans = glossarySpans(second, index);
  const inSpan = new Set(spans.flatMap((span) => Array.from({ length: span.to - span.from }, (_, at) => span.from + at)));
  for (const span of spans) {
    const source = second.slice(span.from, span.to);
    const words = entryWords(source, span.entry.term, languages.secondary);
    const from = words[0]!.start;
    const to = words.at(-1)!.end;
    const near = overlapping(from, to);
    if (near.some((position) => removed.has(position) || flags[position] === "script")) continue;
    const hit = near.filter((position) => covered(mainWords[position]!, from, to));
    if (hit.length && hit.filter((position) => flags[position]).length * 2 >= hit.length) accept(words, hit, false);
    else if (!hit.length && unheard(from, to) && mean(source) >= MIN_PROBABILITY) accept(words, [], true);
  }
  const gaps: number[] = [];
  second.forEach((word, at) => {
    if (inSpan.has(at) || (word.p ?? 0) < MIN_PROBABILITY || !/\p{L}/u.test(word.text)) return;
    const hit = mainWords.flatMap((item, position) =>
      covered(item, word.start, word.end) || shared(spoken(item), word.start, word.end) >= (word.end - word.start) / 2 ? [position] : []);
    if (hit.some((position) => removed.has(position))) return;
    if (hit.length && hit.every((position) => flags[position] === "near")) accept([plain(word, languages.secondary)], hit, false);
    else if (!hit.length && silent(word.start, word.end) &&
      !replacements.some((replacement) => replacement.words.some((other) => shared(other, word.start, word.end) > 0))) gaps.push(at);
  });
  // A lone confident word in a gap is too often a translation of a breath or a cut-off main word: runs of 2+ only.
  const next = (at: number, step: number) => gaps.includes(at + step) &&
    Math.abs((step > 0 ? second[at + step]!.start - second[at]!.end : second[at]!.start - second[at + step]!.end)) < 0.5;
  for (const at of gaps) if (next(at, -1) || next(at, 1)) accept([plain(second[at]!, languages.secondary)], [], true);
  const inserted = replacements.filter((replacement) => replacement.inserted)
    .map((replacement) => ({ from: replacement.words[0]!.start, to: replacement.words.at(-1)!.end }));
  const kept = mainWords.flatMap((word, position) => {
    if (removed.has(position)) return [];
    let start = word.start;
    for (const span of inserted) if (start < span.to && word.end > span.to && spoken(word).start >= span.from - 0.05) start = span.to;
    return [{ ...plain(word, mainOrScript(word, languages)), start }];
  });
  const merged = [...kept, ...replacements.flatMap((replacement) => replacement.words)].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let at = 1; at < merged.length; at++) {
    const previous = merged[at - 1]!;
    if (merged[at]!.start < previous.end) previous.end = Math.max(previous.start, merged[at]!.start);
  }
  return assignSegments(merged, main.length ? main : secondary);
}

/** Each word into the segment whose span holds its start, else the nearest; segments widen to their words. */
function assignSegments(words: readonly TimedWord[], frames: readonly TimedSegment[]): TimedSegment[] {
  if (!frames.length) return words.length ? [{ start: words[0]!.start, end: words.at(-1)!.end, words: [...words] }] : [];
  const segments = frames.map((frame) => ({ start: frame.start, end: frame.end, words: [] as TimedWord[] }));
  for (const word of words) {
    let best = 0;
    let distance = Number.POSITIVE_INFINITY;
    segments.forEach((segment, at) => {
      const gap = word.start < segment.start ? segment.start - word.start : word.start > segment.end ? word.start - segment.end : 0;
      if (gap < distance) { distance = gap; best = at; }
    });
    segments[best]!.words.push(word);
  }
  return segments.filter((segment) => segment.words.length).map((segment) => ({
    start: Math.min(segment.start, segment.words[0]!.start), end: Math.max(segment.end, ...segment.words.map((word) => word.end)),
    words: segment.words,
  }));
}
