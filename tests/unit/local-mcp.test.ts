import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createConnection } from "node:net";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AbilityCall, ModuleDefinition } from "../../src/modules/contract.js";
import { createModuleHost } from "../../src/modules/host.js";
import { localModuleMcpSocket, proxyLocalModuleMcp, startLocalModuleMcp } from "../../src/modules/local-mcp.js";
import type { LocalModuleMcpServer } from "../../src/modules/local-mcp.js";
import { abilityModule, entry, fakeCore, fakeLoader } from "../fixtures/modules/index.js";

let root = "";
let server: LocalModuleMcpServer | undefined;
let host: ReturnType<typeof createModuleHost> | undefined;
afterEach(async () => {
  await server?.stop();
  await host?.stop();
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
  server = undefined;
  host = undefined;
});

async function setup(options: { enabled?: boolean; module?: Partial<ModuleDefinition> } = {}) {
  mkdirSync(".cache", { recursive: true });
  root = mkdtempSync(join(process.cwd(), ".cache", "mcp-"));
  const definition = abilityModule("fixture", options.module);
  host = createModuleHost({
    entries: [entry("fixture", { enabled: options.enabled ?? true, agents: ["writer"] })],
    loader: fakeLoader([definition]),
    core: fakeCore(),
    runtimeDataPath: join(root, "runtime"),
    diagnostics: { record: () => undefined },
    readInstructions: async () => "Fixture module tools for the owner.",
  });
  await host.start();
  const socketPath = join(root, "runtime", "owner-mcp.sock");
  server = await startLocalModuleMcp({
    socketPath,
    host,
    ownerId: 7,
    workspace: join(root, "workspace"),
    scope: { ownerId: 7, botId: "owner", chatId: 7, topicId: null },
  });
  return { socketPath, definition };
}

async function connect(socketPath: string) {
  const socket = createConnection(socketPath);
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const lines = createInterface({ input: socket });
  const iterator = lines[Symbol.asyncIterator]();
  return {
    socket,
    async send(message: unknown): Promise<Record<string, unknown>> {
      socket.write(`${JSON.stringify(message)}\n`);
      const next = await iterator.next();
      if (next.done) throw new Error("MCP_CONNECTION_CLOSED");
      return JSON.parse(next.value) as Record<string, unknown>;
    },
  };
}

const initialize = {
  jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
};
const call = (id: number, args: unknown = { target: "draft" }) => ({
  jsonrpc: "2.0", id, method: "tools/call", params: { name: "fixture_publish", arguments: args },
});

describe("owner-local module MCP bridge", () => {
  it("serves ready module abilities using the owner-local identity", async () => {
    const { socketPath, definition } = await setup();
    const client = await connect(socketPath);
    const initialized = await client.send({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    expect(initialized).toMatchObject({
      id: 1,
      result: { protocolVersion: "2025-11-25", capabilities: { tools: { listChanged: false } } },
    });

    const listing = await client.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    expect(listing).toMatchObject({
      id: 2,
      result: { tools: [
        { name: "fixture_status", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
        { name: "fixture_publish", inputSchema: { type: "object" } },
      ] },
    });

    const called = await client.send({
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "fixture_publish", arguments: { target: "draft" } },
    });
    expect(called).toMatchObject({
      id: 3,
      result: { structuredContent: { ok: true, message: "Published to draft." } },
    });
    expect(definition.calls).toEqual([{ name: "fixture_publish", args: { target: "draft" }, agentId: "owner-local", owner: true }]);
    client.socket.destroy();
  });

  it("does not expose disabled modules and negotiates an unknown protocol version", async () => {
    const { socketPath } = await setup({ enabled: false });
    const client = await connect(socketPath);
    expect(await client.send({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { ...initialize.params, protocolVersion: "1900-01-01" },
    })).toMatchObject({ id: 1, result: { protocolVersion: "2025-11-25" } });
    expect(await client.send({ jsonrpc: "2.0", id: 3, method: "tools/list" }))
      .toMatchObject({ id: 3, result: { tools: [] } });
    client.socket.destroy();
  });

  it("proxies MCP stdio without writing non-protocol output", async () => {
    const { socketPath } = await setup();
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    const proxy = proxyLocalModuleMcp({ socketPath, input, output });
    input.end(`${JSON.stringify(initialize)}\n`);
    await proxy;
    expect(Buffer.concat(chunks).toString("utf8")).toContain('"protocolVersion":"2025-11-25"');
  });

  it("preserves delayed tool replies after stdio EOF and cannot spoof the trusted owner context", async () => {
    let captured: AbilityCall | undefined;
    const { socketPath } = await setup({ module: {
      start: async () => ({
        stop: async () => undefined,
        invoke: async (_name, _args, context) => {
          captured = context;
          await new Promise((resolve) => setImmediate(resolve));
          return { ok: true, message: "done" };
        },
      }),
    } });
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk));
    const proxy = proxyLocalModuleMcp({ socketPath, input, output });
    input.end([initialize, { ...call(2), ownerId: 99, workspace: "/untrusted", agentId: "writer" }]
      .map((item) => JSON.stringify(item)).join("\n") + "\n");
    await proxy;
    expect(Buffer.concat(chunks).toString()).toContain('"message":"done"');
    expect(captured).toMatchObject({
      owner: true, userId: 7, agentId: "owner-local", workspace: join(root, "workspace"),
      scope: { ownerId: 7, botId: "owner", chatId: 7, topicId: null },
    });
  });

  it("checks input, module hard limits and live readiness without leaking thrown errors", async () => {
    const { socketPath, definition } = await setup();
    const client = await connect(socketPath);
    expect(await client.send(call(0))).toMatchObject({ error: { code: -32002 } });
    await client.send(initialize);
    expect(await client.send(call(2, { target: 42 }))).toMatchObject({
      result: { isError: true, structuredContent: { code: "MODULE_INPUT_INVALID" } },
    });
    expect(definition.calls).toHaveLength(0);
    expect(await client.send(call(3, { target: "public" }))).toMatchObject({
      result: { isError: true, structuredContent: { code: "FIXTURE_NOT_ALLOWED" } },
    });
    await host!.stop();
    expect(await client.send(call(4))).toMatchObject({
      result: { isError: true, structuredContent: { code: "MODULE_UNAVAILABLE" } },
    });
    client.socket.destroy();
  });

  it("redacts module exceptions and advertises input rather than output schemas", async () => {
    const { socketPath } = await setup({ module: {
      abilities: [{ name: "fixture_publish", description: "Test.", input: z.object({ target: z.string().default("draft") }) }],
      start: async () => ({
        stop: async () => undefined,
        invoke: async () => { throw new Error("secret-token-do-not-echo"); },
      }),
    } });
    const client = await connect(socketPath);
    await client.send(initialize);
    const listing = await client.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const schema = (listing.result as { tools: { inputSchema: { required?: string[] } }[] }).tools[0]!.inputSchema;
    expect(schema.required ?? []).not.toContain("target");
    const result = await client.send(call(3, {}));
    expect(result).toMatchObject({ result: { isError: true, structuredContent: { code: "MODULE_FAILED" } } });
    expect(JSON.stringify(result)).not.toContain("secret-token");
    client.socket.destroy();
  });

  it("cancels a running call without blocking ping and aborts calls on service shutdown", async () => {
    const signals: AbortSignal[] = [];
    const { socketPath } = await setup({ module: {
      start: async () => ({
        stop: async () => undefined,
        invoke: async (_name, _args, context) => {
          signals.push(context.signal);
          await new Promise<void>((resolve) => context.signal.addEventListener("abort", () => resolve(), { once: true }));
          return { ok: false, code: "FIXTURE_CANCELLED", message: "Cancelled." };
        },
      }),
    } });
    const client = await connect(socketPath);
    await client.send(initialize);
    client.socket.write(`${JSON.stringify(call(2))}\n`);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    client.socket.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } })}\n`);
    expect(await client.send({ jsonrpc: "2.0", id: 3, method: "ping" })).toMatchObject({ id: 3, result: {} });
    expect(signals[0]!.aborted).toBe(true);
    client.socket.write(`${JSON.stringify(call(4))}\n`);
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    await server!.stop();
    await vi.waitFor(() => expect(signals[1]!.aborted).toBe(true));
  });

  it("uses a private socket, refuses unsafe endpoints, and removes the socket on stop", async () => {
    const { socketPath } = await setup();
    expect(lstatSync(socketPath).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(root, "runtime")).mode & 0o777).toBe(0o700);
    chmodSync(socketPath, 0o666);
    await expect(proxyLocalModuleMcp({ socketPath, input: new PassThrough(), output: new PassThrough() }))
      .rejects.toThrow("LOCAL_MCP_ACCESS_DENIED");
    chmodSync(socketPath, 0o600);
    await expect(startLocalModuleMcp({
      socketPath, host: host!, ownerId: 7, workspace: root,
      scope: { ownerId: 7, botId: "owner", chatId: 7, topicId: null },
    })).rejects.toThrow("LOCAL_MCP_SOCKET_EXISTS");
    await server!.stop();
    expect(() => lstatSync(socketPath)).toThrow();
    await expect(proxyLocalModuleMcp({ socketPath, input: new PassThrough(), output: new PassThrough() }))
      .rejects.toThrow("LOCAL_MCP_NOT_RUNNING");
    writeFileSync(socketPath, "do not replace");
    await expect(startLocalModuleMcp({
      socketPath, host: host!, ownerId: 7, workspace: root,
      scope: { ownerId: 7, botId: "owner", chatId: 7, topicId: null },
    })).rejects.toThrow("LOCAL_MCP_SOCKET_EXISTS");
  });

  it("locates IPC from config-relative runtime data without loading secrets or other configuration", async () => {
    await setup();
    const config = join(root, "fixture.json");
    writeFileSync(config, JSON.stringify({ runtimeDataPath: "runtime", secretsPath: "/nonexistent/secrets.local.json" }));
    expect(await localModuleMcpSocket(config)).toBe(join(root, "runtime", "modules", "owner-mcp.sock"));
    const linked = join(root, "linked.json");
    symlinkSync(config, linked);
    await expect(localModuleMcpSocket(linked)).rejects.toThrow("LOCAL_MCP_CONFIG_INVALID");
    writeFileSync(config, JSON.stringify({ runtimeDataPath: 42 }));
    await expect(localModuleMcpSocket(config)).rejects.toThrow("LOCAL_MCP_CONFIG_INVALID");
  });

  it("replaces a stale socket only after its listener has exited", async () => {
    const { socketPath } = await setup();
    await server!.stop();
    const child = spawn(process.execPath, ["--input-type=module", "-e",
      "import { createServer } from 'node:net'; createServer().listen(process.argv[1], () => process.stdout.write('ready\\n'));",
      socketPath], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      await once(child.stdout, "data");
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
      expect(lstatSync(socketPath).isSocket()).toBe(true);
      server = await startLocalModuleMcp({
        socketPath, host: host!, ownerId: 7, workspace: root,
        scope: { ownerId: 7, botId: "owner", chatId: 7, topicId: null },
      });
      const client = await connect(socketPath);
      expect(await client.send(initialize)).toMatchObject({ result: { protocolVersion: "2025-11-25" } });
      client.socket.destroy();
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill(); }
  });

  it("handles malformed and fragmented messages with fixed errors and bounds unterminated input", async () => {
    const { socketPath } = await setup();
    const client = await connect(socketPath);
    expect(await client.send({ jsonrpc: "2.0", id: null, method: "ping" }))
      .toMatchObject({ error: { code: -32600, message: "Invalid request." } });
    expect(await client.send({ ...initialize, params: { protocolVersion: 42, secret: "never-echo" } }))
      .toMatchObject({ error: { code: -32602, message: "Invalid initialization parameters." } });
    client.socket.write('{"jsonrpc":"2.0","id":9,');
    expect(await client.send({})).toMatchObject({ error: { code: -32700, message: "Parse error." } });
    await client.send(initialize);
    const closed = once(client.socket, "close");
    client.socket.write("x".repeat(1024 * 1024 + 1));
    await closed;
  });

  it("fails cleanly if the daemon stops while the stdio client is still open", async () => {
    const { socketPath } = await setup();
    const input = new PassThrough();
    const output = new PassThrough();
    const proxy = proxyLocalModuleMcp({ socketPath, input, output });
    const response = once(output, "data");
    input.write(`${JSON.stringify(initialize)}\n`);
    await response;
    const rejected = expect(proxy).rejects.toThrow("LOCAL_MCP_CONNECTION_FAILED");
    await server!.stop();
    await rejected;
    expect(input.listenerCount("error")).toBe(0);
    expect(output.listenerCount("error")).toBe(0);
  });
});
