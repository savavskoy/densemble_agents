import { describe, expect, it, vi } from "vitest";
import { createWorkspaceGate, type EndedRun, type RunActivity } from "../../src/application/workspace-gate.js";
import { scope } from "./session-runtime-fixtures.js";

const run = (runId: string, roots: string[] = ["/w/a"]): RunActivity => ({
  runId, scope, agentId: "alfred", agentName: "alfred", requester: "Oleh", proactive: false, roots, startedAt: 1,
});
const signal = () => new AbortController().signal;
/** Resolves to true once `promise` settles within a few ticks, false while it still waits. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  void promise.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < 5; i++) await Promise.resolve();
  return done;
}

describe("workspace gate (spec 008, R5)", () => {
  it("lets runs share roots and makes an exclusive hold wait for every run holding its root", async () => {
    const gate = createWorkspaceGate({ record: vi.fn() });
    await gate.enterRun(run("r1", ["/w/a", "/w/b"]), signal());
    await gate.enterRun(run("r2", ["/w/a"]), signal());
    expect(gate.activeRuns("/w/a")).toBe(2);
    expect(gate.activeRuns("/w/b")).toBe(1);
    // Another root is independent.
    const other = await gate.exclusive("/w/c", signal());
    const exclusive = gate.exclusive("/w/b", signal());
    expect(await settled(exclusive)).toBe(false);
    gate.exitRun("r1");
    const release = await exclusive;
    expect(gate.activeRuns("/w/b")).toBe(0);
    release(); release(); other();
    expect(gate.activeRuns("/w/a")).toBe(1);
  });

  it("prefers a waiting exclusive over new runs, and grants exclusive waiters of one root in order", async () => {
    const gate = createWorkspaceGate({ record: vi.fn() });
    await gate.enterRun(run("r1"), signal());
    const order: string[] = [];
    const first = gate.exclusive("/w/a", signal()).then((release) => { order.push("first"); return release; });
    const second = gate.exclusive("/w/a", signal()).then((release) => { order.push("second"); return release; });
    const late = gate.enterRun(run("r2"), signal()).then(() => { order.push("run"); });
    // Runs on unrelated roots are not delayed.
    await gate.enterRun(run("r3", ["/w/z"]), signal());
    expect(await settled(late)).toBe(false);
    gate.exitRun("r1");
    (await first)();
    (await second)();
    await late;
    expect(order).toEqual(["first", "second", "run"]);
    expect(gate.activeRuns("/w/a")).toBe(1);
  });

  it("drops an aborted waiter without a hold and rejects it with the signal's reason", async () => {
    const gate = createWorkspaceGate({ record: vi.fn() });
    const release = await gate.exclusive("/w/a", signal());
    const controller = new AbortController();
    const waiting = gate.enterRun(run("r1"), controller.signal);
    controller.abort(new Error("STOPPED"));
    await expect(waiting).rejects.toThrow("STOPPED");
    release();
    expect(gate.activeRuns("/w/a")).toBe(0);

    // An aborted exclusive waiter stops blocking runs on its root.
    await gate.enterRun(run("r2"), signal());
    const pending = new AbortController();
    const exclusive = gate.exclusive("/w/a", pending.signal);
    const blocked = gate.enterRun(run("r3"), signal());
    expect(await settled(blocked)).toBe(false);
    pending.abort();
    await expect(exclusive).rejects.toBeDefined();
    await blocked;
    expect(gate.activeRuns("/w/a")).toBe(2);
    await expect(gate.exclusive("/w/a", AbortSignal.abort())).rejects.toBeDefined();
  });

  it("emits one ended event per run with the activity and contains listener failures", async () => {
    const record = vi.fn();
    const gate = createWorkspaceGate({ record });
    const ended: EndedRun[] = [];
    gate.onRunEnded(() => { throw new Error("boom"); });
    const unsubscribe = gate.onRunEnded((value) => { ended.push(value); });
    const activity = { ...run("r1", ["/w/a", "/w/b"]), proactive: true };
    await gate.enterRun(activity, signal());
    gate.exitRun("r1");
    gate.exitRun("r1");
    gate.exitRun("unknown");
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject(activity);
    expect(typeof ended[0]!.endedAt).toBe("number");
    expect(record).toHaveBeenCalledWith("WORKSPACE_LISTENER_FAILED");
    unsubscribe();
    await gate.enterRun(run("r2"), signal());
    gate.exitRun("r2");
    expect(ended).toHaveLength(1);
    expect(gate.activeRuns("/w/a")).toBe(0);
  });
});
