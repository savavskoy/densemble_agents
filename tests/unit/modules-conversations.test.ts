import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ControlledRuntime, ControlledSessionOptions } from "../../src/agents/contracts.js";
import { invokeGuarded } from "../../src/agents/module-tools.js";
import { createConversations, withHistory } from "../../src/application/conversations.js";
import { createWorkspaceGate } from "../../src/application/workspace-gate.js";
import type { LoadedConfig } from "../../src/config/index.js";
import type { RuntimeCommand } from "../../src/domain.js";
import type { AbilityCall } from "../../src/modules/contract.js";
import type { ModuleHost } from "../../src/modules/host.js";
import { openStore } from "../../src/storage/index.js";
import { until } from "./session-runtime-fixtures.js";

const caller = { id: "content", agents: ["synthetic-agent"] };
const ask = (text: string, conversation = "post:1") =>
  ({ agentId: "synthetic-agent", conversation, text, speaker: "Owner", place: "the chat of a post on the content board" });

function harness(extra: { turnTimeoutMs?: number; concurrency?: number; catalog?: () => Promise<{ id: string; name: string; supportsImages: boolean }[]> } = {}) {
  const root = resolve(".cache", `conversations-${randomUUID()}`);
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  const canonical = join(workspace, "AGENT.md");
  writeFileSync(canonical, "Synthetic testing persona.");
  const config: LoadedConfig = {
    config: {
      workspacePath: workspace, agentDefinitionsPath: workspace, agentLaunchersPath: workspace,
      secretsPath: join(root, "secrets.local.json"), runtimeDataPath: root, runtimeHomePath: join(root, "home"),
      skillDirectories: [workspace], ownerId: 101,
      bots: [{ id: "synthetic-bot", agentId: "synthetic-agent", tokenRef: "synthetic.bot", engine: "copilot" }],
      bindings: [{ botId: "synthetic-bot", chatId: 101, topicId: null, kind: "private" }],
      mcp: { mode: "none" },
    },
    agents: [{ id: "synthetic-agent", description: "Synthetic agent", defaultModel: "model-one", userInvocable: true,
      canonicalPath: canonical, launcherPath: canonical }],
    resolveSecret: () => "synthetic-secret", tokenForBot: () => "123456:synthetic",
  };
  const store = openStore({ path: join(root, "state.sqlite") });
  const opened: ControlledSessionOptions[] = [];
  const commands: RuntimeCommand[] = [];
  const runtime = {
    open: vi.fn(async (options: ControlledSessionOptions) => { opened.push(options); return { providerSessionId: `densemble-${options.session.id}` }; }),
    execute: vi.fn(async (command: RuntimeCommand) => { commands.push(command); }),
    setModel: vi.fn(async () => undefined), models: vi.fn(async () => []),
    disconnect: vi.fn(async () => undefined), deleteSession: vi.fn(async () => undefined), shutdown: vi.fn(async () => undefined),
    recoverOwnedProcesses: vi.fn(async () => undefined),
  } satisfies ControlledRuntime;
  const diagnostics = { record: vi.fn() };
  const gate = createWorkspaceGate(diagnostics);
  const conversations = createConversations({ config, store, runtime, diagnostics, gate, ...extra });
  const sends = () => commands.filter((command) => command.kind === "send");
  /** Answers the latest send with `text` once it arrives. */
  async function reply(count: number, text: string) {
    await until(() => sends().length >= count);
    const send = sends()[count - 1]!;
    opened.at(-1)!.onEvent({ ...send.identity, kind: "completed", text });
  }
  return { config, store, runtime, opened, commands, sends, gate, conversations, reply, workspace, diagnostics };
}

const offered = async () => [{ id: "model-one", name: "One", supportsImages: true }, { id: "model-two", name: "Two", supportsImages: true }];

describe("module conversation models (spec 005 FR-032–FR-033)", () => {
  it("reads the model a new conversation would start on, without creating or running anything", async () => {
    const h = harness({ catalog: offered });
    await expect(h.conversations.models(caller, "synthetic-agent", "post:1")).resolves.toEqual({ ok: true, current: "model-one",
      models: [{ id: "model-one", name: "One" }, { id: "model-two", name: "Two" }] });
    expect(h.store.moduleConversations.get("content", "post:1", "synthetic-agent")).toBeNull();
    expect(h.runtime.open).not.toHaveBeenCalled();
  });

  it("runs the next turns on the set model, keeps the history and leaves other conversations alone", async () => {
    const h = harness({ catalog: offered });
    const signal = new AbortController().signal;
    const first = h.conversations.converse(caller, ask("перший"), signal);
    await h.reply(1, "Ок.");
    await first;
    await expect(h.conversations.setModel(caller, "synthetic-agent", "post:1", "model-two")).resolves.toEqual({ ok: true, model: "model-two" });
    await expect(h.conversations.models(caller, "synthetic-agent", "post:1")).resolves.toMatchObject({ current: "model-two" });
    const second = h.conversations.converse(caller, ask("другий"), signal);
    await h.reply(2, "Ок.");
    await second;
    expect(h.opened[1]!.session).toMatchObject({ id: h.opened[0]!.session.id, appliedModel: "model-two" });
    expect(h.opened[1]!.emptyHistory).toBe(false);
    await expect(h.conversations.models(caller, "synthetic-agent", "post:2")).resolves.toMatchObject({ current: "model-one" });
  });

  it("sets the model of a conversation before its first turn", async () => {
    const h = harness({ catalog: offered });
    await h.conversations.setModel(caller, "synthetic-agent", "post:1", "model-two");
    const turn = h.conversations.converse(caller, ask("привіт"), new AbortController().signal);
    await h.reply(1, "Ок.");
    await turn;
    expect(h.opened[0]!.session.appliedModel).toBe("model-two");
    expect(h.opened[0]!.emptyHistory).toBe(true);
  });

  it("applies a change after the running turn, never in the middle of it", async () => {
    const h = harness({ catalog: offered });
    const turn = h.conversations.converse(caller, ask("довгий"), new AbortController().signal);
    await until(() => h.sends().length === 1);
    let changed = false;
    const change = h.conversations.setModel(caller, "synthetic-agent", "post:1", "model-two").then((result) => { changed = true; return result; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(changed).toBe(false);
    expect(h.store.moduleConversations.get("content", "post:1", "synthetic-agent")?.model).toBe("model-one");
    await h.reply(1, "Ок.");
    await turn;
    await expect(change).resolves.toEqual({ ok: true, model: "model-two" });
  });

  it("refuses a model the engine does not offer, a foreign agent and an engine without a list", async () => {
    const h = harness({ catalog: offered });
    await expect(h.conversations.setModel(caller, "synthetic-agent", "post:1", "model-x")).resolves.toEqual({ ok: false, code: "MODEL_UNAVAILABLE" });
    await expect(h.conversations.setModel({ id: "content", agents: [] }, "synthetic-agent", "post:1", "model-two"))
      .resolves.toEqual({ ok: false, code: "MODULE_NOT_PERMITTED" });
    await expect(h.conversations.models(caller, "synthetic-agent", "Post 1")).resolves.toEqual({ ok: false, code: "MODULE_INPUT_INVALID" });
    expect(h.store.moduleConversations.get("content", "post:1", "synthetic-agent")).toBeNull();
    const bare = harness();
    await expect(bare.conversations.models(caller, "synthetic-agent", "post:1")).resolves.toEqual({ ok: false, code: "MODEL_LIST_UNAVAILABLE" });
    await expect(bare.conversations.setModel(caller, "synthetic-agent", "post:1", "model-two"))
      .resolves.toEqual({ ok: false, code: "MODEL_LIST_UNAVAILABLE" });
  });
});

describe("module conversations (spec 005 FR-027–FR-031)", () => {
  it("answers in the module's own session, outside every Telegram chat, and keeps its history", async () => {
    const h = harness();
    const first = h.conversations.converse(caller, ask("скороти другий абзац"), new AbortController().signal);
    await h.reply(1, "Скоротив.");
    await expect(first).resolves.toEqual({ ok: true, text: "Скоротив." });
    const [open] = h.opened;
    expect(open!.conversation).toEqual({ module: "content", key: "post:1", place: "the chat of a post on the content board" });
    expect(open!.emptyHistory).toBe(true);
    expect(open!.session).toMatchObject({ agentId: "synthetic-agent", engine: "copilot", workspace: h.workspace, appliedModel: "model-one" });
    expect(open!.session.scope.ownerId).toBe(101);
    expect(open!.session.scope.chatId).toBeLessThan(-1e15);
    const send = h.sends()[0]!;
    expect(send.kind === "send" && send.input.text).toBe("Owner: скороти другий абзац");
    expect(h.runtime.disconnect).toHaveBeenCalledWith(open!.session.scope, open!.session.id);
    expect(h.gate.activeRuns(h.workspace)).toBe(0);
    expect(h.store.sessions.current({ ownerId: 101, botId: "synthetic-bot", chatId: 101, topicId: null })).toBeNull();

    const second = h.conversations.converse(caller, ask("а тепер заголовок"), new AbortController().signal);
    await h.reply(2, "Готово.");
    await expect(second).resolves.toMatchObject({ ok: true });
    expect(h.opened[1]!.session.id).toBe(open!.session.id);
    expect(h.opened[1]!.emptyHistory).toBe(false);
    expect(h.opened[1]!.session.providerSessionId).toBe(`densemble-${open!.session.id}`);

    const other = h.conversations.converse(caller, ask("інший допис", "post:2"), new AbortController().signal);
    await h.reply(3, "Ок.");
    await other;
    expect(h.opened[2]!.session.id).not.toBe(open!.session.id);
    expect(h.opened[2]!.session.scope.chatId).not.toBe(open!.session.scope.chatId);
  });

  it("runs in the workspace the agent works in on Telegram, moving an older conversation there", async () => {
    const h = harness();
    const turn = h.conversations.converse(caller, ask("перший"), new AbortController().signal);
    await h.reply(1, "Ок.");
    await turn;
    expect(h.opened[0]!.session.workspace).toBe(h.workspace);
    // The agent now lives in its own workspace (agentSource), as in a deployment where Telegram sessions start there.
    const own = resolve(h.workspace, "..", "smm");
    mkdirSync(own, { recursive: true });
    const canonical = join(own, "AGENT.md");
    writeFileSync(canonical, "Synthetic testing persona.");
    h.config.agents = [{ ...h.config.agents[0]!, canonicalPath: canonical, launcherPath: canonical }];
    h.config.config = { ...h.config.config, workspaces: [{ id: "smm", name: "SMM", access: "private", ownerUserId: 101, path: own,
      agentIds: ["synthetic-agent"], agentSource: true }] };
    const moved = h.conversations.converse(caller, ask("рілс"), new AbortController().signal);
    await h.reply(2, "Ок.");
    await moved;
    expect(h.opened[1]!.session).toMatchObject({ id: h.opened[0]!.session.id, workspace: own, providerSessionId: null });
    expect(h.store.moduleConversations.get("content", "post:1", "synthetic-agent")?.workspace).toBe(own);
    const fresh = h.conversations.converse(caller, ask("дошка", "board:x:1"), new AbortController().signal);
    await h.reply(3, "Ок.");
    await fresh;
    expect(h.opened[2]!.session.workspace).toBe(own);
  });

  it("restores the conversation from the module's history when the engine did not keep it", async () => {
    const h = harness();
    const history = [{ speaker: "Owner", text: "Зроби чернетку з 1 Reel" }, { speaker: "synthetic-agent", text: "Запустив транскрипцію." }];
    h.runtime.open.mockImplementationOnce(async (options: ControlledSessionOptions) => {
      h.opened.push(options);
      return { providerSessionId: `densemble-${options.session.id}`, resumed: false };
    });
    const lost = h.conversations.converse(caller, { ...ask("завис?"), history }, new AbortController().signal);
    await h.reply(1, "Ні, транскрипція йде.");
    await lost;
    const text = (h.sends()[0]!.input as { text: string }).text;
    expect(text).toContain("Earlier messages of this conversation");
    expect(text.indexOf("Owner: Зроби чернетку з 1 Reel")).toBeLessThan(text.indexOf("synthetic-agent: Запустив транскрипцію."));
    expect(text.endsWith("Owner: завис?")).toBe(true);
    // An engine that kept the conversation is never handed it again.
    const kept = h.conversations.converse(caller, { ...ask("а тепер?"), history }, new AbortController().signal);
    await h.reply(2, "Ок.");
    await kept;
    expect((h.sends()[1]!.input as { text: string }).text).toBe("Owner: а тепер?");
  });

  it("reports the turn's steps with module labels while it runs, and only the main agent's", async () => {
    const h = harness();
    const seen: string[][] = [];
    const turn = h.conversations.converse(caller, ask("зроби"), new AbortController().signal,
      (activity) => seen.push(activity.steps.map((step) => `${step.state} ${step.label}`)));
    await until(() => h.sends().length === 1);
    const send = h.sends()[0]!;
    h.opened[0]!.onEvent({ ...send.identity, kind: "activity", call: "a", tool: "WebSearch", phase: "start", input: { query: "свята" } });
    h.opened[0]!.onEvent({ ...send.identity, kind: "activity", call: "a", tool: "", phase: "end", ok: true });
    h.opened[0]!.onEvent({ ...send.identity, runId: "other", kind: "activity", call: "b", tool: "Read", phase: "start" });
    await h.reply(1, "Ок.");
    await turn;
    expect(seen).toEqual([["running Шукаю в інтернеті: «свята»"], ["done Шукаю в інтернеті: «свята»"]]);
  });

  it("keeps only the newest history that fits", () => {
    const history = Array.from({ length: 100 }, (_, index) => ({ speaker: "Owner", text: `${index} ${"x".repeat(500)}` }));
    const text = withHistory("Owner: далі", history);
    expect(text).toContain("Owner: 99 ");
    expect(text).not.toContain("Owner: 0 ");
    expect(text.length).toBeLessThan(26_000);
    expect(withHistory("Owner: привіт", [])).toBe("Owner: привіт");
  });

  it("refuses agents not allowed for the module and invalid input, without running anything", async () => {
    const h = harness();
    const signal = new AbortController().signal;
    await expect(h.conversations.converse({ id: "content", agents: [] }, ask("x"), signal))
      .resolves.toEqual({ ok: false, code: "MODULE_NOT_PERMITTED" });
    await expect(h.conversations.converse(caller, ask("x", "Post 1"), signal)).resolves.toEqual({ ok: false, code: "MODULE_INPUT_INVALID" });
    await expect(h.conversations.converse(caller, { ...ask("x"), speaker: "a\nb" }, signal))
      .resolves.toEqual({ ok: false, code: "MODULE_INPUT_INVALID" });
    await expect(h.conversations.converse(caller, ask("   "), signal)).resolves.toEqual({ ok: false, code: "MODULE_INPUT_INVALID" });
    expect(h.runtime.open).not.toHaveBeenCalled();
  });

  it("refuses permission requests, since nobody in Telegram can answer them", async () => {
    const h = harness();
    const turn = h.conversations.converse(caller, ask("видали файл"), new AbortController().signal);
    await until(() => h.sends().length === 1);
    const send = h.sends()[0]!;
    h.opened[0]!.onEvent({ ...send.identity, kind: "request", requestId: "r1",
      payload: { kind: "permission", action: "shell", parameters: {} } });
    await until(() => h.commands.some((command) => command.kind === "answer"));
    expect(h.commands.find((command) => command.kind === "answer")).toMatchObject({
      requestId: "r1", answer: { kind: "permission", approved: false } });
    h.opened[0]!.onEvent({ ...send.identity, kind: "completed", text: "Не можу: дію відхилено." });
    await expect(turn).resolves.toMatchObject({ ok: true });
  });

  it("stops a turn that runs too long, or when the module stops, and the service shutdown ends the rest", async () => {
    const h = harness({ turnTimeoutMs: 50 });
    await expect(h.conversations.converse(caller, ask("довго"), new AbortController().signal))
      .resolves.toEqual({ ok: false, code: "MODULE_CONVERSATION_TIMEOUT" });
    expect(h.commands.some((command) => command.kind === "stop")).toBe(true);
    expect(h.store.moduleConversations.get("content", "post:1", "synthetic-agent")?.turns).toBe(0);

    const controller = new AbortController();
    const stopped = h.conversations.converse(caller, ask("ще раз"), controller.signal);
    await until(() => h.sends().length === 2);
    controller.abort();
    await expect(stopped).resolves.toEqual({ ok: false, code: "MODULE_CONVERSATION_STOPPED" });

    const pending = h.conversations.converse(caller, ask("третій"), new AbortController().signal);
    await until(() => h.sends().length === 3);
    await h.conversations.shutdown();
    await expect(pending).resolves.toEqual({ ok: false, code: "MODULE_CONVERSATION_STOPPED" });
    await expect(h.conversations.converse(caller, ask("після"), new AbortController().signal))
      .resolves.toEqual({ ok: false, code: "MODULE_CONVERSATION_UNAVAILABLE" });
    expect(h.gate.activeRuns(h.workspace)).toBe(0);
  });

  it("runs one turn per conversation at a time, in order", async () => {
    const h = harness();
    const signal = new AbortController().signal;
    const one = h.conversations.converse(caller, ask("перше"), signal);
    const two = h.conversations.converse(caller, ask("друге"), signal);
    await until(() => h.sends().length === 1);
    await new Promise((done) => setTimeout(done, 20));
    expect(h.sends()).toHaveLength(1);
    await h.reply(1, "1");
    await h.reply(2, "2");
    await expect(one).resolves.toEqual({ ok: true, text: "1" });
    await expect(two).resolves.toEqual({ ok: true, text: "2" });
  });
});

describe("abilities called from a module conversation", () => {
  it("tell only the conversation's own module which conversation the call comes from", async () => {
    const seen: AbilityCall[] = [];
    const host = {
      get: (id: string) => ({ entry: { id, enabled: true, agents: ["synthetic-agent"], settings: {} }, health: { state: "ready" } }),
    } as unknown as ModuleHost;
    const call: AbilityCall = { scope: { ownerId: 101, botId: "synthetic-bot", chatId: -8e15 - 1, topicId: null },
      agentId: "synthetic-agent", userId: 101, owner: true, workspace: "/w", signal: new AbortController().signal };
    const guard = { host, diagnostics: { record: () => undefined }, call: () => call, conversation: { module: "content", key: "post:1" } };
    const ability = (moduleId: string) => ({ moduleId, spec: { name: `${moduleId}_x`, description: "", input: {} as never },
      invoke: async (_args: unknown, received: AbilityCall) => { seen.push(received); return { ok: true as const }; } });
    await invokeGuarded(ability("content") as never, {}, guard);
    await invokeGuarded(ability("social") as never, {}, guard);
    expect(seen[0]!.conversation).toBe("post:1");
    expect(seen[1]!.conversation).toBeUndefined();
  });
});
