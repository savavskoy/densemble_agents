/**
 * `reels_transcript_fix` (spec 020, US5, FR-021): the agent corrects single words by time. Pure: the whole list
 * applies or nothing does; timings never change.
 */
import { foldKey, type Glossary, type TimedTranscript, type TimedWord } from "../recordings/api.js";

export interface TranscriptFix { at: number; from: string; to: string; lang?: string | undefined }
export type FixOutcome = { ok: true; transcript: TimedTranscript; applied: number } | { ok: false; reasons: string[] };

/** A word as `from` names it: case, accents and edge punctuation ignored. */
const normal = (text: string) => foldKey(text);
const AT_SECONDS = 0.5;

/**
 * Each fix names the one word starting within ±0.5 s of `at` whose text is `from` (or the run of consecutive words
 * `from` spells). `to` has the same number of words (each keeps its own times), or is one word spanning them all.
 * `lang`, when given, must be a language of the video's two-language mode; otherwise a fixed word takes the secondary
 * language when `to` is a glossary term. Rejected: no match, several matches, a word fixed twice, a bad `to` or `lang`.
 */
export function applyFixes(transcript: TimedTranscript, fixes: readonly TranscriptFix[], glossary?: Glossary): FixOutcome {
  const words = transcript.phrases.flatMap((phrase, p) => phrase.words.map((word, w) => ({ word, p, w })));
  const terms = new Set((glossary?.entries ?? []).map((entry) => normal(entry.term)));
  const languages = transcript.languages;
  const reasons: string[] = [];
  const touched = new Set<string>();
  const plans: { targets: typeof words; parts: string[]; lang?: string }[] = [];
  fixes.forEach((fix, index) => {
    const label = `fix ${index + 1}`;
    const from = fix.from.trim().split(/\s+/u).filter(Boolean);
    const parts = fix.to.trim().split(/\s+/u).filter(Boolean);
    if (!from.length || !parts.length || [...fix.to.trim()].length > 80 || /\p{Cc}/u.test(fix.to)) {
      reasons.push(`${label}: invalid text`); return;
    }
    if (parts.length !== from.length && parts.length !== 1) { reasons.push(`${label}: to must have ${from.length} word(s) or be one word`); return; }
    if (fix.lang !== undefined && (!languages || ![languages.main, languages.secondary].includes(fix.lang))) {
      reasons.push(`${label}: lang must be ${languages ? `${languages.main} or ${languages.secondary}` : "omitted in single-language mode"}`);
      return;
    }
    const matches: (typeof words)[] = [];
    words.forEach((item, start) => {
      if (Math.abs(item.word.start - fix.at) > AT_SECONDS) return;
      const run = words.slice(start, start + from.length);
      if (run.length === from.length && run.every((entry, at) => entry.p === item.p && normal(entry.word.text) === normal(from[at]!))) matches.push(run);
    });
    if (matches.length !== 1) { reasons.push(`${label}: ${matches.length ? "several words match" : "no word matches"} near ${fix.at}s`); return; }
    const targets = matches[0]!;
    const keys = targets.map((entry) => `${entry.p}:${entry.w}`);
    if (keys.some((key) => touched.has(key))) { reasons.push(`${label}: a word is fixed twice`); return; }
    keys.forEach((key) => touched.add(key));
    const lang = fix.lang ?? (languages && terms.has(normal(fix.to)) ? languages.secondary : undefined);
    plans.push({ targets, parts, ...(lang ? { lang } : {}) });
  });
  if (reasons.length) return { ok: false, reasons };
  const phrases = transcript.phrases.map((phrase) => ({ ...phrase, words: phrase.words.map((word) => ({ ...word })) as (TimedWord | undefined)[] }));
  for (const plan of plans) {
    const first = plan.targets[0]!;
    const set = (word: TimedWord, text: string): TimedWord => ({ ...word, text, ...(plan.lang ? { lang: plan.lang } : {}) });
    if (plan.parts.length === plan.targets.length) {
      plan.targets.forEach((entry, at) => { phrases[entry.p]!.words[entry.w] = set(entry.word, plan.parts[at]!); });
    } else {
      phrases[first.p]!.words[first.w] = set({ ...first.word, end: plan.targets.at(-1)!.word.end }, plan.parts[0]!);
      for (const entry of plan.targets.slice(1)) phrases[entry.p]!.words[entry.w] = undefined;
    }
  }
  const fixed = phrases.map((phrase) => {
    const kept = phrase.words.filter((word): word is TimedWord => word !== undefined);
    return { ...phrase, words: kept, text: kept.map((word) => word.text).join(" ") };
  });
  return { ok: true, transcript: { ...transcript, phrases: fixed }, applied: plans.length };
}
