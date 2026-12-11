import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LoadedConfig } from "../../src/config/index.js";
import { SpeechGate } from "../../src/media/speech-gate.js";
import { ModuleError, type ModuleContext } from "../../src/modules/contract.js";
import { createModuleHost } from "../../src/modules/host.js";
import { createCoreOffer, moduleCore } from "../../src/modules/offer.js";
import { entry, fakeLoader, fakeModule } from "../fixtures/modules/index.js";

let dir: string;
let secretsPath: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "densemble-module-secrets-")));
  secretsPath = join(dir, "secrets.local.json");
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const write = (value: unknown) => writeFileSync(secretsPath, typeof value === "string" ? value : JSON.stringify(value));
const offer = () => createCoreOffer({ config: { workspacePath: dir, runtimeDataPath: dir, runtimeHomePath: dir, secretsPath } } as unknown as LoadedConfig,
  new SpeechGate());

describe("core.secrets", () => {
  it("reads only the keys under modules.<moduleId>", () => {
    write({ telegram: { bot: "TOPLEVEL-TOKEN" }, modules: { a: { token: "A-SECRET", empty: "", number: 5, nested: { x: "N" } }, b: { token: "B-SECRET" } } });
    const core = offer();
    const a = moduleCore(core, "a").secrets;
    const b = moduleCore(core, "b").secrets;
    expect(a.get("token")).toBe("A-SECRET");
    expect(b.get("token")).toBe("B-SECRET");
    expect(a.get("empty")).toBeUndefined();
    expect(a.get("number")).toBeUndefined();
    expect(a.get("nested")).toBeUndefined();
    expect(a.get("missing")).toBeUndefined();
    expect(moduleCore(core, "telegram").secrets.get("bot")).toBeUndefined();
    expect(moduleCore(core, "c").secrets.get("token")).toBeUndefined();
    // No module id (prepare, doctor): nothing.
    expect(core.secrets.get("token")).toBeUndefined();
  });

  it.each(["", "a.token", "../x", "__proto__", "constructor", "toString", "a b", "x".repeat(65)])("refuses the name %j", (name) => {
    write({ modules: { a: { token: "A-SECRET" } } });
    expect(moduleCore(offer(), "a").secrets.get(name)).toBeUndefined();
  });

  it("is undefined for a missing or malformed file and sees a rotated value without restart", () => {
    const secrets = moduleCore(offer(), "a").secrets;
    expect(secrets.get("token")).toBeUndefined();
    write("{ not json");
    expect(secrets.get("token")).toBeUndefined();
    write({ modules: ["a"] });
    expect(secrets.get("token")).toBeUndefined();
    write({ modules: { a: { token: "ONE" } } });
    expect(secrets.get("token")).toBe("ONE");
    write({ modules: { a: { token: "TWO" } } });
    expect(secrets.get("token")).toBe("TWO");
  });

  it("never lets a value reach state or diagnostics through the host", async () => {
    write({ modules: { a: { token: "A-SECRET-VALUE" }, b: { token: "B-SECRET-VALUE" } } });
    const codes: string[] = [];
    const metadata: unknown[] = [];
    let seen: string | undefined;
    const host = createModuleHost({
      entries: [entry("a"), entry("b")], core: offer(), runtimeDataPath: dir, readInstructions: async () => "# i",
      diagnostics: { record: (code, extra) => { codes.push(code); metadata.push(extra); } },
      loader: fakeLoader([
        fakeModule("a", {
          start: async (ctx: ModuleContext) => {
            seen = ctx.core.secrets.get("token");
            return { status: () => "configured", stop: async () => undefined };
          },
        }),
        fakeModule("b", {
          start: async (ctx: ModuleContext) => {
            if (ctx.core.secrets.get("token")) throw new ModuleError("B_FAILED");
            return { stop: async () => undefined };
          },
        }),
      ]),
    });
    await host.resolve();
    await host.start();
    expect(seen).toBe("A-SECRET-VALUE");
    expect(host.health("b")?.code).toBe("B_FAILED");
    const everything = JSON.stringify([host.report(), codes, metadata]);
    expect(everything).not.toContain("SECRET-VALUE");
    await host.stop();
  });
});
