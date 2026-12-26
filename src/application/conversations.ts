import { randomUUID } from "node:crypto";
import { botEngine, linkedWorkspaces, type LoadedConfig } from "../config/index.js";
import type { EngineId, ModelInfo, RequestAnswer, RunIdentity, RuntimeEvent, Scope, Session } from "../domain.js";
import type { ControlledRuntime } from "../agents/contracts.js";
import type { ConversationModels, ConverseActivity, ConverseRequest, ConverseResult, ModuleAgentsBridge, ModuleChatCaller,
  SetModelResult } from "../modules/contract.js";
import type { DiagnosticSink, StateStore } from "../ports.js";
import type { WorkspaceGate } from "./workspace-gate.js";
import { defaultSessionWorkspace } from "./workspace-commands.js";
import { ActivityLog, type AbilityLabel } from "./activity.js";

/** Spec 005 FR-030: a turn longer than this is stopped. */
export const CONVERSATION_TURN_TIMEOUT_MS = 15 * 60_000;
/** Module conversation turns running at once, across all modules; the rest wait in order. */
export const CONVERSATION_CONCURRENCY = 2;
const KEY = /^[a-z0-9][a-z0-9:._-]{0,119}$/;
const MAX_TEXT = 32_000;
const MAX_HISTORY = 200;
const HISTORY_CHARS = 24_000;

export interface ConversationOptions {
  config: LoadedConfig;
  store: StateStore;
  runtime: ControlledRuntime;
  diagnostics: DiagnosticSink;
  gate?: WorkspaceGate;
  /** The models an engine offers, without a session (spec 005 FR-032); absent or throwing: `MODEL_LIST_UNAVAILABLE`. */
  catalog?: (engine: EngineId) => Promise<ModelInfo[]>;
  turnTimeoutMs?: number;
  concurrency?: number;
  /** Module abilities' own step labels (`ModuleHost.activityLabel`). */
  abilityLabel?: AbilityLabel;
}

export interface Conversations extends ModuleAgentsBridge {
  /** Stops running turns and refuses new ones; resolves when every turn has ended. */
  shutdown(): Promise<void>;
}

function line(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max && !/[\r\n]/.test(value);
}

function validHistory(history: unknown): boolean {
  return history === undefined || (Array.isArray(history) && history.length <= MAX_HISTORY &&
    history.every((entry) => line(entry?.speaker, 120) && typeof entry.text === "string" && entry.text.length <= MAX_TEXT));
}

/** The message with the conversation's earlier messages before it, for an engine that started without them. */
export function withHistory(text: string, history: readonly { speaker: string; text: string }[]): string {
  const lines: string[] = [];
  let size = 0;
  for (const entry of [...history].reverse()) {
    const value = entry.text.trim();
    if (!value) continue;
    const next = `${entry.speaker}: ${value}`;
    if (size + next.length > HISTORY_CHARS) break;
    lines.unshift(next);
    size += next.length + 1;
  }
  if (!lines.length) return text;
  return `[Earlier messages of this conversation, oldest first. Your engine did not keep them, so Densemble restores ` +
    `them from the chat; continue the conversation from here.\n${lines.join("\n")}\n]\n\n${text}`;
}

/**
 * Module conversations (spec 005 FR-027–FR-031): turns of the owner's agents outside Telegram, on the same engines.
 * Each (module, key, agent) has its own session and a synthetic scope, so it never shares an engine slot, history or
 * delivery with a Telegram chat. A turn enters the workspace gate, opens the session, sends one message, collects the
 * answer, refuses permission requests, and disconnects.
 */
export function createConversations(options: ConversationOptions): Conversations {
  const { config, store, runtime, diagnostics } = options;
  const chains = new Map<string, Promise<unknown>>();
  const running = new Set<Promise<unknown>>();
  const controllers = new Set<AbortController>();
  const waiting: (() => void)[] = [];
  let active = 0;
  let closing = false;

  async function slot(signal: AbortSignal): Promise<() => void> {
    if (active >= (options.concurrency ?? CONVERSATION_CONCURRENCY)) {
      await new Promise<void>((resolve, reject) => {
        const grant = () => { signal.removeEventListener("abort", cancel); resolve(); };
        const cancel = () => { waiting.splice(waiting.indexOf(grant), 1); reject(new Error("MODULE_CONVERSATION_STOPPED")); };
        waiting.push(grant);
        signal.addEventListener("abort", cancel, { once: true });
      });
    }
    active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active -= 1;
      waiting.shift()?.();
    };
  }

  /** The conversation's engine and model as its next turn uses them; nothing is created. */
  function settings(caller: ModuleChatCaller, agentId: string, conversation: string) {
    if (!caller.agents.includes(agentId)) return { code: "MODULE_NOT_PERMITTED" } as const;
    if (!KEY.test(conversation)) return { code: "MODULE_INPUT_INVALID" } as const;
    const agent = config.agents.find((entry) => entry.id === agentId && entry.userInvocable);
    const bot = config.config.bots.find((entry) => entry.agentId === agentId);
    if (!agent || !bot) return { code: "AGENT_CONFIGURATION_INVALID" } as const;
    const existing = store.moduleConversations.get(caller.id, conversation, agentId);
    const engine = existing?.engine ?? botEngine(config.config, bot.id);
    const model = existing?.model ?? bot.model ?? (engine === "claude-code" ? config.config.claudeCode?.defaultModel
      : engine === "cursor" ? config.config.cursor?.defaultModel : agent.defaultModel);
    if (!model) return { code: engine === "cursor" ? "CURSOR_NOT_CONFIGURED" : "CLAUDE_CODE_NOT_CONFIGURED" } as const;
    return { bot, engine, model, existing };
  }

  /**
   * The workspace the agent works in for the owner, as a new Telegram session of its bot would start (`defaultSessionWorkspace`):
   * an agent defined in its own workspace works there, so module abilities guarded by workspace (e.g. `reels`) behave the same
   * on the board as in Telegram.
   */
  function workspaceOf(botId: string): string {
    return defaultSessionWorkspace({ ...config.config, agents: config.agents },
      { ownerId: config.config.ownerId, botId, chatId: 0, topicId: null });
  }

  function ensure(caller: ModuleChatCaller, agentId: string, conversation: string, engine: EngineId, model: string, workspace: string) {
    return store.moduleConversations.ensure(caller.id, conversation, { agentId, engine, model, workspace });
  }

  async function offered(engine: EngineId): Promise<ModelInfo[] | undefined> {
    try { return await options.catalog?.(engine); }
    catch (error) {
      const code = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code
        : error instanceof Error ? error.message : "UNKNOWN";
      diagnostics.record("MODULE_CONVERSATION_MODELS_FAILED", { engine, code });
      return undefined;
    }
  }

  function prepare(caller: ModuleChatCaller, request: ConverseRequest): { code: string } | { session: Session } {
    if (!caller.agents.includes(request.agentId)) return { code: "MODULE_NOT_PERMITTED" };
    if (!KEY.test(request.conversation) || typeof request.text !== "string" || !request.text.trim() ||
        request.text.length > MAX_TEXT || !line(request.speaker, 120) || !line(request.place, 200) || !validHistory(request.history)) {
      return { code: "MODULE_INPUT_INVALID" };
    }
    const resolved = settings(caller, request.agentId, request.conversation);
    if ("code" in resolved) return { code: resolved.code };
    const { bot, engine, model, existing } = resolved;
    const workspace = workspaceOf(bot.id);
    let record = existing ?? ensure(caller, request.agentId, request.conversation, engine, model, workspace);
    // A conversation started in another workspace (before this rule) moves to the agent's own one.
    if (record.workspace !== workspace && store.moduleConversations.moveWorkspace(record.sessionId, workspace)) {
      record = store.moduleConversations.get(caller.id, request.conversation, request.agentId) ?? record;
    }
    const scope: Scope = { ownerId: config.config.ownerId, botId: bot.id, chatId: record.chatId, topicId: null };
    return { session: {
      id: record.sessionId, conversationId: `module:${caller.id}`, scope, agentId: record.agentId, engine: record.engine,
      workspace: record.workspace, providerSessionId: record.providerSessionId, appliedModel: record.model,
      pendingModel: null, generation: record.turns + 1, createdAt: record.createdAt, updatedAt: record.updatedAt,
    } };
  }

  async function turn(caller: ModuleChatCaller, request: ConverseRequest, session: Session, firstTurn: boolean,
    signal: AbortSignal, onActivity?: (activity: ConverseActivity) => void): Promise<ConverseResult> {
    const log = new ActivityLog({ ability: options.abilityLabel });
    const identity: RunIdentity = { scope: session.scope, sessionId: session.id, runId: randomUUID(), generation: session.generation };
    const controller = new AbortController();
    controllers.add(controller);
    const stop = () => controller.abort();
    signal.addEventListener("abort", stop, { once: true });
    let settle!: (result: ConverseResult) => void;
    const settled = new Promise<ConverseResult>((resolve) => { settle = resolve; });
    const answer = (requestId: string, value: RequestAnswer) => {
      void runtime.execute({ kind: "answer", identity, requestId, answer: value })
        .catch(() => diagnostics.record("MODULE_CONVERSATION_ANSWER_FAILED", { module: caller.id }));
    };
    const onEvent = (event: RuntimeEvent) => {
      if (event.runId !== identity.runId || event.sessionId !== identity.sessionId) return;
      if (event.kind === "completed") settle({ ok: true, text: event.text });
      else if (event.kind === "failed") settle({ ok: false, code: event.code });
      else if (event.kind === "stopped") settle({ ok: false, code: "MODULE_CONVERSATION_STOPPED" });
      else if (event.kind === "activity" && onActivity && log.apply(event)) {
        try { onActivity(log.snapshot()); } catch { diagnostics.record("MODULE_CONVERSATION_ACTIVITY_FAILED", { module: caller.id }); }
      }
      else if (event.kind === "request") {
        // Nobody in Telegram can answer here (FR-028): permissions are refused, questions get no answers.
        answer(event.requestId, event.payload.kind === "permission"
          ? { kind: "permission", approved: false } : { kind: "question", answers: {} });
      }
    };
    controller.signal.addEventListener("abort", () => settle({ ok: false, code: "MODULE_CONVERSATION_STOPPED" }), { once: true });
    const timer = setTimeout(() => settle({ ok: false, code: "MODULE_CONVERSATION_TIMEOUT" }),
      options.turnTimeoutMs ?? CONVERSATION_TURN_TIMEOUT_MS);
    let release: (() => void) | undefined;
    let entered = false;
    let opened = false;
    try {
      release = await slot(controller.signal);
      if (options.gate) {
        await options.gate.enterRun({ runId: identity.runId, scope: session.scope, agentId: session.agentId,
          agentName: session.agentId, requester: request.speaker, proactive: false,
          roots: [session.workspace, ...linkedWorkspaces(config.config, session.workspace).map((entry) => entry.path)],
          startedAt: Date.now() }, controller.signal);
        entered = true;
      }
      controller.signal.throwIfAborted();
      opened = true;
      const result = await runtime.open({ session, onEvent, signal: controller.signal, emptyHistory: firstTurn,
        conversation: { module: caller.id, key: request.conversation, place: request.place } });
      if (!store.moduleConversations.setProviderSessionId(session.id, result.providerSessionId)) {
        return { ok: false, code: "SESSION_PROVIDER_CONFLICT" };
      }
      controller.signal.throwIfAborted();
      const message = `${request.speaker}: ${request.text}`;
      await runtime.execute({ kind: "send", identity, input: {
        text: result.resumed === false && request.history?.length ? withHistory(message, request.history) : message,
        images: [], attachmentIds: [], notices: [] } });
      const outcome = await settled;
      if (outcome.ok) store.moduleConversations.turned(session.id);
      else if (outcome.code === "MODULE_CONVERSATION_TIMEOUT" || outcome.code === "MODULE_CONVERSATION_STOPPED") {
        await runtime.execute({ kind: "stop", identity }).catch(() => undefined);
      }
      return outcome;
    } catch (error) {
      if (controller.signal.aborted) return { ok: false, code: "MODULE_CONVERSATION_STOPPED" };
      const code = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "MODULE_CONVERSATION_FAILED";
      diagnostics.record("MODULE_CONVERSATION_FAILED", { module: caller.id, code });
      return { ok: false, code };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      controllers.delete(controller);
      if (opened) await runtime.disconnect(session.scope, session.id).catch(() => diagnostics.record("MODULE_CONVERSATION_RELEASE_FAILED"));
      if (entered) options.gate?.exitRun(identity.runId);
      release?.();
    }
  }

  /** Runs `task` after the conversation's earlier turns and model changes, so a change never lands mid-turn. */
  async function serial<T>(caller: ModuleChatCaller, conversation: string, agentId: string, task: () => Promise<T>): Promise<T> {
    const chainKey = JSON.stringify([caller.id, conversation, agentId]);
    const work = (chains.get(chainKey) ?? Promise.resolve()).catch(() => undefined).then(task);
    chains.set(chainKey, work);
    running.add(work);
    try { return await work; }
    finally {
      running.delete(work);
      if (chains.get(chainKey) === work) chains.delete(chainKey);
    }
  }

  return {
    async models(caller, agentId, conversation): Promise<ConversationModels> {
      if (closing) return { ok: false, code: "MODULE_CONVERSATION_UNAVAILABLE" };
      const resolved = settings(caller, agentId, conversation);
      if ("code" in resolved) return { ok: false, code: resolved.code };
      const models = await offered(resolved.engine);
      if (!models) return { ok: false, code: "MODEL_LIST_UNAVAILABLE" };
      return { ok: true, current: resolved.model, models: models.map((model) => ({ id: model.id, name: model.name })) };
    },
    async setModel(caller, agentId, conversation, model): Promise<SetModelResult> {
      if (closing) return { ok: false, code: "MODULE_CONVERSATION_UNAVAILABLE" };
      if (!line(model, 200)) return { ok: false, code: "MODULE_INPUT_INVALID" };
      const first = settings(caller, agentId, conversation);
      if ("code" in first) return { ok: false, code: first.code };
      const models = await offered(first.engine);
      if (!models) return { ok: false, code: "MODEL_LIST_UNAVAILABLE" };
      if (!models.some((entry) => entry.id === model)) return { ok: false, code: "MODEL_UNAVAILABLE" };
      return serial(caller, conversation, agentId, async (): Promise<SetModelResult> => {
        if (closing) return { ok: false, code: "MODULE_CONVERSATION_UNAVAILABLE" };
        const resolved = settings(caller, agentId, conversation);
        if ("code" in resolved) return { ok: false, code: resolved.code };
        const record = resolved.existing ?? ensure(caller, agentId, conversation, resolved.engine, model, workspaceOf(resolved.bot.id));
        if (record.model !== model) store.moduleConversations.setModel(record.sessionId, model);
        return { ok: true, model };
      });
    },
    async converse(caller, request, signal, onActivity) {
      if (closing || signal.aborted) return { ok: false, code: "MODULE_CONVERSATION_UNAVAILABLE" };
      return serial(caller, request.conversation, request.agentId, async (): Promise<ConverseResult> => {
        if (closing || signal.aborted) return { ok: false, code: "MODULE_CONVERSATION_STOPPED" };
        let prepared: ReturnType<typeof prepare>;
        try { prepared = prepare(caller, request); }
        catch {
          diagnostics.record("MODULE_CONVERSATION_FAILED", { module: caller.id });
          return { ok: false, code: "MODULE_CONVERSATION_UNAVAILABLE" };
        }
        if ("code" in prepared) return { ok: false, code: prepared.code };
        return turn(caller, request, prepared.session, prepared.session.generation === 1, signal, onActivity);
      });
    },
    async shutdown() {
      closing = true;
      for (const controller of controllers) controller.abort();
      await Promise.allSettled([...running]);
    },
  };
}
