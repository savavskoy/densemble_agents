import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LoadedConfig } from "../../src/config/index.js";
import { gitGuard, type GitProtection } from "../../src/agents/git-guard.js";
import type { CoreOffer, ModuleContext } from "../../src/modules/contract.js";

const harness = vi.hoisted(() => {
  const calls: string[] = [];
  const record = (name: string) => () => { calls.push(name); };
  return {
    calls, record, telegramFails: false, startError: undefined as Error | undefined, shutdownFails: false, drainHangs: false,
    runtime: { shutdown: vi.fn(async () => { calls.push("runtime.stop"); }),
      recoverOwnedProcesses: vi.fn(async () => { calls.push("runtime.recover"); }) },
    store: { recover: vi.fn(() => { calls.push("store.recover"); return { queuedInputs: [] }; }),
      close: vi.fn(record("store.close")) },
    lock: { release: vi.fn(record("lock.release")) },
    application: { start: vi.fn(async () => { calls.push("app.start"); }),
      shutdown: vi.fn(async () => {
        calls.push("app.stop");
        if (harness.shutdownFails) throw new Error("APP_SHUTDOWN_TIMEOUT");
      }),
      drain: vi.fn(async () => {
        calls.push("app.drain");
        if (harness.drainHangs) await new Promise<void>(() => {});
      }) },
    media: { cleanup: vi.fn(async () => { calls.push("media.cleanup"); }),
      resolveAttachment: vi.fn() },
    mcp: { stop: vi.fn(async () => { calls.push("mcp.stop"); }) },
    protection: undefined as GitProtection | undefined,
    initialPrivateDirs: [] as string[],
    protectPaths: undefined as CoreOffer["protectPaths"] | undefined,
  };
});
vi.mock("../../src/storage/process-lock.js", () => ({
  acquireProcessLock: () => { harness.calls.push("lock.acquire"); return harness.lock; },
}));
vi.mock("../../src/storage/index.js", () => ({
  openStore: () => { harness.calls.push("store.open"); return harness.store; },
}));
vi.mock("../../src/agents/index.js", async () => ({
  createCopilotRuntime: (options: { gitProtection: GitProtection }) => {
    harness.protection = options.gitProtection;
    harness.initialPrivateDirs = [...options.gitProtection.protectedDirs?.() ?? []];
    return harness.runtime;
  },
  createClaudeRuntime: () => { throw new Error("UNEXPECTED_CLAUDE_RUNTIME"); },
  createCursorRuntime: () => { throw new Error("UNEXPECTED_CURSOR_RUNTIME"); },
  createEngineRouter: (await vi.importActual<typeof import("../../src/agents/router.js")>("../../src/agents/router.js")).createEngineRouter,
}));
vi.mock("../../src/media/index.js", () => ({ createMediaPipeline: () => harness.media }));
vi.mock("../../src/modules/local-mcp.js", () => ({
  startLocalModuleMcp: vi.fn(async () => { harness.calls.push("mcp.start"); return harness.mcp; }),
}));
vi.mock("../../src/modules/loader.js", () => ({
  // A stand-in recordings module; `startError` makes its start fail like a missing model does.
  loadModule: async (id: string) => id !== "recordings" ? undefined : {
    id, version: "1.0.0", settings: { safeParse: (value: unknown) => ({ success: true, data: value }) }, reasons: {},
    start: async (context: ModuleContext) => {
      if (harness.startError) throw harness.startError;
      harness.protectPaths = context.core.protectPaths;
      harness.calls.push("recordings.start");
      return { stop: async () => { harness.calls.push("recordings.stop"); } };
    },
  },
}));
vi.mock("../../src/application/index.js", () => ({ createApplication: () => harness.application }));
vi.mock("../../src/telegram/index.js", () => ({
  createTelegramAdapter: () => ({
    transport: {}, downloadFile: vi.fn(),
    start: async () => {
      harness.calls.push("telegram.start");
      if (harness.telegramFails) throw new Error("SYNTHETIC_START_FAILED");
    },
    stop: async () => { harness.calls.push("telegram.stop"); },
  }),
}));
vi.mock("../../src/operations/diagnostics.js", () => ({ createDiagnostics: () => ({ record: vi.fn() }) }));
const { startService } = await import("../../src/service.js");

const config: LoadedConfig = {
  config: { workspacePath: "/synthetic/workspace", agentDefinitionsPath: "/synthetic/workspace/agents",
    agentLaunchersPath: "/synthetic/workspace/launchers", secretsPath: "/synthetic/workspace/secrets.local.json",
    runtimeDataPath: "/synthetic/data", runtimeHomePath: "/synthetic/copilot", skillDirectories: [],
    ownerId: 1, bots: [{ id: "owner", agentId: "writer", tokenRef: "unused" }],
    bindings: [{ botId: "owner", chatId: 1, kind: "private", topicId: null }], mcp: { mode: "none" } },
  agents: [], tokenForBot: () => { throw new Error("NO_TOKEN_EXPECTED"); },
  resolveSecret: () => { throw new Error("NO_SECRET_EXPECTED"); },
};
const data = () => {
  const path = join(process.cwd(), ".cache", `service-unit-${randomUUID()}`);
  mkdirSync(path, { recursive: true });
  return path;
};
beforeEach(() => {
  harness.calls.length = 0;
  harness.telegramFails = false;
  harness.startError = undefined;
  harness.shutdownFails = false;
  harness.drainHangs = false;
  harness.protection = undefined;
  harness.initialPrivateDirs = [];
  harness.protectPaths = undefined;
});

describe("service composition lifecycle", () => {
  it("recovers owned processes before database work and accepts input only after media recovery", async () => {
    const service = await startService(config);
    expect(harness.calls).toEqual(["lock.acquire", "runtime.recover", "store.open",
      "store.recover", "media.cleanup", "app.start", "telegram.start", "mcp.start"]);
    await service.stop();
    await service.stop();
    expect(harness.calls.slice(8)).toEqual(["mcp.stop", "telegram.stop", "app.stop", "runtime.stop", "app.drain", "store.close", "lock.release"]);
  });
  it("starts the recordings worker after media recovery and stops it before the store closes", async () => {
    const service = await startService({ ...config, config: { ...config.config, runtimeDataPath: data(), recordings: {
      path: "/synthetic/workspace/raw/recordings", modelPath: "/m.bin", vadModelPath: "/v.bin" } } });
    expect(harness.calls.indexOf("recordings.start")).toBe(harness.calls.indexOf("media.cleanup") + 1);
    await service.stop();
    expect(harness.calls.indexOf("recordings.stop")).toBeLessThan(harness.calls.indexOf("store.close"));
    expect(harness.calls.indexOf("recordings.stop")).toBeLessThan(harness.calls.indexOf("telegram.stop"));
    expect(harness.calls.indexOf("mcp.stop")).toBeLessThan(harness.calls.indexOf("recordings.stop"));
  });
  it("starts without a disabled module and with an unavailable one (SC-002)", async () => {
    const disabled = await startService({ ...config, config: { ...config.config, runtimeDataPath: data(),
      modules: { recordings: { enabled: false, settings: { modelPath: "/missing.bin" } } } } });
    expect(harness.calls).not.toContain("recordings.start");
    expect(harness.calls).toContain("telegram.start");
    await disabled.stop();
    harness.calls.length = 0;
    const { ModuleError } = await import("../../src/modules/contract.js");
    harness.startError = new ModuleError("RECORDING_MODEL_MISSING", { unavailable: true });
    const unavailable = await startService({ ...config, config: { ...config.config, runtimeDataPath: data(),
      modules: { recordings: { settings: {} } } } });
    expect(harness.calls).toContain("telegram.start");
    await unavailable.stop();
    expect(harness.calls).toContain("lock.release");
  });
  it("unwinds partial startup while still closing runtime before releasing the process lock", async () => {
    harness.telegramFails = true;
    await expect(startService(config)).rejects.toThrow("SYNTHETIC_START_FAILED");
    expect(harness.calls.slice(-6)).toEqual(["telegram.stop", "app.stop", "runtime.stop", "app.drain", "store.close", "lock.release"]);
  });
  it("retains SQLite and the service lock when timed-out work is still unconfirmed", async () => {
    const service = await startService(config, { shutdownTimeoutMs: 10 });
    harness.shutdownFails = true;
    harness.drainHangs = true;
    await expect(service.stop()).rejects.toThrow("SERVICE_SHUTDOWN_INCOMPLETE");
    expect(harness.calls).not.toContain("store.close");
    expect(harness.calls).not.toContain("lock.release");
    expect(harness.calls).toContain("runtime.stop");
  });
  it("checks drainage after an application shutdown error before releasing ownership", async () => {
    const service = await startService(config);
    harness.shutdownFails = true;
    await expect(service.stop()).rejects.toThrow("SERVICE_SHUTDOWN_INCOMPLETE");
    expect(harness.calls.slice(-4)).toEqual(["runtime.stop", "app.drain", "store.close", "lock.release"]);
  });
  it("binds local owner calls only to the owner's private chat, never another user's binding", async () => {
    const { startLocalModuleMcp } = await import("../../src/modules/local-mcp.js");
    const service = await startService({ ...config, config: { ...config.config, bindings: [
      { botId: "owner", chatId: 99, kind: "private", topicId: null }, ...config.config.bindings,
    ] } });
    expect(startLocalModuleMcp).toHaveBeenLastCalledWith(expect.objectContaining({
      ownerId: 1, workspace: "/synthetic/workspace",
      scope: { ownerId: 1, botId: "owner", chatId: 1, topicId: null },
    }));
    await service.stop();
  });
  it("unwinds a failed IPC startup without leaving the service running", async () => {
    const { startLocalModuleMcp } = await import("../../src/modules/local-mcp.js");
    vi.mocked(startLocalModuleMcp).mockRejectedValueOnce(new Error("LOCAL_MCP_SOCKET_EXISTS"));
    await expect(startService(config)).rejects.toThrow("LOCAL_MCP_SOCKET_EXISTS");
    expect(harness.calls.slice(-6)).toEqual(["telegram.stop", "app.stop", "runtime.stop", "app.drain", "store.close", "lock.release"]);
  });
  it("protects every module's private data before engine creation and after module registrations are cleared", async () => {
    const runtimeDataPath = data();
    const service = await startService({ ...config, config: { ...config.config, runtimeDataPath,
      modules: { recordings: { settings: {} } } } });
    try {
      expect(harness.initialPrivateDirs).toContain(join(runtimeDataPath, "modules"));
      for (const registration of [
        { gitRoots: ["/synthetic/synced"], secretFiles: ["/synthetic/key"] },
        { gitRoots: [], secretFiles: [] },
      ]) {
        harness.protectPaths!(registration);
        for (const path of [
          config.config.secretsPath,
          join(runtimeDataPath, "modules/social/tokens/threads-other-account.token.json"),
          join(runtimeDataPath, "modules/future-module/private.json"),
        ]) {
          expect(gitGuard("Read", { file_path: path }, {
            cwd: config.config.workspacePath, protection: harness.protection!,
          })?.code).toBe("TOOL_GIT_SYNCED_WORKSPACE_REJECTED");
        }
      }
      expect(gitGuard("Read", { file_path: "/synthetic/workspace/notes.md" }, {
        cwd: config.config.workspacePath, protection: harness.protection!,
      })).toBeNull();
    } finally { await service.stop(); }
  });
});
