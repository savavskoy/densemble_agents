import type { z } from "zod";
import type { WorkspaceGate } from "../application/workspace-gate.js";
import type { Json, Scope } from "../domain.js";
import type { SpeechGate } from "../media/speech-gate.js";
import type { PlatformOs } from "../platform/index.js";
import type { DiagnosticSink } from "../ports.js";
import type { QuietHoursConfig } from "../scheduling/quiet-hours.js";

/** Fixed codes only: health, diagnostics and ability errors never carry paths, content or secrets. */
export const FIXED_CODE = /^[A-Z][A-Z0-9_]{0,95}$/;
export const MODULE_ID = /^[a-z][a-z0-9-]{0,31}$/;

export type ModuleState = "disabled" | "unavailable" | "starting" | "ready" | "failed";

export interface ModuleHealth {
  state: ModuleState;
  code: string;
  /** Optional scalar, e.g. the id of the unavailable dependency. */
  detail?: string;
  since: number;
}

/** A configured module after config load (`modules.<id>`); `settings` is validated by the module. */
export interface ModuleEntry {
  id: string;
  enabled: boolean;
  agents: readonly string[];
  settings: unknown;
  /** External module folder (`modules.<id>.path`), as configured; the host resolves and checks it. */
  path?: string;
  /** Set when the settings came from a legacy location (e.g. top-level `recordings`). */
  movedSettings?: { from: string; to: string };
}

/** Core context a module may read; pure path helpers come from `core-api.ts`. */
export interface CoreOffer {
  speechGate: SpeechGate;
  audio: { ffmpegPath: string; ffprobePath: string; whisperPath: string; vocabulary: readonly string[] };
  /**
   * Voice messages recorded outside Telegram, recognised exactly as Telegram's: one queue, model, language and vocabulary,
   * and ahead of background transcription. `transcribe` works next to `path`, which must sit alone in a folder the module
   * owns and removes; it throws an error with a fixed `MEDIA_*` code. `ready`: the tools and the model are configured.
   */
  voice: { ready(): Promise<boolean>; transcribe(path: string, signal: AbortSignal): Promise<string> };
  /** Owner workspace roots (service workspace + owner's configured workspaces). */
  ownerWorkspaces: readonly string[];
  /** Service-owned paths (code, runtime data/home, config, secrets…) a module folder must not overlap. */
  managedRoots: readonly string[];
  /** Resolves a path relative to the config file's directory, as core settings do. */
  resolveFromConfig(path: string): string;
  /** `runtimeDataPath/tools/`: helper executables the owner updates without a rebuild (`densemble tools …`); may not exist. */
  toolsPath: string;
  quietHours: QuietHoursConfig;
  /** The owner's configured name (`ownerName`); undefined when not set. */
  ownerName?: string | undefined;
  /** Configured workspaces (`workspaces[]`), `path` canonical. */
  workspaces: readonly { id: string; name: string; path: string; ownerUserId: number }[];
  /** Agent runs hold their workspace roots shared; a module may take one root exclusively. */
  gate: Pick<WorkspaceGate, "exclusive" | "activeRuns" | "onRunEnded">;
  /** Fixed text to the owner's coordinator chat; false when no coordinator or not ready yet. */
  notifyOwner(text: string, dedupKey: string): boolean;
  /** Whether `notifyOwner` has a destination at all (a coordinator is configured). */
  canNotifyOwner: boolean;
  /**
   * Fixed text, with the same outbox dedup, to the owner's private chat with `agentId`, one of the module's own
   * `modules.<id>.agents`. False for any other agent, when that agent has no owner private chat, before ready or
   * while stopping; a module falls back to `notifyOwner`.
   */
  notifyOwnerAs(agentId: string, text: string, dedupKey: string): boolean;
  /**
   * Wakes the agent of `scope` with `[Densemble module <id>] <note>` as its own turn (same mechanics as
   * `ModuleChat.wake`), for a chat that is not necessarily the owner's. Allowed only when `scope` is a
   * configured binding whose current session workspace is `root` or links it; otherwise false. A repeated
   * `dedupKey` is a no-op.
   */
  wakeRunChat(scope: Scope, root: string, note: string, dedupKey: string): Promise<boolean>;
  /**
   * Read-only access to this module's own secrets: the keys under `modules.<moduleId>` of the root
   * `secrets.local.json` (the module id is fixed by the host). Undefined for an absent, non-string or empty value, an
   * invalid name or an unreadable file; always undefined in `prepare` and `doctor`. Values never reach diagnostics,
   * state or logs, so a module must not put them there either.
   */
  secrets: { get(name: string): string | undefined };
  /** Registers synced Git roots and secret files for the agent Git guard. */
  protectPaths(paths: { gitRoots: readonly string[]; secretFiles: readonly string[] }): void;
}

export interface ModuleReason { cause: string; fix: string; urgent?: boolean }

/** One doctor line; `detail` is an owner-local name for humans and never logged. */
export interface ModuleCheck { component: string; ready: boolean; code: string; count?: number; detail?: string }

export type PrepareResult<S> = { ok: true; settings: S } | { ok: false; code: string };

export interface AbilitySpec {
  /** `<moduleId>_<verb>`; never `densemble_*`. */
  name: string;
  description: string;
  input: z.ZodObject;
  /** Runs without a permission prompt. */
  readOnly?: boolean;
  /**
   * What people see while the agent calls it, in Ukrainian («Запускаю транскрипцію відео»), or built from its arguments;
   * short, without private paths or secrets. Absent: «Модуль <id>: <verb>».
   */
  activity?: string | ((input: Record<string, unknown>) => string);
}

/** Adds each ability's `activity` label from `labels` (by name); abilities without one keep the generic label. */
export function withActivity(specs: readonly AbilitySpec[], labels: Readonly<Record<string, AbilitySpec["activity"]>>): AbilitySpec[] {
  return specs.map((spec) => {
    const activity = labels[spec.name];
    return activity === undefined ? spec : { ...spec, activity };
  });
}

export interface AbilityCall {
  scope: Scope;
  agentId: string;
  userId: number;
  owner: boolean;
  workspace: string;
  signal: AbortSignal;
  /** The key of this module's own conversation the call comes from (`ModuleAgents.converse`); absent otherwise. */
  conversation?: string;
}

export type AbilityResult =
  | { ok: true; message?: string; [key: string]: Json | undefined }
  | { ok: false; code: string; message: string };

/** One of a module's own conversations, as another module's delivery reaches it. */
export interface ConversationTarget { key: string; agentId: string; workspace: string }

/**
 * What reaches one of this module's own conversations (`ModuleAgents.converse`) from `ModuleChat` of any module: an
 * ability called there gets that conversation's synthetic scope, and its later notes, texts and files come here, so the
 * module shows them where the conversation lives (e.g. the board chat) instead of losing them.
 */
export interface ConversationInbox {
  /** `ModuleChat.wake`: the note (`[Densemble module <id>] …`) as the agent's own turn there; its answer goes into the chat. */
  wake(target: ConversationTarget, note: string): Promise<boolean>;
  /** `ModuleChat.send`: a message in the chat. */
  send(target: ConversationTarget, text: string): Promise<boolean>;
  /** `ModuleChat.sendFile`: a regular file inside `target.workspace`, shown in the chat. */
  sendFile(target: ConversationTarget, path: string, caption?: string): Promise<boolean>;
}

export interface ModuleInstance<P = unknown> {
  /** Public API for dependents (typed in the module's `api.ts`). */
  provides?: P;
  /** Deliveries for this module's own conversations; without it they are refused like any scope without a chat. */
  conversation?: ConversationInbox;
  invoke?(name: string, args: unknown, call: AbilityCall): Promise<AbilityResult>;
  /** One short line for `/status` and the state report. */
  status?(): string | undefined;
  /** Bounded by the host. */
  stop(): Promise<void>;
}

/**
 * Talks back to a chat where one of the module's abilities was invoked (`AbilityCall.scope`). Every call
 * rechecks that the scope is a configured owner binding whose agent is in `modules.<id>.agents`; it returns
 * false before the service is ready, while it stops, or on any refusal (a fixed diagnostic is recorded).
 */
export interface ModuleChat {
  /** Plain text into the chat of `scope` (outbox); a repeated `dedupKey` is a no-op. */
  send(scope: Scope, text: string, dedupKey: string): boolean;
  /**
   * A regular file inside the workspace of the scope's current session, copied (≤ 50 MB) and sent as a
   * Telegram document with an optional caption; a repeated `dedupKey` is a no-op.
   */
  sendFile(scope: Scope, path: string, options: { caption?: string; dedupKey: string }): Promise<boolean>;
  /**
   * Wakes the scope's agent with `[Densemble module <id>] <note>` as a synthetic inbound message: its own turn,
   * queued behind an active run. A repeated `dedupKey` is a no-op.
   */
  wake(scope: Scope, note: string, dedupKey: string): Promise<boolean>;
}

/** Core side of `ModuleChat`; the host adds the calling module. */
export interface ModuleChatCaller { id: string; agents: readonly string[] }
export interface ModuleChatBridge {
  send(caller: ModuleChatCaller, scope: Scope, text: string, dedupKey: string): boolean;
  sendFile(caller: ModuleChatCaller, scope: Scope, path: string, options: { caption?: string; dedupKey: string }): Promise<boolean>;
  wake(caller: ModuleChatCaller, scope: Scope, note: string, dedupKey: string): Promise<boolean>;
}

/** One message to an agent in a module's own conversation, outside Telegram (spec 005 FR-027–FR-031). */
export interface ConverseRequest {
  /** One of `modules.<id>.agents`. */
  agentId: string;
  /** The module's own key, e.g. `post:<id>`: `[a-z0-9][a-z0-9:._-]{0,119}`. Each key keeps its own history. */
  conversation: string;
  /** Up to 32,000 characters. */
  text: string;
  /** Who wrote the message, as the module's own sign-in knows them (one line, up to 120 characters). */
  speaker: string;
  /** Where the agent is talking, in English, e.g. "the chat of a post on the content board" (one line, up to 200). */
  place: string;
  /**
   * Earlier messages of this conversation as the module keeps them, oldest first (up to 200). Handed to the agent only
   * when its engine starts without the conversation's earlier turns (e.g. `persistSessions: false`), so the agent never
   * loses the conversation; the newest that fit in 24,000 characters are kept.
   */
  history?: readonly { speaker: string; text: string }[];
}
export type ConverseResult = { ok: true; text: string } | { ok: false; code: string };
/** What the agent has done so far in a turn (newest step last): short Ukrainian labels of its tool calls. */
export interface ConverseActivity {
  startedAt: number;
  steps: { label: string; state: "running" | "done" | "failed"; startedAt: number; endedAt?: number }[];
}
/** The model of a module conversation (spec 005 FR-032): `current` is what the next turn uses. */
export type ConversationModels =
  | { ok: true; current: string; models: { id: string; name: string }[] }
  | { ok: false; code: string };
export type SetModelResult = { ok: true; model: string } | { ok: false; code: string };

/**
 * Talks to the module's allowed agents in the module's own conversations. Never throws; a refusal or a failed turn is
 * `{ ok: false, code }`: `MODULE_NOT_PERMITTED`, `MODULE_INPUT_INVALID`, `MODULE_CONVERSATION_UNAVAILABLE`,
 * `MODULE_CONVERSATION_TIMEOUT`, `MODULE_CONVERSATION_STOPPED` or an engine code (e.g. `MODEL_UNAVAILABLE`).
 */
export interface ModuleAgents {
  /**
   * One turn: resolves with the agent's answer; turns of one conversation run one at a time. `onActivity` gets the turn's
   * steps each time they change (a tool call starts or ends), for showing what the agent is doing.
   */
  converse(request: ConverseRequest, signal?: AbortSignal, onActivity?: (activity: ConverseActivity) => void): Promise<ConverseResult>;
  /** The model the conversation's next turn uses and the models the agent's engine offers; starts no turn. */
  models(agentId: string, conversation: string): Promise<ConversationModels>;
  /** Sets the conversation's model from its next turn (after a running one); `MODEL_UNAVAILABLE` if not offered. */
  setModel(agentId: string, conversation: string, model: string): Promise<SetModelResult>;
}
/** Core side of `ModuleAgents`; the host adds the calling module. */
export interface ModuleAgentsBridge {
  converse(caller: ModuleChatCaller, request: ConverseRequest, signal: AbortSignal,
    onActivity?: (activity: ConverseActivity) => void): Promise<ConverseResult>;
  models(caller: ModuleChatCaller, agentId: string, conversation: string): Promise<ConversationModels>;
  setModel(caller: ModuleChatCaller, agentId: string, conversation: string, model: string): Promise<SetModelResult>;
}

/** A module's scheduled job as handed to `onDue` / `onMissed` and returned by `list()`. */
export interface ModuleJob { key: string; dueAt: number; payload: Json }

/**
 * Durable one-shot jobs of one module (`ModuleContext.schedule`), kept in the core store and invisible to other
 * modules. A job fires at most once: it is removed before its handler runs, so a crash never repeats it.
 */
export interface ModuleSchedule {
  /** Schedules `payload` for `dueAt` (epoch ms); the same `key` replaces the earlier job. Throws `MODULE_JOB_INVALID`. */
  at(key: string, dueAt: number, payload: Json): void;
  /** True when a job with that key existed. */
  cancel(key: string): boolean;
  list(): ModuleJob[];
  /** Called (polling, about every 15 s, quiet hours do not apply) when a job is due. One handler; a later call replaces it. */
  onDue(handler: (job: ModuleJob) => void | Promise<void>): void;
  /** Called instead of `onDue` for a job found overdue by more than 120 s when the service starts. One handler. */
  onMissed(handler: (job: ModuleJob) => void | Promise<void>): void;
}

export interface ModuleContext<S = unknown> {
  settings: S;
  /** `runtimeDataPath/modules/<id>/`, created 0700. */
  dataPath: string;
  /** Adds the module id as metadata. */
  diagnostics: DiagnosticSink;
  core: CoreOffer;
  /** `provides` of a ready module listed in `requires`; otherwise throws `MODULE_DEPENDENCY_UNAVAILABLE`. */
  require<T>(id: string): T;
  /**
   * `provides` of a module listed in `optionalRequires` when it is ready now; otherwise undefined (never throws, and a
   * missing or failed optional module never makes this module unavailable).
   */
  optional<T>(id: string): T | undefined;
  /** Background work; a rejection marks the module `failed` with the error's fixed `code` or `MODULE_FAILED`. */
  run(task: () => Promise<unknown>): void;
  fail(code: string): void;
  recovered(): void;
  /** Aborted when the host stops the module. */
  signal: AbortSignal;
  chat: ModuleChat;
  schedule: ModuleSchedule;
  agents: ModuleAgents;
}

/** Method syntax keeps any `ModuleDefinition<S, P>` assignable to `ModuleDefinition`. */
export interface ModuleDefinition<S = unknown, P = unknown> {
  /** Equals the folder name. */
  id: string;
  version: string;
  requires?: readonly string[];
  /**
   * Modules this one can use when present: started first when enabled and resolved, read with `ctx.optional(id)`.
   * Never makes this module unavailable, whatever the optional module's state; cycles through them are ignored.
   */
  optionalRequires?: readonly string[];
  /** Operating systems the module works on; absent means every platform Densemble supports. */
  platforms?: readonly PlatformOs[];
  /** Module-owned validation of `modules.<id>.settings` (FR-005). */
  settings: z.ZodType<S>;
  /** Static; names `<id>_<verb>`. */
  abilities?: readonly AbilitySpec[];
  /** `INSTRUCTIONS.md` must exist; implied when `abilities` is not empty. */
  instructions?: boolean;
  /** Ukrainian, user-facing cause and fix per module code. */
  reasons: Readonly<Record<string, ModuleReason>>;
  /** Checks needing core context (paths); may throw an error with a fixed `code`. */
  prepare?(settings: S, core: CoreOffer): PrepareResult<S> | Promise<PrepareResult<S>>;
  /** Only called when the module is enabled and its dependencies are fine; `dataPath` as in `ModuleContext`. */
  doctor?(settings: S, core: CoreOffer, dataPath: string): Promise<ModuleCheck[]>;
  start(context: ModuleContext<S>): Promise<ModuleInstance<P>>;
}

/** Report row per configured module (doctor, `/status`, `densemble_state`, `state.json`). */
export interface ModuleStateReport {
  id: string;
  version?: string;
  enabled: boolean;
  state: ModuleState;
  code: string;
  detail?: string;
  cause?: string;
  fix?: string;
  /** Hard dependencies only; a missing one makes the module `unavailable`. */
  requires: string[];
  /** Absent in snapshots written by an older service. */
  optionalRequires?: string[];
  agents: string[];
  status?: string;
  movedSettings?: { from: string; to: string };
}

/**
 * A module error with a fixed code. Thrown from `start()` with `unavailable: true` it means a missing
 * prerequisite (e.g. a model file): the module becomes `unavailable` instead of `failed`.
 */
export class ModuleError extends Error {
  readonly code: string;
  readonly unavailable: boolean;
  constructor(code: string, options: { unavailable?: boolean } = {}) {
    super(code);
    this.code = code;
    this.unavailable = options.unavailable ?? false;
    this.name = "ModuleError";
  }
}

/** The error's own fixed `code` when it has one, else `fallback`. */
export function errorCode(error: unknown, fallback: string): string {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && FIXED_CODE.test(code) ? code : fallback;
}
