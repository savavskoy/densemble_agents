import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModuleContext, ModuleDefinition, ModuleJob } from "../../src/modules/contract.js";
import { createModuleHost, MODULE_JOB_GRACE_MS, type ModuleHostOptions } from "../../src/modules/host.js";
import type { StateStore } from "../../src/ports.js";
import { openStore } from "../../src/storage/index.js";
import { entry, fakeCore, fakeLoader, fakeModule } from "../fixtures/modules/index.js";

let dir: string;
let store: StateStore;
let codes: string[];
let clock: number;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "densemble-schedule-")));
  store = openStore({ path: join(dir, "state.sqlite") });
  codes = [];
  clock = Date.UTC(2026, 0, 1, 23, 0, 0); // inside the fake core's quiet hours (22:00-08:00)
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

interface Probe { ctx?: ModuleContext; due: ModuleJob[]; missed: ModuleJob[] }

function probe(id: string, behaviour: { onDue?: (job: ModuleJob) => void | Promise<void> } = {}): { definition: ModuleDefinition; probe: Probe } {
  const seen: Probe = { due: [], missed: [] };
  const definition = fakeModule(id, {
    start: async (ctx) => {
      seen.ctx = ctx;
      ctx.schedule.onDue(async (job) => { seen.due.push(job); await behaviour.onDue?.(job); });
      ctx.schedule.onMissed((job) => { seen.missed.push(job); });
      return { stop: async () => undefined };
    },
  });
  return { definition, probe: seen };
}

function host(definitions: ModuleDefinition[], overrides: Partial<ModuleHostOptions> = {}) {
  return createModuleHost({
    entries: definitions.map((definition) => entry(definition.id)), loader: fakeLoader(definitions), core: fakeCore(),
    runtimeDataPath: dir, diagnostics: { record: (code) => { codes.push(code); } }, readInstructions: async () => "# i",
    jobs: () => store.moduleJobs, jobPollIntervalMs: 5, now: () => clock, ...overrides,
  });
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

describe("ctx.schedule", () => {
  it("keeps one job per key, lists only the module's own and cancels", async () => {
    const a = probe("a");
    const b = probe("b");
    const modules = host([a.definition, b.definition], { jobPollIntervalMs: 60_000 });
    await modules.resolve();
    await modules.start();
    const future = clock + 3_600_000;
    a.probe.ctx!.schedule.at("k", future, { n: 1 });
    a.probe.ctx!.schedule.at("k", future + 1, { n: 2 });
    a.probe.ctx!.schedule.at("other", future + 2, [1, "x", null]);
    b.probe.ctx!.schedule.at("k", future, "b-payload");
    expect(a.probe.ctx!.schedule.list()).toEqual([
      { key: "k", dueAt: future + 1, payload: { n: 2 } }, { key: "other", dueAt: future + 2, payload: [1, "x", null] },
    ]);
    expect(b.probe.ctx!.schedule.list()).toEqual([{ key: "k", dueAt: future, payload: "b-payload" }]);
    expect(a.probe.ctx!.schedule.cancel("k")).toBe(true);
    expect(a.probe.ctx!.schedule.cancel("k")).toBe(false);
    expect(b.probe.ctx!.schedule.cancel("other")).toBe(false);
    expect(b.probe.ctx!.schedule.list()).toHaveLength(1);
    await modules.stop();
  });

  it("rejects invalid jobs with MODULE_JOB_INVALID and works without a store only as an error", async () => {
    const a = probe("a");
    const modules = host([a.definition], { jobPollIntervalMs: 60_000 });
    await modules.resolve();
    await modules.start();
    const { schedule } = a.probe.ctx!;
    for (const bad of [() => schedule.at("", clock, null), () => schedule.at("k", -1, null), () => schedule.at("k", 1.5, null),
      () => schedule.at("k".repeat(201), clock, null), () => schedule.at("k", clock, "x".repeat(70_000))]) {
      expect(bad).toThrowError(expect.objectContaining({ code: "MODULE_JOB_INVALID" }));
    }
    await modules.stop();
    const bare = probe("a");
    const without = host([bare.definition], { jobs: () => undefined });
    await without.resolve();
    await without.start();
    expect(() => bare.probe.ctx!.schedule.at("k", clock, null)).toThrowError(expect.objectContaining({ code: "MODULE_SCHEDULER_UNAVAILABLE" }));
    expect(bare.probe.ctx!.schedule.list()).toEqual([]);
    await without.stop();
  });

  it("fires a due job once, removes it before the handler runs and ignores quiet hours", async () => {
    let listedInside: unknown;
    const a = probe("a", { onDue: () => { listedInside = a.probe.ctx!.schedule.list(); } });
    const modules = host([a.definition]);
    await modules.resolve();
    await modules.start();
    await tick();
    a.probe.ctx!.schedule.at("later", clock + 1_000, { v: 1 });
    await tick();
    expect(a.probe.due).toEqual([]);
    clock += 1_000;
    await tick();
    await tick();
    expect(a.probe.due).toEqual([{ key: "later", dueAt: clock, payload: { v: 1 } }]);
    expect(listedInside).toEqual([]);
    expect(a.probe.missed).toEqual([]);
    await modules.stop();
  });

  it("never re-fires a job whose handler threw, nor after a restart", async () => {
    const a = probe("a", { onDue: () => { throw new Error("boom"); } });
    const modules = host([a.definition]);
    await modules.resolve();
    await modules.start();
    a.probe.ctx!.schedule.at("once", clock, null);
    await tick();
    await tick();
    expect(a.probe.due).toHaveLength(1);
    expect(codes).toContain("MODULE_JOB_FAILED");
    expect(store.moduleJobs.list("a")).toEqual([]);
    await modules.stop();
    const again = probe("a");
    const restarted = host([again.definition]);
    await restarted.resolve();
    await restarted.start();
    await tick();
    expect(again.probe.due).toEqual([]);
    expect(again.probe.missed).toEqual([]);
    await restarted.stop();
  });

  it("sends jobs overdue by more than the grace window at service start to onMissed, the rest to onDue", async () => {
    expect(MODULE_JOB_GRACE_MS).toBe(120_000);
    store.moduleJobs.put("a", "stale", clock - MODULE_JOB_GRACE_MS - 1, "stale");
    store.moduleJobs.put("a", "recent", clock - MODULE_JOB_GRACE_MS, "recent");
    store.moduleJobs.put("a", "future", clock + 60_000, "future");
    store.moduleJobs.put("other", "foreign", clock - 1_000_000, "foreign");
    const a = probe("a");
    const modules = host([a.definition]);
    await modules.resolve();
    await modules.start();
    await tick();
    expect(a.probe.missed.map((job) => job.key)).toEqual(["stale"]);
    expect(a.probe.due.map((job) => job.key)).toEqual(["recent"]);
    expect(store.moduleJobs.list("a").map((job) => job.key)).toEqual(["future"]);
    expect(store.moduleJobs.list("other")).toHaveLength(1);
    // After startup, a job that became overdue while running is still plain `onDue`.
    clock += 10 * 60_000;
    await tick();
    expect(a.probe.due.map((job) => job.key)).toEqual(["recent", "future"]);
    expect(a.probe.missed).toHaveLength(1);
    await modules.stop();
  });

  it("abandons a hung handler after the timeout and still handles the next job", async () => {
    const a = probe("a", { onDue: (job) => job.key === "hung" ? new Promise(() => undefined) : undefined });
    const modules = host([a.definition], { jobHandlerTimeoutMs: 20 });
    await modules.resolve();
    await modules.start();
    a.probe.ctx!.schedule.at("hung", clock, null);
    a.probe.ctx!.schedule.at("next", clock, null);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(a.probe.due.map((job) => job.key)).toEqual(["hung", "next"]);
    expect(codes).toContain("MODULE_JOB_TIMEOUT");
    await modules.stop();
  });

  it("bounds stop by the stop timeout while a handler hangs", async () => {
    const a = probe("a", { onDue: () => new Promise(() => undefined) });
    const modules = host([a.definition], { stopTimeoutMs: 40 });
    await modules.resolve();
    await modules.start();
    a.probe.ctx!.schedule.at("hung", clock, null);
    await tick();
    const started = Date.now();
    await modules.stop();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("keeps the jobs not yet run when stop begins mid-batch and sends them to onMissed after the next start", async () => {
    let modules!: ReturnType<typeof host>;
    const a = probe("a", { onDue: (job) => { if (job.key === "j1") void modules.stop(); } });
    modules = host([a.definition], { jobPollIntervalMs: 60_000 });
    await modules.resolve();
    store.moduleJobs.put("a", "j1", clock + 1, "p1");
    store.moduleJobs.put("a", "j2", clock + 2, "p2");
    store.moduleJobs.put("a", "j3", clock + 3, "p3");
    clock += 10;
    await modules.start();
    await tick();
    await modules.stop();
    expect(a.probe.due.map((job) => job.key)).toEqual(["j1"]);
    expect(store.moduleJobs.list("a")).toEqual([
      { moduleId: "a", key: "j2", dueAt: clock - 8, payload: "p2" }, { moduleId: "a", key: "j3", dueAt: clock - 7, payload: "p3" },
    ]);
    clock += MODULE_JOB_GRACE_MS + 1_000;
    const again = probe("a");
    const restarted = host([again.definition]);
    await restarted.resolve();
    await restarted.start();
    await tick();
    expect(again.probe.missed.map((job) => job.key)).toEqual(["j2", "j3"]);
    expect(again.probe.due).toEqual([]);
    await restarted.stop();
  });

  it("records one MODULE_JOB_DROPPED with the dropped count when a missed job has no onMissed", async () => {
    store.moduleJobs.put("a", "x", clock - MODULE_JOB_GRACE_MS - 5, null);
    store.moduleJobs.put("a", "y", clock - MODULE_JOB_GRACE_MS - 6, null);
    const metadata: unknown[] = [];
    const due = vi.fn();
    const definition = fakeModule("a", { start: async (ctx) => { ctx.schedule.onDue(due); return { stop: async () => undefined }; } });
    const modules = host([definition], { diagnostics: { record: (code, extra) => { if (code === "MODULE_JOB_DROPPED") metadata.push(extra); } } });
    await modules.resolve();
    await modules.start();
    await tick();
    expect(due).not.toHaveBeenCalled();
    expect(metadata).toEqual([{ module: "a", count: 2 }]);
    await modules.stop();
  });

  it("sends a job scheduled during start() more than the grace window in the past to onMissed", async () => {
    const seen: Probe = { due: [], missed: [] };
    const definition = fakeModule("a", {
      start: async (ctx) => {
        seen.ctx = ctx;
        ctx.schedule.onDue((job) => { seen.due.push(job); });
        ctx.schedule.onMissed((job) => { seen.missed.push(job); });
        ctx.schedule.at("old", clock - MODULE_JOB_GRACE_MS - 1, null);
        ctx.schedule.at("fresh", clock, null);
        return { stop: async () => undefined };
      },
    });
    const modules = host([definition]);
    await modules.resolve();
    await modules.start();
    await tick();
    expect(seen.missed.map((job) => job.key)).toEqual(["old"]);
    expect(seen.due.map((job) => job.key)).toEqual(["fresh"]);
    await modules.stop();
  });

  it("stops polling on module stop and ignores later schedule calls", async () => {
    const handler = vi.fn();
    const a = probe("a", { onDue: handler });
    const modules = host([a.definition]);
    await modules.resolve();
    await modules.start();
    await modules.stop();
    const { schedule } = a.probe.ctx!;
    expect(() => schedule.at("k", clock, null)).not.toThrow();
    expect(schedule.list()).toEqual([]);
    store.moduleJobs.put("a", "k2", clock, null);
    await tick();
    expect(handler).not.toHaveBeenCalled();
    expect(store.moduleJobs.list("a").map((job) => job.key)).toEqual(["k2"]);
  });
});
