export interface ReelCut {
  /** Seconds from the start of the source video. */
  start: number;
  end: number;
  title: string;
  /** Burned-in karaoke subtitles; default true. */
  subtitles?: boolean;
  /** Title during the first seconds; default true. */
  showTitle?: boolean;
  /** Spec 020, D10: the speaker's area (source pixels), widened to 9:16 and filling the frame; absent: see `layoutFilter`. */
  speaker?: Area;
  /** Up to `MAX_INSERTS` stretches (source seconds, inside the reel) where `area` is shown whole instead. */
  inserts?: ReelInsert[];
  /** FR-027: one word at a time (default) or two lines with the spoken word highlighted. */
  subtitleStyle?: SubtitleStyle;
}

/** A rectangle of the source picture in pixels. */
export interface Area { x: number; y: number; w: number; h: number }
export interface ReelInsert { start: number; end: number; area: Area }
export type SubtitleStyle = "word" | "lines";

export const MIN_REEL_SECONDS = 5;
export const MAX_REEL_SECONDS = 180;
export const MAX_REELS = 20;
export const MAX_TITLE_CHARS = 120;
export const MAX_INSERTS = 10;
/** An area narrower or lower than this is a mistake, not a layout. */
const MIN_AREA_PIXELS = 32;

export const CUT_ISSUE_CODES = ["REELS_CUTS_EMPTY", "REELS_CUTS_TOO_MANY", "REELS_SOURCE_DURATION_INVALID",
  "REELS_CUT_INVALID", "REELS_CUT_OUT_OF_RANGE", "REELS_CUT_TOO_SHORT", "REELS_CUT_TOO_LONG", "REELS_CUT_OVERLAP",
  "REELS_CUT_TITLE_INVALID", "REELS_AREA_INVALID", "REELS_INSERTS_TOO_MANY", "REELS_INSERT_INVALID", "REELS_INSERT_OUTSIDE_REEL",
  "REELS_INSERT_OVERLAP"] as const;
export type CutIssueCode = typeof CUT_ISSUE_CODES[number];

/** `index` is the 0-based entry, null for list-level issues; `other` is the entry an overlap is with. */
export interface CutIssue { index: number | null; code: CutIssueCode; other?: number }
export type CutValidation = { ok: true; cuts: ReelCut[] } | { ok: false; issues: CutIssue[] };

const CONTROL = /[\p{Cc}\u2028\u2029]/u;

export function titleValid(title: unknown): title is string {
  if (typeof title !== "string" || CONTROL.test(title) || /[\uD800-\uDFFF]/u.test(title)) return false;
  const trimmed = title.trim();
  return trimmed.length > 0 && [...trimmed].length <= MAX_TITLE_CHARS;
}

/** A finite area at least `MIN_AREA_PIXELS` each way, inside `frame` when it is known. */
export function areaValid(area: unknown, frame?: { width: number; height: number }): area is Area {
  if (typeof area !== "object" || area === null) return false;
  const { x, y, w, h } = area as Partial<Area>;
  if (![x, y, w, h].every((value) => typeof value === "number" && Number.isFinite(value))) return false;
  if (x! < 0 || y! < 0 || w! < MIN_AREA_PIXELS || h! < MIN_AREA_PIXELS) return false;
  return !frame || (x! + w! <= frame.width + 1 && y! + h! <= frame.height + 1);
}

/** The layout codes of one cut: the speaker area, then the inserts (count, shape, inside the given reel, overlap). */
function layoutIssues(cut: ReelCut, frame: { width: number; height: number } | undefined, add: (code: CutIssueCode) => void): void {
  if (cut.subtitleStyle !== undefined && cut.subtitleStyle !== "word" && cut.subtitleStyle !== "lines") add("REELS_CUT_INVALID");
  if (cut.speaker !== undefined && !areaValid(cut.speaker, frame)) add("REELS_AREA_INVALID");
  if (cut.inserts === undefined) return;
  if (!Array.isArray(cut.inserts)) { add("REELS_INSERT_INVALID"); return; }
  if (cut.inserts.length > MAX_INSERTS) add("REELS_INSERTS_TOO_MANY");
  const codes = new Set<CutIssueCode>();
  const timed: ReelInsert[] = [];
  for (const insert of cut.inserts) {
    if (typeof insert !== "object" || insert === null || typeof insert.start !== "number" || typeof insert.end !== "number" ||
        !Number.isFinite(insert.start) || !Number.isFinite(insert.end) || insert.end <= insert.start) { codes.add("REELS_INSERT_INVALID"); continue; }
    if (!areaValid(insert.area, frame)) codes.add("REELS_AREA_INVALID");
    if (insert.start < cut.start || insert.end > cut.end) codes.add("REELS_INSERT_OUTSIDE_REEL");
    timed.push(insert);
  }
  const sorted = [...timed].sort((a, b) => a.start - b.start);
  if (sorted.some((insert, index) => index > 0 && insert.start < sorted[index - 1]!.end)) codes.add("REELS_INSERT_OVERLAP");
  for (const code of codes) add(code);
}

/**
 * Checks the whole list before anything is cut (FR-012): any issue rejects the list. Every entry gets each
 * applicable code once; touching ranges (one ends where the next starts) do not overlap. `frame` (the source size,
 * when known) bounds the layout areas.
 */
export function validateCuts(cuts: readonly ReelCut[], durationSeconds: number, frame?: { width: number; height: number }): CutValidation {
  const issues: CutIssue[] = [];
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) issues.push({ index: null, code: "REELS_SOURCE_DURATION_INVALID" });
  if (cuts.length === 0) issues.push({ index: null, code: "REELS_CUTS_EMPTY" });
  if (cuts.length > MAX_REELS) issues.push({ index: null, code: "REELS_CUTS_TOO_MANY" });
  const ranged: number[] = [];
  cuts.forEach((cut, index) => {
    const add = (code: CutIssueCode) => issues.push({ index, code });
    if (!titleValid(cut.title)) add("REELS_CUT_TITLE_INVALID");
    const options = [cut.subtitles, cut.showTitle].every((value) => value === undefined || typeof value === "boolean");
    if (!options || typeof cut.start !== "number" || typeof cut.end !== "number" || !Number.isFinite(cut.start) ||
        !Number.isFinite(cut.end) || cut.end <= cut.start) { add("REELS_CUT_INVALID"); return; }
    if (cut.start < 0 || (Number.isFinite(durationSeconds) && cut.end > durationSeconds)) add("REELS_CUT_OUT_OF_RANGE");
    const length = cut.end - cut.start;
    if (length < MIN_REEL_SECONDS) add("REELS_CUT_TOO_SHORT");
    if (length > MAX_REEL_SECONDS) add("REELS_CUT_TOO_LONG");
    layoutIssues(cut, frame, add);
    ranged.push(index);
  });
  for (const a of ranged) {
    const other = ranged.find((b) => b !== a && cuts[a]!.start < cuts[b]!.end && cuts[b]!.start < cuts[a]!.end);
    if (other !== undefined) issues.push({ index: a, code: "REELS_CUT_OVERLAP", other });
  }
  issues.sort((x, y) => (x.index ?? -1) - (y.index ?? -1));
  return issues.length ? { ok: false, issues } : { ok: true, cuts: cuts.map((cut) => ({ ...cut, title: cut.title.trim() })) };
}

const TIMECODE = /^(?:(?:(\d+):)?(\d+):)?(\d+(?:[.,]\d{1,3})?)$/;

/**
 * Seconds from `HH:MM:SS(.mmm)`, `MM:SS(.mmm)`, `SS(.mmm)` (a comma is accepted for the fraction) or a
 * non-negative finite number; undefined otherwise. In colon forms seconds must be < 60, and minutes too when hours
 * are given (`75:30` is 75 minutes 30 seconds).
 */
export function parseTimecode(value: string | number): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : undefined;
  if (typeof value !== "string") return undefined;
  const match = TIMECODE.exec(value.trim());
  if (!match) return undefined;
  const [, hours, minutes, seconds] = match;
  const secondsValue = Number(seconds!.replace(",", "."));
  if (minutes !== undefined && secondsValue >= 60) return undefined;
  if (hours !== undefined && Number(minutes) >= 60) return undefined;
  return Number(hours ?? 0) * 3600 + Number(minutes ?? 0) * 60 + secondsValue;
}
