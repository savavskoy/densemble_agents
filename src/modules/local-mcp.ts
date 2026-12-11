import { lstat, mkdir, chmod, unlink, readFile } from "node:fs/promises";
import { createServer, createConnection, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import type { Scope } from "../domain.js";
import { checkedPath } from "../config/paths.js";
import type { AbilityCall, AbilityResult } from "./contract.js";
import type { ModuleHost } from "./host.js";

const MAX_MESSAGE_BYTES = 1024 * 1024;
const MAX_PENDING_REQUESTS = 64;
const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
const TOOL_NAME = /^[a-z][a-z0-9_-]{0,47}$/;

type RequestId = string | number | null;
type RpcRequest = { jsonrpc: "2.0"; id?: RequestId; method: string; params?: unknown };
type RpcResponse = { jsonrpc: "2.0"; id: RequestId; result?: unknown; error?: { code: number; message: string } };

export interface LocalModuleMcpOptions {
  socketPath: string;
  host: ModuleHost;
  ownerId: number;
  workspace: string;
  scope: Scope;
}

export interface LocalModuleMcpServer {
  stop(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rpcError(id: RequestId, code: number, message: string): RpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function toolResult(result: AbilityResult): Record<string, unknown> {
  const text = JSON.stringify(result);
  return {
    content: [{ type: "text", text }],
    structuredContent: result,
    ...(result.ok ? {} : { isError: true }),
  };
}

function instructions(host: ModuleHost): string {
  return host.report()
    .filter((row) => row.state === "ready")
    .map((row) => host.get(row.id)?.instructions?.trim())
    .filter((text): text is string => Boolean(text))
    .join("\n\n")
    .slice(0, 64 * 1024);
}

function supportedVersion(clientVersion: unknown): string | undefined {
  if (typeof clientVersion !== "string" || !clientVersion) return undefined;
  return SUPPORTED_PROTOCOLS.includes(clientVersion as typeof SUPPORTED_PROTOCOLS[number])
    ? clientVersion : SUPPORTED_PROTOCOLS[0];
}

function inputSchema(spec: { input: z.ZodObject }): Record<string, unknown> {
  const { $schema: _schema, ...schema } = z.toJSONSchema(spec.input, {
    io: "input", unrepresentable: "any",
  }) as Record<string, unknown>;
  return schema;
}

function validateRequest(value: unknown): RpcRequest | undefined {
  if (!isRecord(value) || value.jsonrpc !== "2.0" || typeof value.method !== "string" ||
      (value.id !== undefined && typeof value.id !== "string" &&
        !(typeof value.id === "number" && Number.isSafeInteger(value.id))) ||
      (value.params !== undefined && !isRecord(value.params))) return undefined;
  return value as unknown as RpcRequest;
}

async function dispatch(request: RpcRequest, options: LocalModuleMcpOptions, signal: AbortSignal,
  state: { initialized: boolean }): Promise<RpcResponse | undefined> {
  const id = request.id;
  if (request.method === "notifications/initialized" || request.method === "notifications/cancelled") return undefined;
  if (id === undefined) return undefined;

  if (request.method === "initialize") {
    const params = isRecord(request.params) ? request.params : {};
    const version = supportedVersion(params.protocolVersion);
    if (!version || !isRecord(params.capabilities) || !isRecord(params.clientInfo) ||
        typeof params.clientInfo.name !== "string" || typeof params.clientInfo.version !== "string") {
      return rpcError(id, -32602, "Invalid initialization parameters.");
    }
    if (state.initialized) return rpcError(id, -32600, "Server already initialized.");
    state.initialized = true;
    return {
      jsonrpc: "2.0", id,
      result: {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "densemble", version: "0.1.0" },
        instructions: instructions(options.host),
      },
    };
  }
  if (request.method === "ping") return { jsonrpc: "2.0", id, result: {} };
  if (!state.initialized) return rpcError(id, -32002, "Server not initialized.");
  if (request.method === "tools/list") {
    const tools = options.host.abilities().map(({ spec }) => ({
      name: spec.name,
      description: spec.description,
      inputSchema: inputSchema(spec),
      ...(spec.readOnly ? { annotations: { readOnlyHint: true } } : {}),
    }));
    return { jsonrpc: "2.0", id, result: { tools } };
  }
  if (request.method === "tools/call") {
    const params = isRecord(request.params) ? request.params : {};
    if (typeof params.name !== "string" || !TOOL_NAME.test(params.name) ||
        (params.arguments !== undefined && !isRecord(params.arguments))) {
      return { jsonrpc: "2.0", id, result: toolResult({ ok: false, code: "MODULE_INPUT_INVALID", message: "The ability input is invalid." }) };
    }
    const ability = options.host.abilities().find((item) => item.spec.name === params.name);
    if (!ability) return { jsonrpc: "2.0", id, result: toolResult({
      ok: false, code: "MODULE_ABILITY_NOT_FOUND", message: "The module ability is unavailable.",
    }) };
    const call: AbilityCall = {
      scope: options.scope,
      agentId: "owner-local",
      userId: options.ownerId,
      owner: true,
      workspace: options.workspace,
      signal,
    };
    return {
      jsonrpc: "2.0", id,
      result: toolResult(await ability.invoke(params.arguments ?? {}, call)),
    };
  }
  return rpcError(id, -32601, "Method not found.");
}

function writeMessage(socket: Socket, message: RpcResponse): void {
  if (socket.destroyed) return;
  const json = JSON.stringify(message);
  if (socket.writableLength > MAX_MESSAGE_BYTES) { socket.destroy(); return; }
  socket.write(`${Buffer.byteLength(json) <= MAX_MESSAGE_BYTES
    ? json : JSON.stringify(rpcError(message.id, -32603, "Response too large."))}\n`);
}

function serveConnection(socket: Socket, options: LocalModuleMcpOptions): void {
  const pending = new Map<RequestId, AbortController>();
  const state = { initialized: false };
  let buffer = "";
  let ended = false;
  const finish = () => { if (ended && pending.size === 0 && !socket.destroyed) socket.end(); };
  const abort = () => { for (const controller of pending.values()) controller.abort(); };
  const receive = (line: string) => {
    let value: unknown;
    try { value = JSON.parse(line) as unknown; }
    catch { writeMessage(socket, rpcError(null, -32700, "Parse error.")); return; }
    const request = validateRequest(value);
    if (!request) { writeMessage(socket, rpcError(null, -32600, "Invalid request.")); return; }
    if (request.id === undefined) {
      if (request.method === "notifications/cancelled" && isRecord(request.params)) {
        const id = request.params.requestId;
        if (typeof id === "string" || typeof id === "number") pending.get(id)?.abort();
      }
      return;
    }
    if (pending.has(request.id)) { socket.destroy(); return; }
    if (pending.size >= MAX_PENDING_REQUESTS) { socket.destroy(); return; }
    const controller = new AbortController();
    pending.set(request.id, controller);
    void dispatch(request, options, controller.signal, state).then((response) => {
      if (response && !controller.signal.aborted) writeMessage(socket, response);
    }).catch(() => {
      if (!controller.signal.aborted) writeMessage(socket, rpcError(request.id!, -32603, "Internal error."));
    }).finally(() => {
      pending.delete(request.id!);
      finish();
    });
  };
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (Buffer.byteLength(line, "utf8") > MAX_MESSAGE_BYTES) { socket.destroy(); return; }
      if (!line.trim()) continue;
      receive(line);
      if (socket.destroyed) return;
    }
    if (Buffer.byteLength(buffer, "utf8") > MAX_MESSAGE_BYTES) socket.destroy();
  });
  socket.on("end", () => {
    ended = true;
    if (buffer.trim()) writeMessage(socket, rpcError(null, -32700, "Incomplete message."));
    finish();
  });
  socket.on("close", abort);
  socket.on("error", abort);
}

/** Starts the private daemon-side MCP endpoint. `densemble mcp` proxies stdio to this Unix socket. */
export async function startLocalModuleMcp(options: LocalModuleMcpOptions): Promise<LocalModuleMcpServer> {
  if (Buffer.byteLength(options.socketPath, "utf8") > 100) throw new Error("LOCAL_MCP_SOCKET_PATH_TOO_LONG");
  const directory = dirname(options.socketPath);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  checkedPath(directory, "directory");
  if ((await lstat(directory)).uid !== process.getuid?.()) throw new Error("LOCAL_MCP_ACCESS_DENIED");
  await chmod(directory, 0o700);
  const prior = await lstat(options.socketPath).catch(() => undefined);
  if (prior) {
    if (!prior.isSocket()) throw new Error("LOCAL_MCP_SOCKET_EXISTS");
    // The core service owns the process lock before startup; only unlink a socket that refuses connections.
    const available = await new Promise<boolean>((resolve) => {
      const probe = createConnection(options.socketPath);
      probe.setTimeout(1000, () => { probe.destroy(); resolve(true); });
      probe.once("connect", () => { probe.destroy(); resolve(true); });
      probe.once("error", (error: NodeJS.ErrnoException) => {
        probe.destroy();
        resolve(error.code !== "ECONNREFUSED" && error.code !== "ENOENT");
      });
    });
    if (available) throw new Error("LOCAL_MCP_SOCKET_EXISTS");
    const current = await lstat(options.socketPath).catch(() => undefined);
    if (current?.isSocket() && current.ino === prior.ino && current.dev === prior.dev) {
      await unlink(options.socketPath);
    }
  }

  const clients = new Set<Socket>();
  let ready = false;
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    if (!ready) { socket.destroy(); return; }
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    serveConnection(socket, options);
  });
  server.maxConnections = MAX_PENDING_REQUESTS;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  }).catch((error: unknown) => {
    throw new Error(error instanceof Error && "code" in error && error.code === "EADDRINUSE"
      ? "LOCAL_MCP_SOCKET_EXISTS" : "LOCAL_MCP_START_FAILED");
  });
  let identity;
  try {
    await chmod(options.socketPath, 0o600);
    identity = await lstat(options.socketPath);
  }
  catch {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("LOCAL_MCP_START_FAILED");
  }
  ready = true;
  let stopping: Promise<void> | undefined;
  return {
    stop: () => stopping ??= (async () => {
      for (const client of clients) client.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      const current = await lstat(options.socketPath).catch(() => undefined);
      if (current?.isSocket() && current.ino === identity.ino && current.dev === identity.dev) {
        await unlink(options.socketPath).catch(() => undefined);
      }
    })(),
  };
}

/** Locate only the IPC endpoint: the stdio process never loads secrets, agents or module instances. */
export async function localModuleMcpSocket(configPath: string): Promise<string> {
  try {
    const file = checkedPath(configPath, "file");
    const config: unknown = JSON.parse(await readFile(file, "utf8"));
    if (!isRecord(config) || typeof config.runtimeDataPath !== "string" || !config.runtimeDataPath.trim()) {
      throw new Error();
    }
    return join(resolve(dirname(file), config.runtimeDataPath), "modules", "owner-mcp.sock");
  } catch { throw new Error("LOCAL_MCP_CONFIG_INVALID"); }
}

/** MCP stdio is a transparent newline-delimited proxy to the already-running Densemble service. */
export async function proxyLocalModuleMcp(options: {
  socketPath: string;
  input: Readable;
  output: Writable;
}): Promise<void> {
  try {
    checkedPath(dirname(options.socketPath), "directory");
    const directory = await lstat(dirname(options.socketPath));
    const endpoint = await lstat(options.socketPath);
    if (directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0 ||
        !endpoint.isSocket() || endpoint.uid !== process.getuid?.() || (endpoint.mode & 0o077) !== 0) {
      throw new Error("LOCAL_MCP_ACCESS_DENIED");
    }
  } catch (error) {
    throw new Error(error instanceof Error && error.message === "LOCAL_MCP_ACCESS_DENIED"
      ? "LOCAL_MCP_ACCESS_DENIED" : "LOCAL_MCP_NOT_RUNNING");
  }
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(options.socketPath);
    let failed = false;
    const fail = () => { failed = true; socket.destroy(); };
    const outputClosed = () => { if (!socket.readableEnded) fail(); };
    socket.setTimeout(5000, fail);
    socket.once("connect", () => {
      socket.setTimeout(0);
      options.input.pipe(socket);
      socket.pipe(options.output, { end: false });
    });
    options.input.once("error", fail);
    options.output.once("error", fail);
    options.output.once("close", outputClosed);
    socket.on("error", fail);
    socket.once("close", () => {
      options.input.unpipe(socket);
      socket.unpipe(options.output);
      options.input.off("error", fail);
      options.output.off("error", fail);
      options.output.off("close", outputClosed);
      // Do not keep a CLI alive waiting on stdin after the service has disconnected.
      options.input.pause();
      if (failed || !options.input.readableEnded) reject(new Error("LOCAL_MCP_CONNECTION_FAILED"));
      else resolve();
    });
  });
}
