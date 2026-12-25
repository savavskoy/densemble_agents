import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProcessRunner } from "../../src/media/process.js";
import type { AbilityCall, ModuleChatBridge, ModuleDefinition } from "../../src/modules/contract.js";
import { createModuleHost } from "../../src/modules/host.js";
import { readTimedTranscript, type RecordingsApi, type TranscribeMediaRequest } from "../../src/modules/recordings/api.js";
import { collapseLoops, flagWords, indexGlossary, isCandidate, markMain, mergeChunk } from "../../src/modules/recordings/bilingual.js";
import {
  editDistance, GLOSSARY_LIMITS, glossaryPrompt, nearEntry, parseGlossary, soundKey, termsPrompt, transliterate,
} from "../../src/modules/recordings/glossary.js";
import { RECORDING_DEFAULTS, type RecordingSettings } from "../../src/modules/recordings/settings.js";
import { whisperSegments, type ScoredWord, type TimedSegment, type TimedTranscript } from "../../src/modules/recordings/timed.js";
import { memoryCheck, transcribeRecording } from "../../src/modules/recordings/transcribe.js";
import { applyFixes } from "../../src/modules/reels/fix.js";
import { module as reels } from "../../src/modules/reels/index.js";
import { overlaySvg, subtitleCards } from "../../src/modules/reels/render/layout.js";
import { wordsFromPhrases } from "../../src/modules/reels/render/words.js";
import { prepareReels, reelsSettings } from "../../src/modules/reels/settings.js";
import { entry, fakeCore, fakeLoader, fakeModule } from "../fixtures/modules/index.js";

vi.mock("../../src/platform/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/platform/index.js")>();
  return { ...actual, currentPlatform: () => ({ ...actual.currentPlatform(), os: "darwin" as const }) };
});

let tmp: string;
beforeEach(() => { tmp = resolve(".cache", `reels-languages-${randomUUID()}`); mkdirSync(tmp, { recursive: true }); });
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

const word = (start: number, end: number, text: string, extra: { p?: number; lang?: string } = {}) => ({ start, end, text, ...extra });
const segment = (...words: ReturnType<typeof word>[]): TimedSegment => ({ start: words[0]!.start, end: words.at(-1)!.end, words });
const GLOSSARY = `# Глосарій
<!-- comment -->
- ponerse las pilas — взятися до справи
- ponte la chaqueta — одягни куртку
- ¿Qué te pongo?
- por favor — будь ласка
- MaxiTalk
Prose is skipped.
- ${"x".repeat(81)}
- a — b — c
-
## cues
- слово
`;

describe("glossary (spec 020, D7)", () => {
  it("parses entries, translations and cues; counts bad list lines and keeps the first duplicate", () => {
    const glossary = parseGlossary(`${GLOSSARY}\n## more\n- Ponerse las PILAS\n`);
    expect(glossary.entries).toEqual([
      { term: "ponerse las pilas", translation: "взятися до справи" }, { term: "ponte la chaqueta", translation: "одягни куртку" },
      { term: "¿Qué te pongo?" }, { term: "por favor", translation: "будь ласка" }, { term: "MaxiTalk" },
    ]);
    expect(glossary.cues).toEqual(["слово"]);
    // The 81-character line and the three-part line; a bare "-" is not a list item.
    expect(glossary.ignored).toBe(2);
  });

  it("holds up to 5,000 entries and ignores the rest", () => {
    const text = Array.from({ length: GLOSSARY_LIMITS.entries + 3 }, (_, index) => `- term${index}`).join("\n");
    const glossary = parseGlossary(text);
    expect(glossary.entries).toHaveLength(5_000);
    expect(glossary.ignored).toBe(3);
  });

  it("transliterates Ukrainian spellings of Spanish and matches them fuzzily", () => {
    expect(transliterate("Понте ля чакета")).toBe("ponte lia chaketa");
    expect(soundKey("Понте ля чакета")).toBe(soundKey("ponte la chaqueta").replace("la", "lia"));
    expect(nearEntry(soundKey("Понте ля чакета"), soundKey("ponte la chaqueta"))).toBe(true);
    expect(nearEntry(soundKey("Понерселя спілас"), soundKey("ponerse las pilas"))).toBe(true);
    expect(soundKey("café con leche")).toBe(soundKey("кафе кон лече"));
    expect(nearEntry(soundKey("зібратися"), soundKey("ponerse las pilas"))).toBe(false);
    expect(editDistance("kitten", "sitting")).toBe(3);
    expect(editDistance("kitten", "sitting", 1)).toBe(2);
  });

  it("builds a mixed-script pass A prompt and a terms prompt of at most 600 characters", () => {
    const glossary = parseGlossary(GLOSSARY);
    expect(glossaryPrompt(glossary, "uk")).toBe("Сьогодні вчимо фрази: ponerse las pilas, ponte la chaqueta, ¿Qué te pongo?, por favor, MaxiTalk.");
    expect(glossaryPrompt(glossary, "uk", ["НБУВ"])).toBe("Сьогодні вчимо фрази: ponerse las pilas, ponte la chaqueta, ¿Qué te pongo?, por favor, MaxiTalk, НБУВ.");
    expect(termsPrompt(glossary)).toBe("ponerse las pilas, ponte la chaqueta, ¿Qué te pongo?, por favor, MaxiTalk.");
    const big = parseGlossary(Array.from({ length: 200 }, (_, index) => `- palabra${index}`).join("\n"));
    expect(glossaryPrompt(big, "uk", ["НБУВ"])!.length).toBeLessThanOrEqual(600);
    // Glossary first: the vocabulary only follows while it fits.
    expect(glossaryPrompt(big, "uk", ["НБУВ"])).not.toContain("НБУВ");
    expect(glossaryPrompt({ entries: [] }, "uk")).toBeUndefined();
  });
});

describe("two-language candidates and merge (spec 020, D6)", () => {
  const languages = { main: "uk", secondary: "es" };
  const index = indexGlossary(parseGlossary(GLOSSARY), "uk");

  it("marks candidate chunks by script, transliteration, translation, cue and sparse speech", () => {
    const plain = [segment(word(0, 0.5, "Добрий"), word(0.5, 1, "день,"), word(1, 1.5, "друзі."))];
    expect(isCandidate(plain, index, "uk", 1.5)).toBe(false);
    expect(isCandidate([segment(word(0, 0.5, "Скажіть"), word(0.5, 1, "vamos."))], index, "uk")).toBe(true);
    expect(isCandidate([segment(word(0, 0.5, "Понте"), word(0.5, 1, "ля"), word(1, 1.5, "чакета."))], index, "uk")).toBe(true);
    expect(isCandidate([segment(word(0, 0.5, "Одягни"), word(0.5, 1, "куртку."))], index, "uk")).toBe(true);
    expect(isCandidate([segment(word(0, 0.5, "Нове"), word(0.5, 1, "слово."))], index, "uk")).toBe(true);
    expect(isCandidate([segment(word(0, 0.5, "Так."))], index, "uk", 8)).toBe(true);
    expect(flagWords([word(0, 1, "Понерселя"), word(1, 2, "спілас."), word(2, 3, "Це")], index, "uk")).toEqual([true, true, false]);
  });

  it("spells the main pass's own glossary matches as the entry, with its times and the sentence capital", () => {
    const main = [segment(word(1, 1.4, "Фраза"), word(1.4, 1.8, "сім."), word(2, 2.7, "Понерселя"), word(2.7, 3.4, "спілас."),
      word(3.6, 3.9, "Це"), word(3.9, 4.5, "означає"), word(4.5, 5.2, "зібратися."))];
    const secondary = [segment(word(1, 1.4, "Frase", { p: 0.9 }), word(1.4, 1.8, "siete.", { p: 0.9 }),
      word(2.05, 2.4, "Ponerse", { p: 0.9 }), word(2.4, 2.7, "las", { p: 0.9 }), word(2.7, 3.3, "pilas.", { p: 0.95 }),
      word(3.6, 3.9, "Esto", { p: 0.9 }), word(3.9, 4.5, "significa", { p: 0.9 }), word(4.5, 5.2, "reunirse.", { p: 0.3 }))];
    expect(mergeChunk(main, secondary, index, languages).flatMap((item) => item.words)).toEqual([
      word(1, 1.4, "Фраза", { lang: "uk" }), word(1.4, 1.8, "сім.", { lang: "uk" }),
      word(2, 2.467, "Ponerse", { lang: "es" }), word(2.467, 2.933, "las", { lang: "es" }), word(2.933, 3.4, "pilas.", { lang: "es" }),
      // High-probability secondary words never replace main words that were not flagged.
      word(3.6, 3.9, "Це", { lang: "uk" }), word(3.9, 4.5, "означає", { lang: "uk" }), word(4.5, 5.2, "зібратися.", { lang: "uk" }),
    ]);
  });

  it("inserts a glossary phrase the main pass dropped, with the secondary pass's times, before the word whisper stretched over it", () => {
    // «Це» really starts near 3.4 s; whisper stretched it back over the Spanish it skipped.
    const main = [segment(word(1, 1.4, "Фраза"), word(1.4, 1.8, "сім."), word(1.9, 3.9, "Це"), word(3.9, 4.5, "означає"))];
    const secondary = [segment(word(1, 1.4, "Frase", { p: 0.9 }), word(1.4, 1.8, "siete.", { p: 0.9 }),
      word(2, 2.4, "Ponerse", { p: 0.9 }), word(2.4, 2.7, "las", { p: 0.9 }), word(2.7, 3.3, "pilas.", { p: 0.8 }),
      word(3.4, 3.9, "Esto", { p: 0.9 }), word(3.9, 4.5, "significa", { p: 0.9 }))];
    expect(mergeChunk(main, secondary, index, languages).flatMap((item) => item.words)).toEqual([
      word(1, 1.4, "Фраза", { lang: "uk" }), word(1.4, 1.8, "сім.", { lang: "uk" }),
      word(2, 2.4, "Ponerse", { lang: "es" }), word(2.4, 2.7, "las", { lang: "es" }), word(2.7, 3.3, "pilas.", { lang: "es" }),
      word(3.3, 3.9, "Це", { lang: "uk" }), word(3.9, 4.5, "означає", { lang: "uk" }),
    ]);
  });

  it("keeps Latin main words against a fuzzy look-alike entry and collapses secondary-pass loops", () => {
    const glossary = indexGlossary(parseGlossary("- me pongo nervioso\n- me pones"), "uk");
    const main = [segment(word(0, 0.4, "Mi"), word(0.4, 0.9, "hermano"), word(0.9, 1.1, "se"), word(1.1, 1.4, "pone"), word(1.4, 2, "nervioso."))];
    expect(mergeChunk(main, [], glossary, languages).flatMap((item) => item.words.map((one) => one.text))).toEqual(["Mi", "hermano", "se", "pone", "nervioso."]);
    const loop = ["Oye,", "me", "pones", "un", "café", "Oye,", "me", "pones", "un", "café", "Oye,", "me", "pones", "un", "café", "ya."]
      .map((text, at) => word(at * 0.3, at * 0.3 + 0.3, text));
    expect(collapseLoops(loop).map((item) => item.text)).toEqual(["Oye,", "me", "pones", "un", "café", "ya."]);
  });

  it("accepts confident secondary words over flagged main words or in silence, and clamps overlaps", () => {
    const main = [segment(word(0, 0.5, "Скажіть:"), word(0.6, 1, "салімос?"), word(1, 1.3, "сі."))];
    const secondary = [segment(word(0, 0.5, "Dile:", { p: 0.4 }), word(0.55, 1.1, "¿Salimos?", { p: 0.8 }), word(1, 1.3, "sí.", { p: 0.5 }),
      word(3, 3.4, "Vámonos", { p: 0.9 }), word(3.4, 3.7, "ya.", { p: 0.8 }), word(5, 5.3, "Sí.", { p: 0.9 }))];
    const merged = mergeChunk(main, secondary, indexGlossary(parseGlossary("- ¿Salimos?"), "uk"), languages).flatMap((item) => item.words);
    expect(merged.map((item) => `${item.text}/${item.lang}`)).toEqual(["Скажіть:/uk", "¿Salimos?/es", "сі./uk", "Vámonos/es", "ya./es"]);
    for (let at = 1; at < merged.length; at++) expect(merged[at]!.start).toBeGreaterThanOrEqual(merged[at - 1]!.end);
  });

  it("labels the main pass of other chunks, Latin words as the secondary language", () => {
    expect(markMain([segment(word(0, 1, "Школа"), word(1, 2, "MaxiTalk."))], languages)[0]!.words.map((item) => item.lang)).toEqual(["uk", "es"]);
  });

  it("keeps token probabilities only when asked", () => {
    const json = { transcription: [{ offsets: { from: 0, to: 1_000 }, tokens: [{ text: " Hola", offsets: { from: 0, to: 300 }, t_dtw: 10, p: 0.8 },
      { text: "s", offsets: { from: 300, to: 400 }, t_dtw: 30, p: 0.6 }] }] };
    expect(whisperSegments(json, 0).segments[0]!.words[0]).toEqual({ start: 0.1, end: 0.6, text: "Holas" });
    expect((whisperSegments(json, 0, { probabilities: true }).segments[0]!.words[0] as ScoredWord).p).toBeCloseTo(0.7);
  });
});

/** A silent 16 kHz mono 16-bit PCM WAV of `seconds`. */
function pcmWav(seconds: number): Buffer {
  const body = Buffer.alloc(seconds * 32_000);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "latin1"); header.writeUInt32LE(36 + body.length, 4); header.write("WAVEfmt ", 8, "latin1");
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(16_000, 24);
  header.writeUInt32LE(32_000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write("data", 36, "latin1"); header.writeUInt32LE(body.length, 40);
  return Buffer.concat([header, body]);
}

const tokens = (...items: [string, number, number?][]) => items.map(([text, centiseconds, p]) =>
  ({ text, offsets: { from: centiseconds * 10, to: centiseconds * 10 + 100 }, t_dtw: centiseconds, ...(p === undefined ? {} : { p }) }));
/** whisper `-oj -ojf` of each chunk and pass, by output prefix; times relative to the chunk. */
const PASSES: Record<string, unknown> = {
  "chunk-00000": { transcription: [{ offsets: { from: 0, to: 5_000 }, tokens: tokens([" Фраза", 20, 0.9], [" сім.", 60, 0.9],
    [" Понер", 120, 0.4], ["селя", 150, 0.3], [" спілас.", 190, 0.4], [" Це", 300, 0.9], [" означає", 330, 0.9]) }] },
  "chunk-00001": { transcription: [{ offsets: { from: 0, to: 4_000 }, tokens: tokens([" Добрий", 20, 0.9], [" день,", 60, 0.9],
    [" друзі.", 100, 0.9]) }] },
  "chunk-00000-b": { transcription: [{ offsets: { from: 0, to: 5_000 }, tokens: tokens([" Frase", 20, 0.9], [" siete.", 60, 0.9],
    [" Ponerse", 125, 0.9], [" las", 160, 0.9], [" pilas.", 190, 0.9], [" Esto", 300, 0.9], [" significa", 330, 0.9]) }] },
};

function recordingSetup(): { settings: RecordingSettings; out: string; work: string } {
  const header = Buffer.alloc(48);
  [0x67676d6c, 51866, 1500, 1280, 20, 32, 448, 1280, 20, 4, 128].forEach((value, index) => header.writeInt32LE(value, index * 4));
  writeFileSync(join(tmp, "model.bin"), header);
  writeFileSync(join(tmp, "vad.bin"), Buffer.from([0x6c, 0x6d, 0x67, 0x67]));
  const out = join(tmp, "out");
  const work = join(tmp, "work");
  mkdirSync(out); mkdirSync(work);
  return { out, work, settings: {
    path: tmp, modelPath: join(tmp, "model.bin"), vadModelPath: join(tmp, "vad.bin"), ffmpegPath: "/x/ffmpeg", ffprobePath: "/x/ffprobe",
    whisperPath: "/x/whisper-cli", language: "uk", threads: 4, vocabulary: ["НБУВ"], quietMinutes: 2, pollIntervalMs: 60_000,
    vad: { ...RECORDING_DEFAULTS.vad }, ...RECORDING_DEFAULTS.decoding,
    retry: { modelPath: join(tmp, "model.bin"), vad: { ...RECORDING_DEFAULTS.vad }, ...RECORDING_DEFAULTS.decoding },
    silence: { ...RECORDING_DEFAULTS.silence }, notifications: false,
  } };
}

/** VAD finds speech at 1–6 s and 10–14 s (two chunks); whisper writes the fixture of every `-of`. */
function fakeTools(calls: string[][]): ProcessRunner {
  return async (executable, args, options) => {
    const name = basename(executable);
    if (name === "whisper-vad-speech-segments") {
      return { stdout: "Speech segment 0: start = 100.00, end = 600.00\nSpeech segment 1: start = 1000.00, end = 1400.00\n", stderr: "" };
    }
    if (name === "whisper-cli") {
      calls.push(args);
      args.forEach((arg, at) => {
        if (arg === "-of") writeFileSync(join(options.cwd!, `${args[at + 1]}.json`), JSON.stringify(PASSES[args[at + 1]!]));
      });
    } else if (!args.some((arg) => arg.startsWith("silencedetect="))) writeFileSync(args.at(-1)!, pcmWav(20));
    return { stdout: "", stderr: "" };
  };
}

describe("transcribeRecording in two-language mode (spec 020)", () => {
  it("runs pass B on candidate chunks only and merges by time with lang per word", async () => {
    const { settings, out, work } = recordingSetup();
    const calls: string[][] = [];
    const passes: unknown[] = [];
    const result = await transcribeRecording({ recording: join(tmp, "v.mp4"), dayDirectory: out, key: "transcript", durationSeconds: 20,
      mode: "first", replace: true, languages: { main: "uk", secondary: "es" }, glossary: parseGlossary(GLOSSARY) },
    { settings, runner: fakeTools(calls), workRoot: work, signal: new AbortController().signal, onPasses: (value) => passes.push(value) });
    expect(calls).toHaveLength(2);
    expect(calls[0]![calls[0]!.indexOf("-l") + 1]).toBe("uk");
    expect(calls[0]![calls[0]!.indexOf("--prompt") + 1]).toBe("Сьогодні вчимо фрази: ponerse las pilas, ponte la chaqueta, ¿Qué te pongo?, por favor, MaxiTalk, НБУВ.");
    expect(calls[1]![calls[1]!.indexOf("--prompt") + 1]).toBe("ponerse las pilas, ponte la chaqueta, ¿Qué te pongo?, por favor, MaxiTalk.");
    expect(calls[1]![calls[1]!.indexOf("-l") + 1]).toBe("es");
    expect(calls[1]!.filter((arg) => arg === "-f")).toHaveLength(1);
    expect(calls[1]!).toContain("chunk-00000.wav");
    expect(passes).toEqual([{ chunks: 2, secondary: 1 }]);
    expect(readFileSync(result.transcript, "utf8")).toBe("[00:00:01] Speaker: Фраза сім. Ponerse las pilas. Це означає\n" +
      "[00:00:10] Speaker: Добрий день, друзі.\n");
    const timed = (await readTimedTranscript(result.words!))!;
    expect(timed.languages).toEqual({ main: "uk", secondary: "es" });
    const words = timed.phrases.flatMap((phrase) => phrase.words);
    expect(words.map((item) => item.lang)).toEqual(["uk", "uk", "es", "es", "es", "uk", "uk", "uk", "uk", "uk"]);
    expect(words[2]).toMatchObject({ start: 2, text: "Ponerse" });
    expect(words.every((item) => !("p" in item))).toBe(true);
  });

  it("leaves single-language output byte-for-byte as before: one pass, no lang, no probabilities", async () => {
    const { settings, out, work } = recordingSetup();
    const calls: string[][] = [];
    const result = await transcribeRecording({ recording: join(tmp, "v.mp4"), dayDirectory: out, key: "transcript", durationSeconds: 20,
      mode: "first", replace: true }, { settings, runner: fakeTools(calls), workRoot: work, signal: new AbortController().signal });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(["-m", join(tmp, "model.bin"), "-f", "chunk-00000.wav", "-l", "uk", "-t", "4", "-oj", "-ojf", "-of", "chunk-00000",
      "-nt", "-nfa", "-dtw", "large.v3.turbo", "--prompt", "НБУВ", "-mc", "0", "-f", "chunk-00001.wav", "-of", "chunk-00001"]);
    expect(readFileSync(result.transcript, "utf8")).toBe("[00:00:01] Speaker: Фраза сім. Понерселя спілас. Це означає\n" +
      "[00:00:10] Speaker: Добрий день, друзі.\n");
    expect(readFileSync(result.words!, "utf8")).toBe(`${JSON.stringify({ version: 1, speakers: ["Speaker"], phrases: [
      { start: 1, end: 4.4, speaker: "Speaker", text: "Фраза сім. Понерселя спілас. Це означає", words: [
        { start: 1, end: 1.4, text: "Фраза" }, { start: 1.4, end: 2, text: "сім." }, { start: 2, end: 2.7, text: "Понерселя" },
        { start: 2.7, end: 3.8, text: "спілас." }, { start: 3.8, end: 4.1, text: "Це" }, { start: 4.1, end: 4.4, text: "означає" }] },
      { start: 10, end: 11.1, speaker: "Speaker", text: "Добрий день, друзі.", words: [
        { start: 10, end: 10.4, text: "Добрий" }, { start: 10.4, end: 10.8, text: "день," }, { start: 10.8, end: 11.1, text: "друзі." }] },
    ] })}\n`);
  });

  it("uses a per-job model and refuses a pass that does not fit in memory (D5)", async () => {
    const { settings, out, work } = recordingSetup();
    writeFileSync(join(tmp, "video-model.bin"), readFileSync(join(tmp, "model.bin")));
    const calls: string[][] = [];
    await transcribeRecording({ recording: join(tmp, "v.mp4"), dayDirectory: out, key: "transcript", durationSeconds: 20, mode: "first",
      replace: true, modelPath: join(tmp, "video-model.bin") }, { settings, runner: fakeTools(calls), workRoot: work, signal: new AbortController().signal });
    expect(calls[0]![1]).toBe(join(tmp, "video-model.bin"));
    truncateSync(join(tmp, "video-model.bin"), 2_000_000_000);
    expect(await memoryCheck(join(tmp, "video-model.bin"), 3_000_000_000)).toEqual({ modelBytes: 2_000_000_000, neededBytes: 3_100_000_000,
      availableBytes: 3_000_000_000, fits: false });
    expect((await memoryCheck(join(tmp, "video-model.bin"), 4_000_000_000)).fits).toBe(true);
  });
});

describe("reels settings (spec 020, D5, D7)", () => {
  it("resolves the video model and glossary, defaults the glossary into the folder and keeps it inside a workspace", () => {
    const workspace = join(tmp, "ws");
    const core = fakeCore({ ownerWorkspaces: [workspace], managedRoots: [join(tmp, "data")], resolveFromConfig: (path: string) => resolve(tmp, path) });
    const prepared = prepareReels({ modelPath: "models/big.bin", glossaryPath: join(workspace, "school", "glossary.md") }, core);
    expect(prepared).toMatchObject({ ok: true, settings: { modelPath: join(tmp, "models", "big.bin"), glossaryPath: join(workspace, "school", "glossary.md") } });
    const settings = reelsSettings((prepared as { settings: object }).settings, core);
    expect(settings).toMatchObject({ modelPath: join(tmp, "models", "big.bin"), glossaryPath: join(workspace, "school", "glossary.md") });
    expect(reelsSettings({}, core).glossaryPath).toBe(join(workspace, "raw", "reels", "glossary.md"));
    expect(reelsSettings({}, core).modelPath).toBeUndefined();
    expect(prepareReels({ glossaryPath: join(tmp, "elsewhere.md") }, core)).toEqual({ ok: false, code: "REELS_GLOSSARY_OUTSIDE_WORKSPACE" });
  });
});

const bilingual = (): TimedTranscript => ({ version: 1, speakers: ["Speaker 1"], languages: { main: "uk", secondary: "es" }, phrases: [
  { start: 1, end: 4, speaker: "Speaker 1", text: "Фраза Понерселя спілас.", words: [word(1, 1.5, "Фраза", { lang: "uk" }),
    word(2, 2.7, "Понерселя", { lang: "uk" }), word(2.7, 3.4, "спілас.", { lang: "uk" })] },
  { start: 5, end: 7, speaker: "Speaker 1", text: "Так так понер.", words: [word(5, 5.3, "Так", { lang: "uk" }), word(5.35, 5.6, "так", { lang: "uk" }),
    word(6, 6.5, "понер.", { lang: "uk" })] },
] });

describe("reels_transcript_fix (spec 020, US5)", () => {
  const glossary = parseGlossary("- poner.\n- ponerse las pilas");

  it("fixes words by time, keeps timings, merges a run into one word and sets lang from the glossary", () => {
    const outcome = applyFixes(bilingual(), [{ at: 6.1, from: "понер", to: "poner." }, { at: 2, from: "Понерселя спілас", to: "ponerse_las_pilas." },
      { at: 1, from: "фраза", to: "Frase", lang: "es" }], glossary);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.applied).toBe(3);
    expect(outcome.transcript.phrases[0]!.words).toEqual([word(1, 1.5, "Frase", { lang: "es" }), word(2, 3.4, "ponerse_las_pilas.", { lang: "uk" })]);
    expect(outcome.transcript.phrases[0]!.text).toBe("Frase ponerse_las_pilas.");
    expect(outcome.transcript.phrases[1]!.words[2]).toEqual(word(6, 6.5, "poner.", { lang: "es" }));
  });

  it("rejects the whole list when any fix does not match exactly one word", () => {
    const before = JSON.stringify(bilingual());
    const outcome = applyFixes(bilingual(), [{ at: 6, from: "понер", to: "poner" }, { at: 3, from: "понер", to: "poner" },
      { at: 5.2, from: "так", to: "tal" }, { at: 6, from: "понер", to: "otra" }, { at: 6, from: "понер", to: "dos palabras" },
      { at: 1, from: "фраза", to: "x", lang: "fr" }]);
    expect(outcome).toEqual({ ok: false, reasons: ["fix 2: no word matches near 3s", "fix 3: several words match near 5.2s",
      "fix 4: a word is fixed twice", "fix 5: to must have 1 word(s) or be one word", "fix 6: lang must be uk or es"] });
    expect(JSON.stringify(bilingual())).toBe(before);
    const { languages: _languages, ...single } = bilingual();
    expect(applyFixes(single, [{ at: 1, from: "фраза", to: "x", lang: "es" }])).toEqual({ ok: false,
      reasons: ["fix 1: lang must be omitted in single-language mode"] });
  });
});

describe("secondary-language subtitles (spec 020, D8)", () => {
  const phrases = [{ start: 0, end: 3, speaker: "S", text: "Скажіть ponerse las pilas", words: [word(0, 0.8, "Скажіть", { lang: "uk" }),
    word(0.8, 1.4, "ponerse", { lang: "es" }), word(1.4, 1.8, "las", { lang: "es" }), word(1.8, 2.6, "pilas", { lang: "es" })] }];

  it("draws secondary words italic light blue, and the spoken one yellow and still italic", () => {
    const words = wordsFromPhrases(phrases, "uk");
    expect(words.map((item) => item.lang)).toEqual([undefined, "es", "es", "es"]);
    const cards = subtitleCards(words, 0, 3);
    const svg = overlaySvg({ title: false, card: 0, word: 1 }, cards, "");
    expect(svg).toContain('<text x="540" y="1290">Скажіть <tspan font-style="italic" fill="#FFD400">ponerse</tspan> ' +
      '<tspan font-style="italic" fill="#5AD1FF">las</tspan></text><text x="540" y="1380"><tspan font-style="italic" fill="#5AD1FF">pilas</tspan></text>');
    expect(overlaySvg({ title: false, card: 0, word: 0 }, cards, "")).toContain('<tspan fill="#FFD400">Скажіть</tspan>');
  });

  it("keeps single-language subtitles byte-for-byte as before", () => {
    const words = wordsFromPhrases([{ ...phrases[0]!, words: phrases[0]!.words.map(({ lang: _lang, ...rest }) => rest) }]);
    const svg = overlaySvg({ title: true, card: 0, word: 1 }, subtitleCards(words, 0, 3), "Назва");
    expect(svg).toBe('<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1920"><g font-family="Helvetica Neue, Arial, Noto Sans, sans-serif" ' +
      'font-weight="700" text-anchor="middle" stroke="#000" stroke-linejoin="round" paint-order="stroke" fill="#fff" xml:space="preserve" ' +
      'font-size="72" stroke-width="12"><text x="540" y="300">Назва</text></g><g font-family="Helvetica Neue, Arial, Noto Sans, sans-serif" ' +
      'font-weight="700" text-anchor="middle" stroke="#000" stroke-linejoin="round" paint-order="stroke" fill="#fff" xml:space="preserve" ' +
      'font-size="68" stroke-width="10"><text x="540" y="1290">Скажіть <tspan fill="#FFD400">ponerse</tspan> las</text><text x="540" y="1380">pilas</text></g></svg>');
  });
});

const FFMPEG = "/opt/homebrew/bin/ffmpeg";
const FFPROBE = "/opt/homebrew/bin/ffprobe";
const tools = existsSync(FFMPEG) && existsSync(FFPROBE);

describe("reels abilities in two-language mode (spec 020, FR-012, FR-017, FR-021)", () => {
  it.skipIf(!tools)("prepares with languages and the glossary, shows the mode, refuses a mode change without fresh and fixes words", async () => {
    const workspace = join(tmp, "workspace");
    mkdirSync(join(workspace, "raw", "reels"), { recursive: true });
    mkdirSync(join(tmp, "data"));
    writeFileSync(join(workspace, "raw", "reels", "glossary.md"), "- ponerse las pilas\n- poner\n- bad — line — here\n");
    execFileSync(FFMPEG, ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=6", "-f", "lavfi",
      "-i", "sine=frequency=300:duration=6", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", join(workspace, "lesson.mp4")]);
    const requests: TranscribeMediaRequest[] = [];
    const recordings = fakeModule<unknown, RecordingsApi>("recordings", { start: async () => ({ stop: async () => undefined, provides: {
      async transcribeMedia(request) {
        requests.push(request);
        request.onPasses?.({ chunks: 3, secondary: 1 });
        const { languages: _unused, ...single } = bilingual();
        const timed = request.languages ? bilingual() : single;
        const transcript = join(request.outputDirectory, `${request.key}.txt`);
        const words = join(request.outputDirectory, `${request.key}.words.json`);
        writeFileSync(transcript, "x\n");
        writeFileSync(words, JSON.stringify(timed));
        return { transcript, words, speakers: "separated" };
      } } }) });
    const wakes: string[] = [];
    const chat: ModuleChatBridge = { send: () => true, sendFile: async () => true, wake: async (_caller, _scope, note) => { wakes.push(note); return true; } };
    const modules = createModuleHost({
      entries: [entry("recordings"), entry("reels", { agents: ["mr-beast"], settings: { modelPath: join(tmp, "video.bin") } })],
      loader: fakeLoader([recordings, reels as ModuleDefinition]),
      core: fakeCore({ ownerWorkspaces: [workspace], managedRoots: [join(tmp, "data")],
        audio: { ffmpegPath: FFMPEG, ffprobePath: FFPROBE, whisperPath: "whisper-cli", vocabulary: [] } }),
      runtimeDataPath: join(tmp, "data"), diagnostics: { record: vi.fn() }, readInstructions: async () => "# instructions", chat: () => chat,
    });
    await modules.start();
    const ability = (name: string) => modules.abilities().find((item) => item.spec.name === name)!;
    const call: AbilityCall = { scope: { ownerId: 1, botId: "bot", chatId: 1, topicId: null }, agentId: "mr-beast", userId: 1, owner: true,
      workspace, signal: new AbortController().signal };
    expect(await ability("reels_prepare").invoke({ source: "lesson.mp4", languages: { main: "uk", secondary: "uk" } }, call))
      .toMatchObject({ ok: false, code: "REELS_LANGUAGES_INVALID" });
    const started = await ability("reels_prepare").invoke({ source: "lesson.mp4", languages: { main: "uk", secondary: "es" } }, call) as unknown as { video: string };
    const until = async (predicate: () => boolean) => { const end = Date.now() + 20_000; while (!predicate()) {
      if (Date.now() > end) throw new Error("TEST_CONDITION_TIMEOUT"); await new Promise((done) => setTimeout(done, 20)); } };
    await until(() => wakes.length === 1);
    expect(requests[0]).toMatchObject({ modelPath: join(tmp, "video.bin"), languages: { main: "uk", secondary: "es" },
      glossary: { entries: [{ term: "ponerse las pilas" }, { term: "poner" }], ignored: 1 } });
    expect(wakes[0]).toContain("Languages uk (main) and es (secondary), 1 of 3 chunks checked in es; glossary: 2 entries, 1 line(s) ignored.");
    const status = await ability("reels_status").invoke({}, call) as unknown as { videos: { mode: string }[] };
    expect(status.videos[0]!.mode).toBe("uk+es");
    expect(await ability("reels_prepare").invoke({ source: "lesson.mp4" }, call)).toMatchObject({ ok: false, code: "REELS_MODE_DIFFERS" });
    expect(await ability("reels_prepare").invoke({ source: "lesson.mp4", languages: { main: "uk", secondary: "es" } }, call))
      .toMatchObject({ ok: true, state: "ready" });
    expect(await ability("reels_transcript").invoke({ video: started.video }, call)).toMatchObject({ languages: { main: "uk", secondary: "es" },
      secondaryWords: [] });

    expect(await ability("reels_transcript_fix").invoke({ video: started.video, fixes: [{ at: "00:02", from: "Понерселя спілас", to: "ponerse" },
      { at: 9, from: "понер", to: "poner" }] }, call)).toMatchObject({ ok: false, code: "REELS_FIX_REJECTED", message: expect.stringContaining("fix 2: no word") });
    expect(await ability("reels_transcript_fix").invoke({ video: started.video, fixes: [{ at: "00:06", from: "понер.", to: "poner." }] }, call))
      .toMatchObject({ ok: true, fixed: 1 });
    const directory = join(workspace, "raw", "reels", started.video);
    expect(readFileSync(join(directory, "transcript.txt"), "utf8")).toBe("[00:00:01] Speaker 1: Фраза Понерселя спілас.\n[00:00:05] Speaker 1: Так так poner.\n");
    const fixed = await readTimedTranscript(join(directory, "transcript.words.json"));
    expect(fixed!.phrases[1]!.words[2]).toEqual(word(6, 6.5, "poner.", { lang: "es" }));
    expect(await ability("reels_transcript").invoke({ video: started.video }, call)).toMatchObject({ secondaryWords: ["poner"] });

    const fresh = await ability("reels_prepare").invoke({ source: "lesson.mp4", fresh: true }, call);
    expect(fresh).toMatchObject({ ok: true, state: "started" });
    await until(() => wakes.length === 2);
    expect(requests[1]!.languages).toBeUndefined();
    expect(((await ability("reels_status").invoke({}, call)) as unknown as { videos: { mode: string }[] }).videos[0]!.mode).toBe("single");
    await modules.stop();
  });
});
