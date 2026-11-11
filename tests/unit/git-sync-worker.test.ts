import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWorkspaceGate, type RunActivity, type WorkspaceGate } from "../../src/application/workspace-gate.js";
import type { CycleInput, CycleResult } from "../../src/modules/git-sync/cycle.js";
import type { Git } from "../../src/modules/git-sync/git.js";
import type { ResolvedWorkspace } from "../../src/modules/git-sync/settings.js";
import { StateStore, type ConflictRecord } from "../../src/modules/git-sync/state.js";
import { createWorker, RUN_DEBOUNCE_MS, type Timers, type Worker } from "../../src/modules/git-sync/worker.js";

const INTERVAL = 5 * 60_000;
/** Lets promise chains and the store's real file writes settle. */
const tick = () => new Promise((resolve) => setImmediate(resolve));
let settle: () => Promise<unknown> = async () => undefined;
/** Lets promise chains and the store's real (serialized) file writes settle. */
const flush = async () => { for (let i = 0; i < 15; i += 1) { await settle(); await tick(); } };

/** Manual clock: `advance` fires due timers in time order. */
function fakeTimers() {
  let now = 1_000_000;
  let seq = 0;
  const pending = new Map<number, { at: number; callback: () => void }>();
  const timers: Timers = {
    setTimeout: (callback, ms) => { seq += 1; pending.set(seq, { at: now + ms, callback }); return seq; },
    clearTimeout: (handle) => { pending.delete(handle as number); },
  };
  return {
    timers, now: () => now, count: () => pending.size,
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = [...pending.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        pending.delete(next[0]);
        now = next[1].at;
        next[1].callback();
        await flush();
      }
      now = end;
      await flush();
    },
  };
}

describe("git-sync worker", () => {
  let dir: string;
  let root: string;
  let gate: WorkspaceGate;
  let clock: ReturnType<typeof fakeTimers>;
  let store: StateStore;
  let cycles: CycleInput[];
  let block: Promise<void> | undefined;
  let next: Partial<CycleResult>;
  let wakes: string[];
  let prepared: string;
  let worker: Worker;
  let gitOverrides: Partial<Record<keyof Git, unknown>>;
  let onCycle: (() => void) | undefined;
  const ws = (): ResolvedWorkspace => ({ ok: true, id: "tech", name: "Tech", root, ownerUserId: 1, repository: "git@github.com:o/r.git",
    url: "ssh://git@github.com/o/r", branch: "main", keyPath: join(dir, "key"), intervalMs: INTERVAL, holdBack: [] });
  const fakeGit = () => ({ root, rebaseInProgress: async () => false, mergeInProgress: async () => false, stashPop: async () => false,
    stashCount: async () => 0, rebaseState: async () => null, blobId: async () => null, ...gitOverrides }) as unknown as Git;
  const make = (afterCycle?: () => void) => createWorker({
    ws: ws(), git: fakeGit(), store, gate, diagnostics: { record: (code) => { if (process.env.DBG) console.log("diag", code); } }, signal: controller.signal,
    now: clock.now, timers: clock.timers, ...(afterCycle ? { afterCycle } : {}),
    wake: async (_scope, _root, note) => { wakes.push(note); return true; },
    prepare: async () => prepared === "ready" ? { state: "ready" } : { state: "failing", code: prepared },
    cycle: async (input) => {
      cycles.push({ record: structuredClone(input.record), adoptRewrite: input.adoptRewrite, firstCycle: input.firstCycle } as CycleInput);
      await block;
      onCycle?.();
      return { pushed: 0, pulled: 0, newConflicts: [], ...next,
        record: { ...input.record, state: "in-step", code: "GIT_SYNC_IN_STEP", since: input.record?.since ?? 0, pendingRuns: undefined, ...next.record } as never };
    },
  });
  let controller: AbortController;
  const activity = (runId: string, roots = [root]): RunActivity =>
    ({ runId, scope: { ownerId: 1, botId: "barry", chatId: 7, topicId: null }, agentId: "barry", agentName: "Barry", requester: "Oleh", proactive: false, roots,
      startedAt: clock.now() });

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "densemble-git-worker-"));
    root = join(dir, "ws");
    gate = createWorkspaceGate({ record: () => undefined });
    clock = fakeTimers();
    store = await StateStore.open(join(dir, "state.json"), { now: clock.now });
    settle = () => store.save();
    cycles = [];
    block = undefined;
    next = {};
    wakes = [];
    prepared = "ready";
    gitOverrides = {};
    onCycle = undefined;
    controller = new AbortController();
    worker = make();
    gate.onRunEnded((run) => worker.runEnded(run));
  });
  afterEach(async () => {
    controller.abort();
    await worker.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it("runs a cycle at start and then every interval", async () => {
    worker.start();
    await flush();
    expect(cycles).toHaveLength(1);
    expect(store.get("tech")).toMatchObject({ state: "in-step", code: "GIT_SYNC_IN_STEP" });
    await clock.advance(INTERVAL - 1);
    expect(cycles).toHaveLength(1);
    await clock.advance(1);
    expect(cycles).toHaveLength(2);
  });

  it("a run that ends is recorded at once and synced 10 s later", async () => {
    worker.start();
    await flush();
    await gate.enterRun(activity("r1"), new AbortController().signal);
    gate.exitRun("r1");
    await flush();
    expect(store.get("tech")?.pendingRuns?.map((run) => run.runId)).toEqual(["r1"]);
    await clock.advance(RUN_DEBOUNCE_MS - 1);
    expect(cycles).toHaveLength(1);
    await clock.advance(1);
    expect(cycles).toHaveLength(2);
    expect(cycles[1]!.record?.pendingRuns?.map((run) => run.runId)).toEqual(["r1"]);
    expect(store.get("tech")?.pendingRuns).toBeUndefined();
  });

  it("ignores runs of other roots", async () => {
    worker.start();
    await flush();
    await gate.enterRun(activity("r1", ["/elsewhere"]), new AbortController().signal);
    gate.exitRun("r1");
    await clock.advance(RUN_DEBOUNCE_MS);
    expect(cycles).toHaveLength(1);
    expect(store.get("tech")?.pendingRuns).toBeUndefined();
  });

  it("defers while other runs still hold the root: one cycle after the last ends", async () => {
    worker.start();
    await flush();
    const signal = new AbortController().signal;
    await gate.enterRun(activity("r1"), signal);
    await gate.enterRun(activity("r2"), signal);
    gate.exitRun("r1");
    await clock.advance(RUN_DEBOUNCE_MS * 3);
    expect(cycles).toHaveLength(1);
    gate.exitRun("r2");
    await clock.advance(RUN_DEBOUNCE_MS);
    expect(cycles).toHaveLength(2);
    expect(cycles[1]!.record?.pendingRuns?.map((run) => run.runId)).toEqual(["r1", "r2"]);
  });

  it("triggers during a cycle run it again once", async () => {
    let open!: () => void;
    block = new Promise((resolve) => { open = resolve; });
    worker.start();
    await flush();
    const results = [worker.trigger(), worker.trigger(), worker.trigger({ adoptRewrite: true })];
    await flush();
    expect(cycles).toHaveLength(1);
    open();
    const records = await Promise.all(results);
    expect(cycles).toHaveLength(2);
    expect(cycles.map((input) => input.adoptRewrite)).toEqual([false, true]);
    expect(records.every((record) => record?.state === "in-step")).toBe(true);
  });

  it("waits for runs holding the root and shows waitingSince meanwhile", async () => {
    worker.start();
    await flush();
    await gate.enterRun(activity("r1"), new AbortController().signal);
    const done = worker.trigger();
    await flush();
    expect(cycles).toHaveLength(1);
    expect(store.get("tech")?.waitingSince).toBe(clock.now());
    gate.exitRun("r1");
    await done;
    expect(cycles).toHaveLength(2);
    expect(cycles[1]!.record?.waitingSince).toBeUndefined();
    expect(store.get("tech")?.waitingSince).toBeUndefined();
  });

  it("a folder that needs a restart halts the worker; a key problem retries", async () => {
    prepared = "GIT_SYNC_FOLDER_NOT_REPOSITORY";
    worker.start();
    await flush();
    expect(cycles).toEqual([]);
    expect(store.get("tech")).toMatchObject({ state: "failing", code: "GIT_SYNC_FOLDER_NOT_REPOSITORY" });
    await clock.advance(INTERVAL * 2);
    expect(await worker.trigger()).toBeUndefined();
    expect(cycles).toEqual([]);

    await worker.stop();
    prepared = "GIT_SYNC_AUTH_FAILED";
    worker = make();
    worker.start();
    await flush();
    expect(store.get("tech")).toMatchObject({ state: "failing", code: "GIT_SYNC_AUTH_FAILED" });
    prepared = "ready";
    await clock.advance(INTERVAL);
    expect(cycles).toHaveLength(1);
  });

  it("asks for merges after the cycle, with the workspace released", async () => {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "a.conflict.md"), "agent");
    const conflict: ConflictRecord = { file: "a.md", copy: "a.conflict.md", runId: "r1", scope: activity("r1").scope, agentId: "barry",
      since: 0, attempts: 0, state: "waiting-agent" };
    next = { newConflicts: [conflict], record: { state: "in-step", code: "GIT_SYNC_IN_STEP", since: 0, conflicts: [conflict] } };
    let free = false;
    worker = make();
    worker.start();
    await flush();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toContain(join(root, "a.conflict.md"));
    expect(store.get("tech")?.conflicts?.[0]).toMatchObject({ woken: clock.now(), state: "waiting-agent" });
    const release = await Promise.race([gate.exclusive(root, new AbortController().signal), flush().then(() => undefined)]);
    free = release !== undefined;
    release?.();
    expect(free).toBe(true);
  });

  it("calls afterCycle (notices) after each cycle", async () => {
    let calls = 0;
    worker = make(() => { calls += 1; });
    worker.start();
    await flush();
    expect(calls).toBe(1);
  });

  it("stop clears timers, ends gate waits and awaits the cycle", async () => {
    worker.start();
    await flush();
    await gate.enterRun(activity("r1"), new AbortController().signal);
    const waiting = worker.trigger();
    await flush();
    controller.abort();
    await worker.stop();
    expect(await waiting).toBeUndefined();
    expect(store.get("tech")?.waitingSince).toBeUndefined();
    await clock.advance(INTERVAL * 3);
    expect(cycles).toHaveLength(1);
    expect(await worker.trigger()).toBeUndefined();
  });

  it("C5: stopped right after a successful conflict rebase, the cycle's result (copies, runs, remote head) is kept", async () => {
    worker.start();
    await flush();
    await gate.enterRun(activity("r1"), new AbortController().signal);
    gate.exitRun("r1");
    await flush();
    const conflict: ConflictRecord = { file: "a.md", copy: "a.conflict.md", runId: "r1", scope: activity("r1").scope, agentId: "barry",
      since: 0, attempts: 0, state: "waiting-agent" };
    next = { newConflicts: [conflict], integrated: true, record: { state: "failing", code: "GIT_SYNC_ABORTED", since: 0, conflicts: [conflict],
      lastRemoteHead: "b".repeat(40), backups: ["refs/densemble/backup/x"], recentRuns: [] } };
    onCycle = () => controller.abort();
    const before = store.get("tech")!;
    await worker.trigger();
    await flush();
    const stored = store.get("tech")!;
    expect(stored).toMatchObject({ state: before.state, code: before.code, since: before.since, conflicts: [conflict],
      lastRemoteHead: "b".repeat(40), backups: ["refs/densemble/backup/x"] });
    expect(stored.pendingRuns).toBeUndefined();
    expect(wakes).toEqual([]);
  });

  it("C3: never releases the workspace while Densemble's own rebase is still in progress", async () => {
    const marker = { onto: "a".repeat(40), origHead: "c".repeat(40), at: 1 };
    let aborts = 0;
    gitOverrides = {
      rebaseInProgress: async () => true,
      rebaseState: async () => ({ onto: marker.onto, origHead: marker.origHead, picksOnly: true }),
      rebaseAbort: async () => { aborts += 1; throw new Error("stuck"); },
    };
    next = { record: { state: "failing", code: "GIT_SYNC_GIT_FAILED", since: 0, rebase: marker } };
    worker = make();
    worker.start();
    await flush();
    expect(aborts).toBe(3);
    expect(store.get("tech")).toMatchObject({ state: "failing", code: "GIT_SYNC_REBASE_STUCK" });
    const run = gate.enterRun(activity("r9"), new AbortController().signal);
    let admitted = false;
    void run.then(() => { admitted = true; });
    await flush();
    expect(admitted).toBe(false);
    // Halted: no further cycle starts on that tree.
    await clock.advance(INTERVAL * 2);
    expect(cycles).toHaveLength(1);
  });

  it("C3: a rebase Densemble did not record is not a reason to keep the workspace", async () => {
    gitOverrides = { rebaseInProgress: async () => true, rebaseState: async () => ({ onto: null, origHead: null, picksOnly: false }) };
    next = { record: { state: "paused", code: "GIT_SYNC_REPOSITORY_STATE_UNEXPECTED", since: 0 } };
    worker = make();
    worker.start();
    await flush();
    const release = await Promise.race([gate.exclusive(root, new AbortController().signal), flush().then(() => undefined)]);
    expect(release).toBeDefined();
    release?.();
    expect(cycles[0]!.firstCycle).toBe(true);
  });

  it("queues the first cycle's exclusive hold synchronously on start, before any run can enter", async () => {
    worker.start();
    let admitted = false;
    void gate.enterRun(activity("early"), new AbortController().signal).then(() => { admitted = true; });
    await Promise.resolve();
    expect(admitted).toBe(false);
    await flush();
    expect(cycles).toHaveLength(1);
    expect(admitted).toBe(true);
  });
});
