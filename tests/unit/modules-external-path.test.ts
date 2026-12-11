import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { moduleEntries } from "../../src/config/index.js";
import { createModuleHost, instructionsReader } from "../../src/modules/host.js";
import { loadModule } from "../../src/modules/loader.js";
import { entry, fakeCore, fakeModule } from "../fixtures/modules/index.js";

let root: string;
let runtime: string;
beforeEach(() => {
  mkdirSync(".cache", { recursive: true });
  root = mkdtempSync(join(process.cwd(), ".cache", "external-"));
  runtime = join(root, "runtime");
  mkdirSync(runtime);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const source = (id: string) => `export const module = { id: "${id}", version: "1.0.0", settings: { parse: (v) => v }, reasons: {}, ` +
  "start: async () => ({ stop: async () => undefined }) };\n";

function externalFolder(name: string, files: Record<string, string>): string {
  const folder = join(root, name);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(folder, file, ".."), { recursive: true });
    writeFileSync(join(folder, file), text);
  }
  return folder;
}

describe("external module path", () => {
  it("moduleEntries carries the configured path", () => {
    const entries = moduleEntries({ modules: { social: { path: "../social" }, other: {} } });
    expect(entries[0]).toMatchObject({ id: "social", path: "../social" });
    expect(entries[1]).not.toHaveProperty("path");
  });

  it("loads dist/index.js, then index.js, and requires module.id to equal the key", async () => {
    const dist = externalFolder("dist-module", { "dist/index.js": source("social"), "index.js": source("wrong") });
    expect((await loadModule("social", dist))?.id).toBe("social");
    const flat = externalFolder("flat-module", { "index.js": source("social") });
    expect((await loadModule("social", flat))?.id).toBe("social");
    expect(await loadModule("other", dist)).toBeUndefined();
    expect(await loadModule("social", externalFolder("empty", { "readme.txt": "x" }))).toBeUndefined();
    expect(await loadModule("social", externalFolder("broken", { "index.js": "export const module = 1;\n" }))).toBeUndefined();
  });

  it("passes the resolved path to the loader and reads INSTRUCTIONS.md from it", async () => {
    const folder = externalFolder("social", { "dist/index.js": source("social"), "INSTRUCTIONS.md": "## social_x\n" });
    const seen: (string | undefined)[] = [];
    const host = createModuleHost({
      entries: [entry("social", { path: "social" })], runtimeDataPath: runtime, diagnostics: { record: () => undefined },
      core: fakeCore({ resolveFromConfig: (path) => join(root, path) }),
      loader: async (id, path) => { seen.push(path); return fakeModule(id, { instructions: true }); },
      readInstructions: instructionsReader(),
    });
    await host.resolve();
    await host.start();
    expect(seen).toEqual([folder]);
    expect(host.health("social")).toMatchObject({ state: "ready", code: "MODULE_READY" });
    expect(host.get("social")?.instructions).toBe("## social_x\n");
    await host.stop();
  });

  it("starts an external ESM module through a public API shim, with live owner invocation", async () => {
    const api = pathToFileURL(join(process.cwd(), "src/modules/core-api.ts")).href;
    const folder = externalFolder("standalone", {
      "package.json": JSON.stringify({ type: "module" }),
      "dist/sdk/contract.js": `export { ModuleError } from ${JSON.stringify(api)};`,
      "dist/index.js": `
        import { z } from "zod";
        import { ModuleError } from "./sdk/contract.js";
        export const module = {
          id: "external", version: "1.0.0", settings: z.object({}), reasons: {},
          optionalRequires: ["absent"], instructions: true,
          abilities: [{ name: "external_status", description: "External status.", input: z.object({}), readOnly: true }],
          start: async (ctx) => {
            if (ctx.optional("absent") !== undefined || typeof ctx.schedule.at !== "function" ||
                typeof ctx.core.secrets.get !== "function") throw new ModuleError("EXTERNAL_CONTRACT_INVALID");
            return { stop: async () => {}, invoke: async (_name, _args, call) => ({
              ok: call.owner, owner: call.owner, agentId: call.agentId
            }) };
          }
        };
      `,
      "INSTRUCTIONS.md": "## external_status\nRead-only external fixture.",
    });
    const host = createModuleHost({
      entries: [entry("external", { path: folder, settings: {} })], runtimeDataPath: runtime,
      diagnostics: { record: () => undefined }, core: fakeCore(), loader: loadModule,
      readInstructions: instructionsReader(),
    });
    try {
      await host.start();
      expect(host.health("external")).toMatchObject({ state: "ready", code: "MODULE_READY" });
      expect(await host.abilities()[0]!.invoke({}, {
        owner: true, agentId: "owner-local", userId: 7, workspace: root,
        scope: { ownerId: 7, botId: "owner", chatId: 7, topicId: null }, signal: new AbortController().signal,
      })).toEqual({ ok: true, owner: true, agentId: "owner-local" });
    } finally { await host.stop(); }
  });

  it.each([
    ["missing folder", "nowhere", []],
    ["a file", "file.txt", []],
    ["inside a managed root", "social", ["social/.."]],
    ["containing a managed root", "social", ["social/inner"]],
  ])("is MODULE_PATH_INVALID for %s", async (_name, path, managed) => {
    externalFolder("social", { "dist/index.js": source("social"), "inner/x.txt": "x" });
    writeFileSync(join(root, "file.txt"), "x");
    const host = createModuleHost({
      entries: [entry("social", { path })], runtimeDataPath: runtime, diagnostics: { record: () => undefined },
      core: fakeCore({ resolveFromConfig: (value) => join(root, value), managedRoots: managed.map((value) => join(root, value)) }),
      loader: async (id) => fakeModule(id), readInstructions: async () => undefined,
    });
    await host.resolve();
    expect(host.health("social")).toMatchObject({ state: "unavailable", code: "MODULE_PATH_INVALID" });
    const row = host.report()[0]!;
    expect(row.cause).toMatch(/[а-яіїєґ]/i);
    expect(row.fix).toContain("modules.social.path");
  });

  it.each([
    ["inside an owner workspace", { ownerWorkspaces: ["ws"] }],
    ["inside a configured workspace", { workspaces: ["ws"] }],
    ["containing a workspace", { ownerWorkspaces: ["social/inner"] }],
  ])("is MODULE_PATH_INVALID for a folder %s", async (_name, overlap) => {
    externalFolder("ws/social", { "dist/index.js": source("social"), "inner/x.txt": "x" });
    externalFolder("social", { "dist/index.js": source("social"), "inner/x.txt": "x" });
    const path = "ownerWorkspaces" in overlap && overlap.ownerWorkspaces[0] === "social/inner" ? "social" : "ws/social";
    const abs = (value: string) => join(root, value);
    const host = createModuleHost({
      entries: [entry("social", { path })], runtimeDataPath: runtime, diagnostics: { record: () => undefined },
      core: fakeCore({
        resolveFromConfig: abs,
        ownerWorkspaces: (overlap as { ownerWorkspaces?: string[] }).ownerWorkspaces?.map(abs) ?? [],
        workspaces: ((overlap as { workspaces?: string[] }).workspaces ?? []).map((value) => ({ id: "w", name: "w", path: abs(value), ownerUserId: 1 })),
      }),
      loader: async (id) => fakeModule(id), readInstructions: async () => undefined,
    });
    await host.resolve();
    expect(host.health("social")).toMatchObject({ state: "unavailable", code: "MODULE_PATH_INVALID" });
  });

  it("is MODULE_PATH_INVALID when the loader finds no valid module in an existing folder, MODULE_UNKNOWN without a path", async () => {
    externalFolder("social", { "x.txt": "x" });
    const make = (path?: string) => createModuleHost({
      entries: [entry("social", path === undefined ? {} : { path })], runtimeDataPath: runtime, diagnostics: { record: () => undefined },
      core: fakeCore({ resolveFromConfig: (value) => join(root, value) }),
      loader: async () => undefined, readInstructions: async () => undefined,
    });
    const external = make("social");
    await external.resolve();
    expect(external.health("social")?.code).toBe("MODULE_PATH_INVALID");
    const core = make();
    await core.resolve();
    expect(core.health("social")?.code).toBe("MODULE_UNKNOWN");
  });
});
