import { constants } from "node:fs";
import { chmod, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import type { DiagnosticSink, EndedRun, Scope } from "../core-api.js";

/** `state.json` (data-model.md): per-workspace sync state, written atomically (0600) on every transition. */

export const STATE_VERSION = 1;
export const RECENT_RUNS = 50;
const MAX_STATE_BYTES = 8 * 1024 * 1024;

export type SyncState = "starting" | "in-step" | "syncing" | "paused" | "failing";
const STATES: readonly SyncState[] = ["starting", "in-step", "syncing", "paused", "failing"];

/** An ended run (core event) without its roots. */
export interface RunRecord { runId: string; scope: Scope; agentId: string; agentName: string; requester: string; proactive: boolean; endedAt: number }

export interface ConflictRecord {
  /** Workspace-relative path of the file that kept the repository's version. */
  file: string;
  /** Workspace-relative conflict copy with the agent's version. */
  copy: string;
  runId?: string;
  scope?: Scope;
  agentId?: string;
  since: number;
  attempts: number;
  woken?: number;
  state: "waiting-agent" | "fallback";
}

/**
 * `hash` (sha256) is missing for a deleted or unreadable path. `sticky`: held regardless of its own name or content
 * (a conflict copy of a held-back file) for as long as the file exists.
 */
export interface HeldBack { path: string; hash?: string; sticky?: true }

/**
 * Written (and saved) just before Densemble starts a rebase, removed once it finished or was aborted. A rebase found
 * in progress is Densemble's own only when its `onto` and `orig-head` match; anything else is never touched.
 */
export interface RebaseMarker { onto: string; origHead: string; at: number }

export interface WorkspaceRecord {
  state: SyncState;
  code: string;
  since: number;
  lastSuccessAt?: number;
  lastAttemptAt?: number;
  lastRemoteHead?: string;
  conflicts?: ConflictRecord[];
  heldBack?: HeldBack[];
  /** Ended runs not yet committed (research R6). */
  pendingRuns?: RunRecord[];
  /** The last committed runs (≤ `RECENT_RUNS`), so a conflict found later still knows the run's chat. */
  recentRuns?: RunRecord[];
  backups?: string[];
  waitingSince?: number;
  /** A rebase Densemble started and has not finished (crash recovery). */
  rebase?: RebaseMarker;
  /** Files whose outgoing content looks secret (`GIT_SYNC_SECRET_IN_HISTORY`), for the notice. */
  blocked?: string[];
}

/** A key set to `undefined` is removed. */
export type RecordPatch = { [K in keyof WorkspaceRecord]?: WorkspaceRecord[K] | undefined };

export interface StateFile { version: typeof STATE_VERSION; updatedAt: number; workspaces: Record<string, WorkspaceRecord> }

/** Network-class failures: one failure for notices and `since`, however they alternate (SC-005). */
const NETWORK_FAMILY = new Set(["GIT_SYNC_UNREACHABLE", "GIT_SYNC_TIMEOUT", "GIT_SYNC_PUSH_RACE"]);
export const failureFamily = (code: string) => NETWORK_FAMILY.has(code) ? "network" : code;
export const sameFailure = (a: string, b: string) => failureFamily(a) === failureFamily(b);

export function toRunRecord(run: EndedRun): RunRecord {
  return { runId: run.runId, scope: run.scope, agentId: run.agentId, agentName: run.agentName, requester: run.requester,
    proactive: run.proactive, endedAt: run.endedAt };
}

export function emptyState(now = Date.now()): StateFile {
  return { version: STATE_VERSION, updatedAt: now, workspaces: {} };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function validRecord(value: unknown): value is WorkspaceRecord {
  if (!isObject(value)) return false;
  if (!STATES.includes(value.state as SyncState) || typeof value.code !== "string" || typeof value.since !== "number") return false;
  if (value.rebase !== undefined && !(isObject(value.rebase) && typeof value.rebase.onto === "string" &&
    typeof value.rebase.origHead === "string")) return false;
  return ["conflicts", "heldBack", "pendingRuns", "recentRuns", "backups", "blocked"].every((key) => value[key] === undefined || Array.isArray(value[key]));
}

/** Tolerant: a missing, oversized or corrupt file is empty state; an invalid workspace entry is dropped. */
export async function readState(path: string): Promise<StateFile> {
  try {
    const buffer = await readFile(path);
    if (buffer.length > MAX_STATE_BYTES) return emptyState();
    const value: unknown = JSON.parse(buffer.toString("utf8"));
    if (!isObject(value) || value.version !== STATE_VERSION || !isObject(value.workspaces)) return emptyState();
    const workspaces: Record<string, WorkspaceRecord> = {};
    for (const [id, record] of Object.entries(value.workspaces)) if (validRecord(record)) workspaces[id] = record;
    return { version: STATE_VERSION, updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0, workspaces };
  } catch {
    return emptyState();
  }
}

/** Atomic replace, 0600. */
export function writeState(path: string, state: StateFile): Promise<void> {
  return writeJsonFile(path, state);
}

/** Any JSON value, atomically replaced (0600); the folder is created 0700. */
export async function writeJsonFile(path: string, state: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.partial`;
  try {
    const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, "utf8");
      await handle.sync();
    } finally { await handle.close(); }
    await chmod(temp, 0o600);
    await rename(temp, path);
  } finally { await unlink(temp).catch(() => undefined); }
}

/** In-memory state with serialized writes; a failed write is `GIT_SYNC_STATE_WRITE_FAILED` (no path in it). */
export class StateStore {
  readonly path: string;
  private state: StateFile;
  private readonly diagnostics: DiagnosticSink | undefined;
  private readonly now: () => number;
  private chain: Promise<boolean> = Promise.resolve(true);

  constructor(path: string, state: StateFile, options: { diagnostics?: DiagnosticSink; now?: () => number } = {}) {
    this.path = path;
    this.state = state;
    this.diagnostics = options.diagnostics;
    this.now = options.now ?? Date.now;
  }

  static async open(path: string, options: { diagnostics?: DiagnosticSink; now?: () => number } = {}): Promise<StateStore> {
    return new StateStore(path, await readState(path), options);
  }

  get(id: string): WorkspaceRecord | undefined {
    const record = this.state.workspaces[id];
    return record ? structuredClone(record) : undefined;
  }

  ids(): string[] { return Object.keys(this.state.workspaces); }

  /**
   * Merges `patch` (or the function's result) into the record (a key set to `undefined` is removed), then saves.
   * A new record needs `state`, `code` and `since`.
   */
  update(id: string, patch: RecordPatch | ((current: WorkspaceRecord | undefined) => RecordPatch)): Promise<boolean> {
    const current = this.state.workspaces[id];
    const changes = typeof patch === "function" ? patch(current ? structuredClone(current) : undefined) : patch;
    const merged: Record<string, unknown> = { ...current, ...changes };
    for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
    if (!validRecord(merged)) throw new Error("GIT_SYNC_STATE_INVALID");
    this.state.workspaces[id] = merged;
    return this.save();
  }

  /** Replaces the whole record and saves. */
  set(id: string, record: WorkspaceRecord): Promise<boolean> {
    this.state.workspaces[id] = structuredClone(record);
    return this.save();
  }

  remove(id: string): Promise<boolean> {
    delete this.state.workspaces[id];
    return this.save();
  }

  /** Writes the current snapshot after any write already queued; false when it failed. */
  save(): Promise<boolean> {
    this.chain = this.chain.then(async () => {
      this.state.updatedAt = this.now();
      try {
        await writeState(this.path, structuredClone(this.state));
        return true;
      } catch {
        this.diagnostics?.record("GIT_SYNC_STATE_WRITE_FAILED");
        return false;
      }
    });
    return this.chain;
  }
}
