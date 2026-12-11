import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ModuleError, type ModuleContext, type ModuleDefinition } from "../../src/modules/contract.js";
import { createModuleHost } from "../../src/modules/host.js";
import { formatModulesStatus } from "../../src/modules/state.js";
import { entry, fakeCore, fakeLoader, fakeModule } from "../fixtures/modules/index.js";

let runtime: string;
let order: string[];
beforeEach(() => {
  runtime = mkdtempSync(join(tmpdir(), "densemble-modules-optional-"));
  order = [];
});
afterEach(() => { rmSync(runtime, { recursive: true, force: true }); });

function host(definitions: ModuleDefinition[], entries = definitions.map((definition) => entry(definition.id))) {
  return createModuleHost({ entries, loader: fakeLoader(definitions), core: fakeCore(), runtimeDataPath: runtime,
    diagnostics: { record: () => undefined }, readInstructions: async () => "# i" });
}

/** A module that records its start and keeps its context for later `optional()` calls. */
function mod(id: string, extra: Partial<ModuleDefinition> = {}, contexts: Record<string, ModuleContext> = {}): ModuleDefinition {
  return fakeModule(id, {
    start: async (ctx) => { order.push(id); contexts[id] = ctx; return { provides: `${id}-api`, stop: async () => undefined }; },
    ...extra,
  });
}

describe("optionalRequires", () => {
  it("starts an optional module first, even when configured later, and hands over its provides", async () => {
    const contexts: Record<string, ModuleContext> = {};
    const modules = host([mod("social", { optionalRequires: ["recordings"] }, contexts), mod("recordings", {}, contexts)]);
    await modules.resolve();
    await modules.start();
    expect(order).toEqual(["recordings", "social"]);
    expect(modules.health("social")?.state).toBe("ready");
    expect(contexts.social!.optional<string>("recordings")).toBe("recordings-api");
    // Only declared ids are visible, and `require` stays hard-only.
    expect(contexts.social!.optional("social")).toBeUndefined();
    expect(() => contexts.social!.require("recordings")).toThrowError(expect.objectContaining({ code: "MODULE_DEPENDENCY_UNAVAILABLE" }));
    await modules.stop();
  });

  it.each([
    ["not configured", undefined],
    ["disabled", { enabled: false }],
  ])("a %s optional module never makes the module unavailable", async (_name, config) => {
    const contexts: Record<string, ModuleContext> = {};
    const entries = [entry("social"), ...(config ? [entry("recordings", config)] : [])];
    const modules = host([mod("social", { optionalRequires: ["recordings"] }, contexts), mod("recordings")], entries);
    await modules.resolve();
    await modules.start();
    expect(modules.health("social")).toMatchObject({ state: "ready", code: "MODULE_READY" });
    expect(contexts.social!.optional("recordings")).toBeUndefined();
    await modules.stop();
  });

  it("a failed, unavailable or later-failing optional module leaves the module ready", async () => {
    const contexts: Record<string, ModuleContext> = {};
    const modules = host([
      mod("social", { optionalRequires: ["broken", "missing-model", "flaky"] }, contexts),
      mod("broken", { start: async () => { throw new ModuleError("BROKEN"); } }),
      mod("missing-model", { start: async () => { throw new ModuleError("NO_MODEL", { unavailable: true }); } }),
      mod("flaky", {}, contexts),
    ]);
    await modules.resolve();
    await modules.start();
    expect(modules.health("broken")?.state).toBe("failed");
    expect(modules.health("missing-model")?.state).toBe("unavailable");
    expect(contexts.social!.optional("broken")).toBeUndefined();
    expect(contexts.social!.optional("missing-model")).toBeUndefined();
    expect(contexts.social!.optional("flaky")).toBe("flaky-api");
    contexts.flaky!.fail("FLAKY_DOWN");
    expect(modules.health("flaky")?.state).toBe("failed");
    expect(modules.health("social")).toMatchObject({ state: "ready", code: "MODULE_READY" });
    expect(contexts.social!.optional("flaky")).toBeUndefined();
    await modules.stop();
  });

  it("ignores cycles through optional edges but still reports hard cycles", async () => {
    const optionalCycle = host([mod("a", { optionalRequires: ["b"] }), mod("b", { optionalRequires: ["a"] })]);
    await optionalCycle.resolve();
    await optionalCycle.start();
    expect(["a", "b"].map((id) => optionalCycle.health(id)?.state)).toEqual(["ready", "ready"]);
    await optionalCycle.stop();

    order = [];
    const mixed = host([mod("a", { requires: ["b"] }), mod("b", { optionalRequires: ["a"] })]);
    await mixed.resolve();
    await mixed.start();
    expect(order).toEqual(["b", "a"]);
    expect(["a", "b"].map((id) => mixed.health(id)?.state)).toEqual(["ready", "ready"]);
    await mixed.stop();

    const hard = host([mod("a", { requires: ["b"] }), mod("b", { requires: ["a"], optionalRequires: ["c"] }), mod("c")]);
    await hard.resolve();
    expect(hard.health("a")?.code).toBe("MODULE_DEPENDENCY_CYCLE");
    expect(hard.health("b")?.code).toBe("MODULE_DEPENDENCY_CYCLE");
    expect(hard.health("c")?.state).toBe("starting");
  });

  it.each([
    ["A optionalRequires B, B requires A", { a: { optionalRequires: ["b"] }, b: { requires: ["a"] } }, ["a", "b"]],
    ["A requires B, B optionalRequires A", { a: { requires: ["b"] }, b: { optionalRequires: ["a"] } }, ["b", "a"]],
    ["indirect: A optional B, B optional C, C requires A", { a: { optionalRequires: ["b"] }, b: { optionalRequires: ["c"] }, c: { requires: ["a"] } }, undefined],
  ] as const)("keeps hard order when an optional edge would close a cycle: %s", async (_name, extras, expected) => {
    const ids = Object.keys(extras);
    for (const configOrder of [ids, [...ids].reverse()]) {
      order = [];
      const defs = configOrder.map((id) => mod(id, extras[id as keyof typeof extras] as Partial<ModuleDefinition>));
      const modules = host(defs);
      await modules.resolve();
      await modules.start();
      expect(ids.map((id) => modules.health(id)?.state)).toEqual(ids.map(() => "ready"));
      // Optional edges that would close a cycle are skipped, so which of them wins may depend on config order;
      // the hard edge always does.
      if (expected) expect(order).toEqual(expected);
      else expect(order.indexOf("a")).toBeLessThan(order.indexOf("c"));
      await modules.stop();
    }
  });

  it("reports optionalRequires beside the hard requires only", async () => {
    const modules = host([mod("social", { requires: ["core-thing"], optionalRequires: ["recordings"] }), mod("core-thing"), mod("recordings")]);
    await modules.resolve();
    const row = modules.report().find((item) => item.id === "social")!;
    expect(row.requires).toEqual(["core-thing"]);
    expect(row.optionalRequires).toEqual(["recordings"]);
    expect(formatModulesStatus({ state: { version: 1, updatedAt: new Date(1000).toISOString(), modules: [row] }, now: 1000 }))
      .toContain("Requires: core-thing\n  Optional: recordings");
  });
});
