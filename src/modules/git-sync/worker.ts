import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { CoreOffer, DiagnosticSink, EndedRun } from "../core-api.js";
import { runCycle, type CycleInput, type CycleResult } from "./cycle.js";
import { HOLDBACK_STASH, prepareFolder, settleLeftovers } from "./folder.js";
import { GitError, type Git } from "./git.js";
import { mergeStep } from "./merge.js";
import { checkKey, type ResolvedWorkspace } from "./settings.js";
import { sameFailure, toRunRecord, type RebaseMarker, type StateStore, type WorkspaceRecord } from "./state.js";

/**
 * One serialized sync queue per workspace (contracts/sync-cycle.md "Triggers"): start, every interval, 10 s after the
 * last run holding the root ended, `git-sync_resume`. A trigger during a cycle runs it again once afterwards.
 */

export const RUN_DEBOUNCE_MS = 10_000;
/** Folder states that wait for a restart (data-model.md): no cycles until then. */
const HALTING = new Set(["GIT_SYNC_FOLDER_MISSING", "GIT_SYNC_FOLDER_NOT_REPOSITORY", "GIT_SYNC_CONFIG_MISMATCH", "GIT_SYNC_REPOSITORY_CONFIG_UNSAFE"]);

export interface Timers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
export const realTimers: Timers = {
  setTimeout: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    handle.unref();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export interface WorkerOptions {
  ws: ResolvedWorkspace;
  git: Git;
  store: StateStore;
  gate: CoreOffer["gate"];
  wake: CoreOffer["wakeRunChat"];
  diagnostics: DiagnosticSink;
  /** Aborted on stop: gate waits and network calls end; a cycle stops at its next step, cleaning up first. */
  signal: AbortSignal;
  now?: () => number;
  timers?: Timers;
  /** After every cycle and its merge step (notices). */
  afterCycle?: () => Promise<void> | void;
  cycle?: (input: CycleInput) => Promise<CycleResult>;
  prepare?: typeof prepareFolder;
  checkKey?: CycleInput["checkKey"];
  checkKnownHosts?: CycleInput["checkKnownHosts"];
}

export interface Worker {
  readonly id: string;
  /** Queues the first cycle (folder check, clone/adopt, recovery). */
  start(): void;
  /** Resolves with the stored record after a cycle that started after this call; undefined when stopped or halted. */
  trigger(options?: { adoptRewrite?: boolean }): Promise<WorkspaceRecord | undefined>;
  runEnded(run: EndedRun): void;
  /** A cycle is queued or running. */
  busy(): boolean;
  stop(): Promise<void>;
}

export function createWorker(options: WorkerOptions): Worker {
  const { ws, git, store, gate, diagnostics, signal } = options;
  const now = options.now ?? Date.now;
  const timers = options.timers ?? realTimers;
  const cycle = options.cycle ?? runCycle;
  const meta = { workspace: ws.id };
  let ready = false;
  let halted = false;
  let stopped = false;
  let running: Promise<void> | undefined;
  let again = false;
  let adopt = false;
  let waiters: ((record: WorkspaceRecord | undefined) => void)[] = [];
  let interval: unknown;
  let debounce: unknown;
  let ended: { scope: EndedRun["scope"]; startedAt: number; endedAt: number }[] = [];
  let first = true;

  const arm = () => {
    if (interval !== undefined) timers.clearTimeout(interval);
    interval = stopped || halted ? undefined : timers.setTimeout(() => { interval = undefined; void trigger(); }, ws.intervalMs);
  };

  /** First cycle: the folder is checked (and cloned or adopted, then recovered) under the exclusive hold. */
  async function prepare(current: WorkspaceRecord | undefined): Promise<boolean> {
    const fail = async (state: "failing" | "paused", code: string) => {
      await store.update(ws.id, { state, code, since: current?.state === state && current.code === code ? current.since : now() });
      if (HALTING.has(code)) halted = true;
      diagnostics.record(code, meta);
      return false;
    };
    const entries = await readdir(ws.root).catch(() => null);
    if (entries?.length === 0) {
      const key = await (options.checkKey ?? checkKey)(ws.keyPath);
      if (!key.ok) return fail("failing", key.code);
    }
    const folder = await (options.prepare ?? prepareFolder)(git, ws);
    if (folder.state !== "ready") return fail(folder.state, folder.code);
    // Leftovers (stale lock, own rebase, hold-back stash) are the first cycle's, under this same hold.
    ready = true;
    return true;
  }

  /**
   * C3: the exclusive hold is never released while Densemble's own rebase is in progress or its hold-back stash is
   * unpopped. Settled here (bounded); when that fails the hold is kept (runs on this root wait) until a restart.
   */
  async function settledForRelease(marker: RebaseMarker | undefined): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const rebasing = await git.rebaseInProgress();
        if (!rebasing && await git.stashCount(HOLDBACK_STASH) === 0) return true;
        // A rebase nobody recorded is not Densemble's: the cycle already paused on it, nothing to release for.
        if (rebasing && !marker) return true;
        const left = await settleLeftovers(git, marker);
        if (left.markerDone) await store.update(ws.id, { rebase: undefined });
        if (left.code === "GIT_SYNC_STASH_CONFLICT" || left.code === "GIT_SYNC_REPOSITORY_STATE_UNEXPECTED") {
          const current = store.get(ws.id);
          await store.update(ws.id, { state: left.code === "GIT_SYNC_STASH_CONFLICT" ? "failing" : "paused", code: left.code,
            since: current?.code === left.code ? current.since : now() });
          return true;
        }
        if (!left.code) return true;
      } catch { /* Retried. */ }
    }
    return false;
  }

  async function once(adoptRewrite: boolean): Promise<WorkspaceRecord | undefined> {
    const waiting = gate.activeRuns(ws.root) > 0;
    if (waiting) await store.update(ws.id, { waitingSince: now() });
    let release: () => void;
    try { release = await gate.exclusive(ws.root, signal); }
    catch {
      if (waiting) await store.update(ws.id, { waitingSince: undefined });
      return undefined;
    }
    let result: CycleResult | undefined;
    let keepHold = false;
    const before = store.get(ws.id);
    if (before) delete before.waitingSince;
    /** Stopped mid-cycle: back to the pre-cycle state, keeping runs that ended meanwhile. */
    const restore = async (): Promise<undefined> => {
      if (before) await store.update(ws.id, { state: before.state, code: before.code, since: before.since });
      return undefined;
    };
    try {
      await store.update(ws.id, { state: "syncing", waitingSince: undefined });
      if (!ready && !await prepare(before)) return store.get(ws.id);
      const record = before;
      const firstCycle = first;
      first = false;
      result = await cycle({ git, ws, record, diagnostics, now, adoptRewrite, signal, firstCycle,
        persist: (patch) => store.update(ws.id, patch),
        ...(options.checkKey ? { checkKey: options.checkKey } : {}),
        ...(options.checkKnownHosts ? { checkKnownHosts: options.checkKnownHosts } : {}) });
      const committed = new Set((before?.pendingRuns ?? []).map((run) => run.runId));
      const added = (store.get(ws.id)?.pendingRuns ?? []).filter((run) => !committed.has(run.runId));
      const next: WorkspaceRecord = { ...result.record, ...(added.length > 0 ? { pendingRuns: [...result.record.pendingRuns ?? [], ...added] } : {}) };
      // C5: stopped mid-cycle, the cycle's work (commits, conflict copies, held files, remote head) is kept; only
      // its state goes back to the pre-cycle one.
      if (signal.aborted) {
        if (before) Object.assign(next, { state: before.state, code: before.code, since: before.since });
        else Object.assign(next, { state: "starting", code: "GIT_SYNC_STARTING", since: now() });
      }
      await store.set(ws.id, next);
      if (signal.aborted) return undefined;
    } catch (error) {
      if (signal.aborted) return await restore();
      const code = error instanceof GitError ? error.code : "GIT_SYNC_GIT_FAILED";
      await store.update(ws.id, { state: "failing", code, since: before?.state === "failing" && sameFailure(before.code, code) ? before.since : now() });
      diagnostics.record(code, meta);
      return store.get(ws.id);
    } finally {
      if (ready && !await settledForRelease(result?.record.rebase ?? store.get(ws.id)?.rebase)) {
        keepHold = true;
        halted = true;
        const current = store.get(ws.id);
        await store.update(ws.id, { state: "failing", code: "GIT_SYNC_REBASE_STUCK",
          since: current?.code === "GIT_SYNC_REBASE_STUCK" ? current.since : now() });
        diagnostics.record("GIT_SYNC_REBASE_STUCK", meta);
      }
      if (!keepHold) release();
    }
    if (!result) return store.get(ws.id);

    // Step 11, after the release.
    const stored = store.get(ws.id);
    if (stored?.conflicts?.length || ended.length > 0) {
      const runs = ended;
      ended = [];
      const conflicts = await mergeStep({
        workspace: ws.id, root: ws.root, conflicts: stored?.conflicts ?? [], newCopies: new Set(result.newConflicts.map((record) => record.copy)),
        endedRuns: runs, wake: options.wake, diagnostics, now: now(),
        exists: async (copy) => existsSync(join(ws.root, copy)) || await git.blobId("HEAD", copy).catch(() => null) !== null,
      });
      await store.update(ws.id, { conflicts: conflicts.length > 0 ? conflicts : undefined });
    }
    return store.get(ws.id);
  }

  async function loop(): Promise<void> {
    do {
      again = false;
      const batch = waiters;
      waiters = [];
      const adoptRewrite = adopt;
      adopt = false;
      let record: WorkspaceRecord | undefined;
      try {
        record = halted ? undefined : await once(adoptRewrite);
        if (!stopped) await options.afterCycle?.();
      } catch { diagnostics.record("GIT_SYNC_CYCLE_FAILED", meta); }
      for (const resolve of batch) resolve(record);
    } while (again && !stopped && !halted);
    running = undefined;
    // Nobody resolves waiters after a stop.
    for (const resolve of waiters.splice(0)) resolve(undefined);
    arm();
  }

  function trigger(request: { adoptRewrite?: boolean } = {}): Promise<WorkspaceRecord | undefined> {
    if (stopped || halted) return Promise.resolve(undefined);
    if (request.adoptRewrite) adopt = true;
    const done = new Promise<WorkspaceRecord | undefined>((resolve) => { waiters.push(resolve); });
    if (running) again = true;
    else running = loop();
    return done;
  }

  return {
    id: ws.id,
    start() {
      if (!store.get(ws.id)) void store.update(ws.id, { state: "starting", code: "GIT_SYNC_STARTING", since: now() });
      void trigger();
    },
    trigger,
    runEnded(run) {
      if (stopped || !run.roots.includes(ws.root)) return;
      ended.push({ scope: run.scope, startedAt: run.startedAt, endedAt: run.endedAt });
      void store.update(ws.id, (current) => ({
        ...current ? {} : { state: "starting", code: "GIT_SYNC_STARTING", since: now() },
        pendingRuns: [...(current?.pendingRuns ?? []).filter((pending) => pending.runId !== run.runId), toRunRecord(run)],
      }));
      if (debounce !== undefined) timers.clearTimeout(debounce);
      debounce = timers.setTimeout(() => {
        debounce = undefined;
        // Others still hold the root: the last of them to end triggers the cycle (one combined commit, R6).
        if (gate.activeRuns(ws.root) === 0) void trigger();
      }, RUN_DEBOUNCE_MS);
    },
    busy: () => running !== undefined,
    async stop() {
      stopped = true;
      for (const handle of [interval, debounce]) if (handle !== undefined) timers.clearTimeout(handle);
      interval = undefined;
      debounce = undefined;
      await running;
    },
  };
}
