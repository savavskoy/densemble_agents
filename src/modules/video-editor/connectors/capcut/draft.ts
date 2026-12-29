import { randomUUID } from "node:crypto";
import { ModuleError } from "../../../core-api.js";
import type { TimelineClip, TimelineRange } from "../contract.js";

const MICROSECONDS = 1_000_000;
const MIN_CLIP = 50_000;

interface TimeRange { start: number; duration: number }
interface Segment { id: string; material_id: string; source_timerange: TimeRange; target_timerange: TimeRange; reverse?: boolean; extra_material_refs?: string[]; [key: string]: unknown }
interface Track { type: string; segments?: Segment[]; [key: string]: unknown }
interface VideoMaterial { id: string; duration: number; path?: string; type?: string; [key: string]: unknown }
/** The parts of `draft_info.json` the module reads; everything else is kept as it is. */
export interface Draft { duration: number; fps?: unknown; tracks: Track[]; materials: { videos?: VideoMaterial[]; [key: string]: unknown }; [key: string]: unknown }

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

interface Extra { id?: string; curve_speed?: unknown }
const extras = (draft: Draft, kind: string) => (draft.materials[kind] as Extra[] | undefined) ?? [];

/** The clips of the only used track. Cutting under music, titles or a second picture would shift them, so those are refused. */
export function clipsOf(draft: Draft): { track: Track; clips: (Omit<TimelineClip, "media"> & { segment: Segment; path?: string })[] } {
  const tracks = used(draft);
  const track = tracks[0];
  if (!track) throw new ModuleError("VIDEO_EDITOR_PROJECT_EMPTY");
  if (tracks.length !== 1 || track.type !== "video") throw new ModuleError("VIDEO_EDITOR_PROJECT_TRACKS");
  const curved = new Set(extras(draft, "speeds").filter((speed) => speed.curve_speed).map((speed) => speed.id));
  const clips = track.segments!.map((segment) => {
    const material = draft.materials.videos?.find((video) => video.id === segment.material_id);
    const source = segment.source_timerange;
    const target = segment.target_timerange;
    if (!material || !(source?.duration > 0) || !(target?.duration > 0)) throw new ModuleError("VIDEO_EDITOR_PROJECT_INVALID");
    if (segment.reverse || segment.extra_material_refs?.some((ref) => curved.has(ref))) throw new ModuleError("VIDEO_EDITOR_CLIP_SPEED");
    return { segment, ...(material.path ? { path: material.path } : {}), still: material.type === "photo", at: target.start / MICROSECONDS,
      length: target.duration / MICROSECONDS, from: source.start / MICROSECONDS, speed: source.duration / target.duration };
  });
  return { track, clips: clips.sort((a, b) => a.at - b.at) };
}

/** What is on the timeline, for `sameTimeline`. */
export type TimelineMark = [track: string, material: string, start: number, duration: number][];
export function markTimeline(draft: Draft): TimelineMark {
  return used(draft).flatMap((track) => track.segments!.map((segment): TimelineMark[number] =>
    [track.type, segment.material_id, segment.source_timerange?.start ?? 0, segment.source_timerange?.duration ?? 0]));
}
/** CapCut may move edges to whole frames when it saves a project; that is not the owner's edit. */
export function sameTimeline(a: TimelineMark, b: TimelineMark): boolean {
  const near = (left: number, right: number) => Math.abs(left - right) <= 60_000;
  return a.length === b.length && a.every(([track, material, start, duration], index) =>
    track === b[index]![0] && material === b[index]![1] && near(start, b[index]![2]) && near(duration, b[index]![3]));
}

/** A copy of the project with only `ranges` of its timeline, back to back; every clip keeps its look, speed and volume. */
export function cutDraft(original: Draft, ranges: readonly TimelineRange[]): Draft {
  const draft = copy(original);
  const { track, clips } = clipsOf(draft);
  const frame = MICROSECONDS / (Number(JSON.stringify(draft.fps)) || 30);
  const transitions = new Set(extras(draft, "transitions").map((transition) => transition.id));
  const segments: Segment[] = [];
  let cursor = 0;
  for (const range of ranges) for (const clip of clips) {
    const from = Math.max(range.from, clip.at);
    const to = Math.min(range.to, clip.at + clip.length);
    const whole = Math.round((to - from) * MICROSECONDS / frame) * frame;
    const duration = Math.round(Math.min(whole, (clip.at + clip.length - from) * MICROSECONDS));
    if (duration < MIN_CLIP) continue;
    const { segment } = clip;
    const start = segment.source_timerange.start + Math.round((from - clip.at) * clip.speed * MICROSECONDS);
    // A transition belongs to the join after the clip.
    const joined = to >= clip.at + clip.length - frame / MICROSECONDS;
    segments.push({ ...copy(segment), id: id(), source_timerange: { start, duration: Math.round(duration * clip.speed) },
      target_timerange: { start: cursor, duration },
      ...(segment.extra_material_refs && !joined ? { extra_material_refs: segment.extra_material_refs.filter((ref) => !transitions.has(ref)) } : {}) });
    cursor += duration;
  }
  if (!segments.length) throw new ModuleError("VIDEO_EDITOR_NOTHING_LEFT");
  track.segments = segments;
  draft.duration = cursor;
  return draft;
}
