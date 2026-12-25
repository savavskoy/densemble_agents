/**
 * Glossary of a two-language transcription (spec 020, D7): a Markdown list the owner edits, read fresh at each use.
 * Pure functions: parsing, uk→Latin transliteration, accent folding and fuzzy matching. No file access here.
 */

/** `term` as the secondary language spells it; `translation` in the main language, when given. */
export interface GlossaryEntry { term: string; translation?: string }
export interface Glossary { entries: GlossaryEntry[]; cues: string[]; ignored: number }

export const GLOSSARY_LIMITS = Object.freeze({ entries: 5_000, chars: 80, bytes: 1_000_000 });
/** Plan D6: languages the transcription accepts (whisper's ISO 639-1 codes). */
export const WHISPER_LANGUAGES = new Set(("en zh de es ru ko fr ja pt tr pl ca nl ar sv it id hi fi vi he uk el ms cs ro da hu ta no th " +
  "ur hr bg lt la mi ml cy sk te fa lv bn sr az sl kn et mk br eu is hy ne mn bs kk sq sw gl mr pa si km sn yo so af oc ka be tg sd gu " +
  "am yi lo uz fo ht ps tk nn mt sa lb my bo tl mg as tt ln ha ba jw su").split(" "));

const LIST = /^\s*[-*+]\s+(.*)$/u;
/** `term — translation`, `term – translation` or `term - translation` (a spaced dash). */
const SEPARATOR = /\s+[—–-]\s+/u;
const CONTROL = /\p{Cc}/u;

/**
 * Entries are list lines `- term` or `- term — translation`; list lines under a `## cues` heading are cue phrases.
 * Blank lines, other headings, prose and `<!-- … -->` comments are skipped silently; list lines that are empty, too
 * long, contain control characters or exceed the entry limit are counted in `ignored`. Duplicate terms keep the first.
 */
export function parseGlossary(text: string): Glossary {
  const entries: GlossaryEntry[] = [];
  const cues: string[] = [];
  const seen = new Set<string>();
  let ignored = 0;
  let section: "entries" | "cues" = "entries";
  const valid = (value: string) => value.length >= 1 && [...value].length <= GLOSSARY_LIMITS.chars && !CONTROL.test(value);
  for (const raw of text.replace(/<!--[\s\S]*?-->/gu, "").split(/\r?\n/u)) {
    const heading = /^\s*#{1,6}\s+(.*)$/u.exec(raw);
    if (heading) { section = heading[1]!.trim().toLocaleLowerCase() === "cues" ? "cues" : "entries"; continue; }
    const item = LIST.exec(raw);
    if (!item) continue;
    const body = item[1]!.trim();
    if (section === "cues") {
      if (valid(body) && cues.length < 200) cues.push(body); else ignored++;
      continue;
    }
    const [term, translation, ...rest] = body.split(SEPARATOR).map((part) => part.trim());
    if (!term || !valid(term) || rest.length || (translation !== undefined && !valid(translation)) ||
        entries.length >= GLOSSARY_LIMITS.entries) { ignored++; continue; }
    const key = foldKey(term);
    if (!key || seen.has(key)) { if (!key) ignored++; continue; }
    seen.add(key);
    entries.push({ term, ...(translation ? { translation } : {}) });
  }
  return { entries, cues, ignored };
}

/** Lowercase, NFD with combining marks removed (á→a, ñ→n; Cyrillic too: й→и, ї→і). */
export function foldAccents(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase();
}

const UK_LATIN: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", ґ: "g", д: "d", е: "e", є: "ie", ж: "zh", з: "z", и: "y", і: "i", ї: "i", й: "i", к: "k",
  л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "j", ц: "ts", ч: "ch", ш: "sh",
  щ: "shch", ь: "", ю: "iu", я: "ia", ы: "y", э: "e", ъ: "", ё: "io", "'": "", "’": "", "ʼ": "",
};

/**
 * Cyrillic → Latin as a Spanish speaker's word sounds when written by a Ukrainian pass («Понте ля чакета» →
 * "ponte lia chaketa"); х → j (Spanish *jota*), г → g. Other characters pass through.
 */
export function transliterate(text: string): string {
  return [...text.toLocaleLowerCase()].map((char) => UK_LATIN[char] ?? char).join("");
}

/**
 * Comparison key of a term or transliterated word: accents folded, letters only, and Spanish spellings of one sound
 * merged (qu/c/k, z/c/s, v/b, ll/y/i, silent h, j/g before e/i). "Ponte la chaqueta" → "pontelachaketa".
 */
export function soundKey(text: string): string {
  return foldAccents(transliterate(text)).replace(/[^\p{L}\p{N}]+/gu, "")
    .replace(/qu/gu, "k").replace(/c([ei])/gu, "s$1").replace(/c(?!h)/gu, "k").replace(/z/gu, "s").replace(/v/gu, "b")
    .replace(/ll/gu, "i").replace(/y/gu, "i").replace(/g([ei])/gu, "j$1").replace(/(^|[^cs])h/gu, "$1").replace(/(.)\1+/gu, "$1");
}

/** Exact key of a term (duplicates, exact matches): accents folded, punctuation dropped, spaces collapsed. */
export function foldKey(text: string): string {
  return foldAccents(text).replace(/[^\p{L}\p{N}\s]+/gu, "").replace(/\s+/gu, " ").trim();
}

/** Levenshtein distance, or `limit + 1` as soon as it must exceed `limit`. */
export function editDistance(a: string, b: string, limit = Number.POSITIVE_INFINITY): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, current[j]!);
    }
    if (best > limit) return limit + 1;
    previous = current;
  }
  return previous[b.length]!;
}

/** 1 for equal keys, 0 for nothing in common: 1 − distance / longer length. */
export function similarity(a: string, b: string): number {
  const longest = Math.max(a.length, b.length);
  if (!longest) return 1;
  return 1 - editDistance(a, b) / longest;
}

/** Plan D6 (b): a transliterated word (or words) within edit distance ≤ 0.25 × the entry's length. */
export function nearEntry(key: string, entryKey: string): boolean {
  if (!key || !entryKey) return false;
  const limit = Math.floor(entryKey.length * 0.25);
  return editDistance(key, entryKey, limit) <= limit;
}

/** Built-in cue phrases of a main language (plan D6 d), used when the glossary has no `## cues`. */
export const DEFAULT_CUES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  uk: ["слово", "фраза", "фразу", "вираз", "кажемо", "кажуть", "скажемо", "по-іспанськи", "по-англійськи", "іспанською",
    "англійською", "перекладається", "означає", "дієслово", "діалог", "послухайте"],
  ru: ["слово", "фраза", "выражение", "говорим", "говорят", "по-испански", "по-английски", "переводится", "означает", "глагол", "диалог", "послушайте"],
});

const PROMPT_LEAD: Readonly<Record<string, string>> = Object.freeze({ uk: "Сьогодні вчимо фрази: ", ru: "Сегодня учим фразы: " });
const PROMPT_CHARS = 600;

/**
 * Pass A prompt (plan D6, 1): a mixed-script sentence in the main language naming glossary terms, which primes
 * code-switching better than a bare list; the owner's `vocabulary` follows the terms while it still fits. At most
 * 600 characters, cut at a term. Undefined without glossary entries (the caller then uses the vocabulary alone).
 */
export function glossaryPrompt(glossary: Pick<Glossary, "entries">, main: string, vocabulary: readonly string[] = []): string | undefined {
  if (!glossary.entries.length) return undefined;
  return joinBounded(PROMPT_LEAD[main] ?? "", [...glossary.entries.map((entry) => entry.term), ...vocabulary.map((term) => term.trim()).filter(Boolean)]);
}

/** Pass B prompt: the terms alone, in the secondary language's spelling, at most 600 characters. */
export function termsPrompt(glossary: Pick<Glossary, "entries">): string | undefined {
  return joinBounded("", glossary.entries.map((entry) => entry.term));
}

function joinBounded(lead: string, terms: readonly string[]): string | undefined {
  let text = lead;
  let count = 0;
  for (const term of terms) {
    const next = `${count ? `${text}, ` : text}${term}`;
    if (next.length + 1 > PROMPT_CHARS) break;
    text = next;
    count++;
  }
  return count ? `${text}.` : undefined;
}
