import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { whisperSegments } from "../../src/modules/recordings/timed.js";
import {
  FRAME, overlaySvg, overlayTimeline, SPEAKER_BASELINE, styledCards, wordCards, wordFontSize,
} from "../../src/modules/reels/render/layout.js";
import { fittedBottom, layoutFilter, speakerCrop, validateCuts } from "../../src/modules/reels/render/index.js";
import { CROP_FILTER, writeOverlays } from "../../src/modules/reels/render/render.js";

const frame = { width: 1920, height: 1080 };
const words = [
  { start: 10, end: 10.4, text: "Маємо", phrase: 0 }, { start: 10.4, end: 10.7, text: "фразу", phrase: 0 },
  { start: 11.5, end: 12, text: "ponerse", lang: "es", phrase: 1 }, { start: 12.1, end: 12.6, text: "pilas.", lang: "es", phrase: 1 },
];

describe("reel layout validation (spec 020, FR-023)", () => {
  it("checks the speaker area and the inserts with their own codes", () => {
    const cut = { start: 100, end: 160, title: "Макет" };
    expect(validateCuts([{ ...cut, speaker: { x: 45, y: 35, w: 570, h: 1012 },
      inserts: [{ start: 110, end: 115, area: { x: 750, y: 240, w: 1125, h: 585 } }, { start: 115, end: 120, area: { x: 0, y: 0, w: 960, h: 540 } }],
      subtitleStyle: "lines" }], 600, frame).ok).toBe(true);
    const result = validateCuts([
      { ...cut, speaker: { x: 1800, y: 0, w: 300, h: 1080 } },
      { ...cut, start: 200, end: 260, inserts: [{ start: 190, end: 205, area: { x: 0, y: 0, w: 100, h: 100 } },
        { start: 204, end: 210, area: { x: 0, y: 0, w: 10, h: 100 } }, { start: 230, end: 229, area: { x: 0, y: 0, w: 100, h: 100 } }] },
      { ...cut, start: 300, end: 360, inserts: Array.from({ length: 11 }, (_, index) => ({ start: 300 + index * 5, end: 304 + index * 5,
        area: { x: 0, y: 0, w: 100, h: 100 } })) },
      { ...cut, start: 400, end: 460, subtitleStyle: "karaoke" as "word" },
    ], 600, frame);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.map((issue) => [issue.index, issue.code])).toEqual([
      [0, "REELS_AREA_INVALID"],
      [1, "REELS_INSERT_OUTSIDE_REEL"], [1, "REELS_AREA_INVALID"], [1, "REELS_INSERT_INVALID"], [1, "REELS_INSERT_OVERLAP"],
      [2, "REELS_INSERTS_TOO_MANY"], [3, "REELS_CUT_INVALID"],
    ].sort((a, b) => (a[0] as number) - (b[0] as number)));
    // Without the source size only the shape is checked; the render clamps to the real frame.
    expect(validateCuts([{ ...cut, speaker: { x: 1800, y: 0, w: 300, h: 1080 } }], 600).ok).toBe(true);
  });
});

describe("reel layout filter (spec 020, D10)", () => {
  it("widens the speaker area to 9:16 around its centre and keeps it inside the frame", () => {
    expect(speakerCrop({ x: 45, y: 35, w: 570, h: 1012 }, frame)).toEqual({ x: 45, y: 35, w: 570, h: 1012 });
    expect(speakerCrop({ x: 100, y: 100, w: 400, h: 400 }, frame)).toEqual({ x: 100, y: 0, w: 400, h: 710 });
    expect(speakerCrop({ x: 1800, y: 300, w: 200, h: 200 }, frame)).toEqual({ x: 1720, y: 223, w: 200, h: 354 });
  });

  it("fills the frame with the speaker, fits a horizontal source whole and overlays inserts for their seconds", () => {
    const speaker = layoutFilter({ start: 100, end: 160, speaker: { x: 45, y: 35, w: 570, h: 1012 } }, frame);
    expect(speaker.filter).toBe("[0:v]crop=570:1012:45:35,scale=1080:1920:flags=lanczos,setsar=1,fps=30[v]");
    expect(speaker.places).toEqual([{ start: 0, end: 60, y: SPEAKER_BASELINE }]);

    const whole = layoutFilter({ start: 100, end: 160 }, frame);
    expect(whole.filter).toContain("force_original_aspect_ratio=decrease");
    expect(whole.filter).toContain("color=0x1b1b1d");
    expect(whole.filter).not.toContain("crop=");
    expect(whole.places).toEqual([{ start: 0, end: 60, y: fittedBottom(1920, 1080), below: true }]);
    expect(fittedBottom(1920, 1080)).toBe(1264);

    expect(layoutFilter({ start: 0, end: 10 }, { width: 1080, height: 1920 })).toEqual({ filter: `[0:v]${CROP_FILTER}[v]`, places: [] });
    expect(layoutFilter({ start: 0, end: 10 })).toEqual({ filter: `[0:v]${CROP_FILTER}[v]`, places: [] });

    const inserted = layoutFilter({ start: 374, end: 435, speaker: { x: 45, y: 35, w: 570, h: 1012 },
      inserts: [{ start: 399, end: 405, area: { x: 750, y: 240, w: 1125, h: 585 } }] }, frame);
    expect(inserted.filter.split(";")).toEqual([
      "[0:v]split=2[s0][s1]",
      "[s1]crop=570:1012:45:35,scale=1080:1920:flags=lanczos,setsar=1,fps=30[b0]",
      expect.stringMatching(/^\[s0\]crop=1124:584:750:240,scale=1080:1920:force_original_aspect_ratio=decrease.*\[i0\]$/),
      "[b0][i0]overlay=0:0:enable='between(t,25.000,31.000)'[v]",
    ]);
    // The insert's placement comes first, so it wins over the speaker's for its seconds.
    expect(inserted.places).toEqual([{ start: 25, end: 31, y: fittedBottom(1124, 584), below: true }, { start: 0, end: 61, y: SPEAKER_BASELINE }]);
  });
});

describe("one word at a time (FR-027)", () => {
  it("shows each word until the next one starts, or 0.3 s past its end before a pause", () => {
    const cards = wordCards(words, 9.5, 13);
    expect(cards.map((card) => [card.words[0]!.text, +card.start.toFixed(2), +card.end.toFixed(2)])).toEqual([
      ["Маємо", 0.5, 0.9], ["фразу", 0.9, 1.5], ["ponerse", 2, 2.6], ["pilas.", 2.6, 3.4],
    ]);
    expect(cards.every((card) => card.single && card.lines.length === 1)).toBe(true);
    expect(styledCards(words, 9.5, 13)).toEqual(cards);
    expect(styledCards(words, 9.5, 13, "lines").some((card) => card.words.length > 1)).toBe(true);
  });

  it("draws one big centred word, the secondary language italic blue, long words smaller, placed by layout", () => {
    const cards = wordCards(words, 9.5, 13);
    const places = [{ start: 0, end: 13, y: SPEAKER_BASELINE }];
    const timeline = overlayTimeline(cards, 3.5, false, [], places);
    const spanish = timeline.find((state) => state.card === 2)!;
    const svg = overlaySvg(spanish, cards, "", [], places);
    expect(svg).toContain(`font-size="110"`);
    expect(svg).toContain(`<text x="${FRAME.width / 2}" y="${SPEAKER_BASELINE}"><tspan font-style="italic" fill="#5AD1FF">ponerse</tspan></text>`);
    expect(svg).not.toContain("#FFD400");
    expect(overlaySvg({ title: false, card: 0, word: 0 }, cards, "")).toContain('y="1380">Маємо</text>');
    const below = overlaySvg({ title: false, card: 0, word: 0, place: 0 }, cards, "", [], [{ start: 0, end: 3, y: 1264, below: true }]);
    expect(below).toContain(`y="${1264 + 40 + 83}"`);
    expect(wordFontSize("слово")).toBe(110);
    expect(wordFontSize("найнеймовірніших")).toBeLessThan(110);
    expect(wordFontSize("найнеймовірніших") * 16 * 0.6).toBeLessThanOrEqual(1000);
  });
});

describe("subtitle sync (FR-025)", () => {
  let tmp: string | undefined;
  afterEach(() => { if (tmp) rmSync(tmp, { recursive: true, force: true }); tmp = undefined; });

  it("never shows a word a frame late: overlay boundaries are whole milliseconds at or before the frame time", async () => {
    tmp = resolve(".cache", `reels-layout-${randomUUID()}`);
    mkdirSync(tmp, { recursive: true });
    // 0.567 + 0.100 rounded alone = 0.667 > 20/30 s: the word used to appear one frame (33 ms) late.
    const cards = wordCards([{ start: 0.2, end: 0.267, text: "а" }, { start: 2 / 3, end: 1, text: "Маємо" }], 0, 3);
    const list = await writeOverlays(tmp, new AbortController().signal, { cards }, 3);
    const durations = readFileSync(list!, "utf8").split("\n").filter((line) => line.startsWith("duration ")).map((line) => Number(line.slice(9)));
    const starts = durations.map((_, index) => durations.slice(0, index).reduce((sum, value) => sum + value, 0));
    const word = overlayTimeline(cards, 3, false).findIndex((state) => state.card === 1);
    expect(starts[word]).toBeLessThanOrEqual(2 / 3);
    expect(2 / 3 - starts[word]!).toBeLessThan(0.002);
  });

  it("starts a phrase-initial word at its DTW time, within 0.2 s of the sound (whisper fixture)", () => {
    // Real whisper.cpp -dtw large.v3.turbo output for 370–382 s of the lesson video; the sound of «маємо» starts
    // at 374.57 s and «якою» at 376.26 s (silencedetect). The token offsets put «маємо» at 373.82 s.
    const json: unknown = JSON.parse(readFileSync(join(import.meta.dirname, "../fixtures/whisper/phrase-start-dtw.json"), "utf8"));
    const found = whisperSegments(json, 370).segments.flatMap((segment) => segment.words);
    const at = (text: string) => found.find((word) => word.text.replace(/[,.]/gu, "") === text)!.start;
    expect(Math.abs(at("маємо") - 374.57)).toBeLessThanOrEqual(0.2);
    expect(Math.abs(at("якою") - 376.26)).toBeLessThanOrEqual(0.2);
  });
});
