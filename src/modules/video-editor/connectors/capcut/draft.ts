import { randomUUID } from "node:crypto";
import { ModuleError } from "../../../core-api.js";
import type { TimelineRange } from "../contract.js";

const MICROSECONDS = 1_000_000;
const MIN_CLIP = 50_000;

interface TimeRange { start: number; duration: number }
interface Segment { id: string; material_id: string; source_timerange: TimeRange; target_timerange: TimeRange; [key: string]: unknown }
interface Track { type: string; segments?: Segment[]; [key: string]: unknown }
interface VideoMaterial { id: string; duration: number; path?: string; type?: string; [key: string]: unknown }
/** The parts of `draft_info.json` the module reads; everything else is kept as it is. */
export interface Draft { duration: number; tracks: Track[]; materials: { videos?: VideoMaterial[]; [key: string]: unknown }; [key: string]: unknown }

const id = () => randomUUID().toUpperCase();

// ES2026 "JSON.parse source text access" (in Node 24), not in TypeScript's library yet.
const exactJson = JSON as unknown as {
  parse(text: string, reviver: (key: string, value: unknown, context: { source?: string }) => unknown): unknown;
  rawJSON(source: string): unknown;
};

/**
 * JSON of CapCut without losses: its 19-digit ids do not fit a JavaScript number and `1.0` would come back as `1`, so
 * such numbers stay as their source text and are written back as they were.
 */
export function parseExact(text: string): unknown {
  return exactJson.parse(text, (_key, value, context) =>
    typeof value === "number" && context.source !== undefined && String(value) !== context.source ? exactJson.rawJSON(context.source) : value);
}
/** `structuredClone` would lose the source texts. */
const copy = <T>(value: T): T => parseExact(JSON.stringify(value)) as T;

export function parseDraft(text: string): Draft {
  try {
    const draft = parseExact(text) as Draft;
    if (Array.isArray(draft?.tracks) && typeof draft.materials === "object" && draft.materials) return draft;
  } catch { /* Not JSON, or an encrypted draft of another CapCut version. */ }
  throw new ModuleError("VIDEO_EDITOR_PROJECT_INVALID");
}

/** Tracks with something on them. */
const used = (draft: Draft) => draft.tracks.filter((track) => track.segments?.length);

/** The one untouched clip of a project the module may cut; undefined when there is more or less than that. */
export function wholeSource(draft: Draft): { track: Track; segment: Segment; material: VideoMaterial } | undefined {
  const tracks = used(draft);
  const track = tracks[0];
  const segment = track?.segments?.[0];
  if (tracks.length !== 1 || track?.type !== "video" || track.segments!.length !== 1 || !segment) return undefined;
  const material = draft.materials.videos?.find((video) => video.id === segment.material_id);
  if (!material || !(material.duration > 0) || material.type === "photo") return undefined;
  // One frame of tolerance: CapCut rounds a clip to whole frames.
  const whole = segment.source_timerange?.start === 0 && Math.abs(segment.source_timerange.duration - material.duration) <= MICROSECONDS / 10;
  return whole ? { track, segment, material } : undefined;
}

/** What is on the timeline, without what CapCut rewrites by itself when it opens or saves a project. */
export function timelineSignature(draft: Draft): string {
  return JSON.stringify(used(draft).map((track) => [track.type, track.segments!.map((segment) =>
    [segment.source_timerange?.start ?? null, segment.source_timerange?.duration ?? null, segment.target_timerange?.start ?? null, segment.target_timerange?.duration ?? null])]));
}

/** A copy of the untouched project with only `ranges` of its clip, back to back; the clip's own look and volume stay. */
export function cutDraft(original: Draft, ranges: readonly TimelineRange[]): Draft {
  const draft = copy(original);
  const source = wholeSource(draft);
  if (!source) throw new ModuleError("VIDEO_EDITOR_PROJECT_NOT_CLEAN");
  let cursor = 0;
  const segments: Segment[] = [];
  for (const range of ranges) {
    const start = Math.max(0, Math.round(range.from * MICROSECONDS));
    const duration = Math.min(source.material.duration, Math.round(range.to * MICROSECONDS)) - start;
    if (duration < MIN_CLIP) continue;
    segments.push({ ...copy(source.segment), id: id(), source_timerange: { start, duration }, target_timerange: { start: cursor, duration } });
    cursor += duration;
  }
  if (!segments.length) throw new ModuleError("VIDEO_EDITOR_NOTHING_LEFT");
  source.track.segments = segments;
  draft.duration = cursor;
  return draft;
}
