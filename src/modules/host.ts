import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertDisjoint, checkedPath } from "../config/paths.js";
import type { Scope } from "../domain.js";
import type { DiagnosticSink, ModuleJobStore } from "../ports.js";
import {
  errorCode, FIXED_CODE, MODULE_ID, ModuleError,
  type AbilityCall, type AbilityResult, type AbilitySpec, type CoreOffer, type ModuleAgents, type ModuleAgentsBridge,
  type ConversationInbox, type ConversationTarget, type ModuleChat, type ModuleChatBridge,
  type ModuleContext, type ModuleDefinition, type ModuleJob, type ModuleSchedule,
  type ModuleEntry, type ModuleHealth, type ModuleInstance, type ModuleReason, type ModuleState, type ModuleStateReport,
} from "./contract.js";
import { loadModule, type ModuleLoader } from "./loader.js";
import { moduleCore } from "./offer.js";
import { currentPlatform, type PlatformOs } from "../platform/index.js";

/** Core ability names live in this namespace; modules may not use it. */
const CORE_PREFIX = "densemble_";
const CORE_ABILITIES = new Set(["densemble_state"]);
/** Short enough for `mcp__densemble__<name>` within engine tool-name limits. */
const ABILITY_NAME = /^[a-z][a-z0-9_-]{0,47}$/;
/** A job overdue by more than this when the service starts goes to `onMissed` instead of `onDue`. */
export const MODULE_JOB_GRACE_MS = 120_000;
/** Same cadence as the proactive scheduler's neighbours; jobs are polled, not timed. */
export const MODULE_JOB_POLL_MS = 15_000;
/** A job handler that has not settled by then is abandoned (it keeps running; its job is already gone). */
export const MODULE_JOB_HANDLER_TIMEOUT_MS = 60_000;
const JOB_KEY_MAX = 200;
const JOB_PAYLOAD_MAX = 64 * 1024;
type JobHandler = (job: ModuleJob) => void | Promise<void>;

export interface HostAbility {
  moduleId: string;
  spec: AbilitySpec;
  /** Never throws: module errors become `{ ok: false, code: "MODULE_FAILED" }`. */
  invoke(args: unknown, call: AbilityCall): Promise<AbilityResult>;
}

export interface ModuleView {
  entry: ModuleEntry;
  definition?: ModuleDefinition;
  /** `INSTRUCTIONS.md`, read once at resolve. */
  instructions?: string;
  health: ModuleHealth;
}

export interface ModuleHostOptions {
  entries: readonly ModuleEntry[];
  loader?: ModuleLoader;
  core: CoreOffer;
  runtimeDataPath: string;
  diagnostics: DiagnosticSink;
  /** Returns a module's `INSTRUCTIONS.md` (in `path` for an external module), undefined when missing or unreadable. */
  readInstructions?: (id: string, path?: string) => Promise<string | undefined>;
  /** Late-bound chat bridge: undefined until the application is ready and once the service stops. */
  chat?: () => ModuleChatBridge | undefined;
  /** Late-bound module conversations: undefined until the application is ready and once the service stops. */
  agents?: () => ModuleAgentsBridge | undefined;
  /** The module conversation behind a synthetic scope (`ModuleConversationStore.byChatId`); late-bound like `agents`. */
  conversationOf?: (scope: Scope) => { moduleId: string; key: string; agentId: string; workspace: string } | null | undefined;
  /** Late-bound store of module jobs (`ctx.schedule`); undefined where there is no state store (doctor). */
  jobs?: () => ModuleJobStore | undefined;
  jobPollIntervalMs?: number;
  jobGraceMs?: number;
  jobHandlerTimeoutMs?: number;
  stopTimeoutMs?: number;
  now?: () => number;
  /** The operating system modules are checked against; defaults to the running one. */
  os?: PlatformOs;
}

export interface ModuleHost {
  /** Loads and validates every enabled module without starting it; idempotent. */
  resolve(): Promise<void>;
  /** Abilities of enabled modules that passed `resolve()` (engines fix their tool sets early). */
  declaredAbilityNames(): string[];
  /** Starts resolved modules in dependency order; a module failure never rejects. */
  start(): Promise<void>;
  /** Reverse start order, each bounded; `incomplete` lists modules that failed or timed out. Never rejects. */
  stop(): Promise<{ incomplete: string[] }>;
  health(id: string): ModuleHealth | undefined;
  /** One row per configured module, in config order. */
  report(): ModuleStateReport[];
  /** Health transitions; returns an unsubscribe function. */
  onChange(listener: (id: string, health: ModuleHealth) => void): () => void;
  /** Abilities of ready modules. */
  abilities(): HostAbility[];
  /** The label people see while an agent calls this ability (`AbilitySpec.activity`); undefined for other tools. */
  activityLabel(name: string, input: Record<string, unknown>): string | undefined;
  get(id: string): ModuleView | undefined;
}

interface Slot {
  entry: ModuleEntry;
  definition?: ModuleDefinition;
  /** Resolved folder of an external module (`modules.<id>.path`). */
  path?: string;
  settings?: unknown;
  instructions?: string;
  health: ModuleHealth;
  instance?: ModuleInstance;
  controller?: AbortController;
  jobHandlers: { due?: JobHandler; missed?: JobHandler };
}

/** User-facing (Ukrainian) cause and fix for host codes; module codes come from the module's `reasons`. */
const HOST_REASONS: Readonly<Record<string, (id: string, detail?: string) => ModuleReason>> = {
  MODULE_DISABLED: (id) => ({ cause: "Модуль вимкнено в config.local.json.",
    fix: `Увімкніть modules.${id}.enabled і виконайте make restart.` }),
  MODULE_UNKNOWN: (id) => ({ cause: `Densemble не знайшов модуля «${id}» у src/modules/${id}.`,
    fix: `Перевірте назву modules.${id} у config.local.json або приберіть цей запис, потім виконайте make restart.` }),
  MODULE_PLATFORM_UNSUPPORTED: (id) => ({ cause: "Модуль поки не працює на цій платформі (зокрема в Docker); решта Densemble працює.",
    fix: `Вимкніть modules.${id} у config.local.json або запустіть Densemble нативно на Mac, потім перезапустіть сервіс.` }),
  MODULE_PATH_INVALID: (id) => ({ cause: "Папка зовнішнього модуля відсутня, збирається не там, де очікується, перетинається зі службовими теками Densemble або не містить коректного модуля.",
    fix: `Перевірте modules.${id}.path у config.local.json (потрібна зібрана тека з dist/index.js), зберіть модуль і виконайте make restart.` }),
  MODULE_SETTINGS_INVALID: (id) => ({ cause: "Налаштування модуля некоректні.",
    fix: `Виправте modules.${id}.settings за README модуля і виконайте make restart.` }),
  MODULE_DEPENDENCY_UNAVAILABLE: (_id, dependency) => ({
    cause: `Модуль потребує модуля «${dependency ?? "?"}», а той відсутній, вимкнений або не працює.`,
    fix: `Увімкніть і налаштуйте modules.${dependency ?? "?"}, потім виконайте make restart.` }),
  MODULE_DEPENDENCY_CYCLE: () => ({ cause: "Модулі залежать один від одного по колу.",
    fix: "Вимкніть один із цих модулів і виконайте make restart; залежність має виправити розробник модуля." }),
  MODULE_ABILITY_DUPLICATE: () => ({ cause: "Інший модуль або ядро вже має можливість із такою самою назвою.",
    fix: "Вимкніть один із модулів-конфліктів і виконайте make restart; назву має виправити розробник модуля." }),
  MODULE_ABILITY_INVALID: (id) => ({ cause: `Назва можливості модуля не має вигляду ${id}_<дія>.`,
    fix: "Вимкніть модуль і виконайте make restart; назву має виправити розробник модуля." }),
  MODULE_INSTRUCTIONS_MISSING: (id) => ({ cause: "У модуля немає інструкцій для агентів (INSTRUCTIONS.md).",
    fix: `Додайте src/modules/${id}/INSTRUCTIONS.md або вимкніть модуль, потім виконайте make restart.` }),
  MODULE_START_FAILED: () => ({ cause: "Модуль не зміг запуститися.",
    fix: "Перегляньте журнал сервісу (коди MODULE_*), усуньте причину і виконайте make restart." }),
  MODULE_FAILED: () => ({ cause: "Фонова робота модуля аварійно зупинилася; решта Densemble працює.",
    fix: "Перегляньте журнал сервісу, усуньте причину і виконайте make restart." }),
};

/** Reads `src/modules/<id>/INSTRUCTIONS.md` under the code root (the same root from `src/` and `dist/`), or `<path>/INSTRUCTIONS.md` of an external module. */
export function instructionsReader(codeRoot = fileURLToPath(new URL("../../", import.meta.url))): (id: string, path?: string) => Promise<string | undefined> {
  return async (id, path) => {
    if (!MODULE_ID.test(id)) return undefined;
    try {
      const text = await readFile(path === undefined ? join(codeRoot, "src", "modules", id, "INSTRUCTIONS.md") : join(path, "INSTRUCTIONS.md"), "utf8");
      return text.trim() ? text : undefined;
    } catch { return undefined; }
  };
}

/**
 * Module host: resolve (load, validate, order) → start in dependency order → health → reverse bounded stop.
 * A dependent of a module that leaves `ready` becomes `unavailable` and stays so until the next restart,
 * even if its dependency recovers.
 */
export function createModuleHost(options: ModuleHostOptions): ModuleHost {
  const loader = options.loader ?? loadModule;
  const readInstructions = options.readInstructions ?? instructionsReader();
  const stopTimeoutMs = options.stopTimeoutMs ?? 10_000;
  const os = options.os ?? currentPlatform().os;
  const now = options.now ?? Date.now;
  const sink = options.diagnostics;
  const listeners = new Set<(id: string, health: ModuleHealth) => void>();
  const slots = new Map<string, Slot>();
  for (const entry of options.entries) {
    if (!slots.has(entry.id)) {
      slots.set(entry.id, { entry, health: { state: "starting", code: "MODULE_STARTING", since: now() }, jobHandlers: {} });
    }
  }
  const startOrder: Slot[] = [];
  const started: Slot[] = [];
  let resolving: Promise<void> | undefined;
  let starting: Promise<void> | undefined;
  let stopping: Promise<{ incomplete: string[] }> | undefined;
  let resolved = false;
  let jobTimer: NodeJS.Timeout | undefined;
  let jobTick: Promise<void> | undefined;

  const requires = (slot: Slot): readonly string[] => slot.definition?.requires ?? [];
  const optionalRequires = (slot: Slot): readonly string[] => slot.definition?.optionalRequires ?? [];
  const pending = (slot: Slot) => slot.health.state === "starting";

  function set(slot: Slot, state: ModuleState, code: string, detail?: string): void {
    const current = slot.health;
    if (current.state === state && current.code === code && current.detail === detail) return;
    slot.health = { state, code, ...(detail === undefined ? {} : { detail }), since: now() };
    sink.record(code, { module: slot.entry.id, state });
    for (const listener of listeners) {
      try { listener(slot.entry.id, slot.health); } catch { /* An observer must not break module health. */ }
    }
    // A required module leaving ready takes its dependents down with it (they stay down until restart).
    if (resolved && state !== "ready" && state !== "starting") {
      for (const dependent of slots.values()) {
        if (requires(dependent).includes(slot.entry.id) && ["starting", "ready", "failed"].includes(dependent.health.state)) {
          set(dependent, "unavailable", "MODULE_DEPENDENCY_UNAVAILABLE", slot.entry.id);
        }
      }
    }
  }

  function fail(slot: Slot, code: string): void {
    if (stopping || !["starting", "ready", "failed"].includes(slot.health.state)) return;
    set(slot, "failed", FIXED_CODE.test(code) ? code : "MODULE_FAILED");
  }

  async function resolveAll(): Promise<void> {
    const loaded: Slot[] = [];
    for (const slot of slots.values()) {
      if (!slot.entry.enabled) { set(slot, "disabled", "MODULE_DISABLED"); continue; }
      let definition: ModuleDefinition | undefined;
      if (slot.entry.path !== undefined) {
        const path = externalPath(slot.entry.path);
        if (path === undefined) { set(slot, "unavailable", "MODULE_PATH_INVALID"); continue; }
        slot.path = path;
      }
      try { definition = await loader(slot.entry.id, slot.path); } catch { definition = undefined; }
      if (definition?.id !== slot.entry.id) {
        set(slot, "unavailable", slot.path === undefined ? "MODULE_UNKNOWN" : "MODULE_PATH_INVALID");
        continue;
      }
      if (definition.platforms && !definition.platforms.includes(os)) {
        set(slot, "unavailable", "MODULE_PLATFORM_UNSUPPORTED"); continue;
      }
      slot.definition = definition;
      loaded.push(slot);
    }
    checkAbilities(loaded);
    for (const slot of loaded) {
      if (pending(slot)) await checkInstructions(slot);
      if (pending(slot)) await prepareSettings(slot);
    }
    orderByDependencies(loaded);
    resolved = true;
  }

  /** The canonical module folder, or undefined when it is missing, not a directory, a symlink path or overlaps a service-owned root or any workspace. */
  function externalPath(configured: string): string | undefined {
    try {
      const path = checkedPath(options.core.resolveFromConfig(configured), "directory");
      for (const root of options.core.managedRoots) assertDisjoint(root, path);
      // Agents write in workspaces: a module folder there would let an agent edit code that runs at the next restart.
      for (const root of [...options.core.ownerWorkspaces, ...options.core.workspaces.map((workspace) => workspace.path)]) {
        assertDisjoint(root, path);
      }
      return path;
    } catch { return undefined; }
  }

  /** Duplicates first (across modules and core), then the `<id>_` naming rule. */
  function checkAbilities(loaded: Slot[]): void {
    const owners = new Map<string, Set<Slot>>();
    for (const slot of loaded) {
      for (const spec of slot.definition?.abilities ?? []) {
        const holders = owners.get(spec.name) ?? new Set<Slot>();
        holders.add(slot);
        owners.set(spec.name, holders);
      }
    }
    for (const slot of loaded) {
      const names = (slot.definition?.abilities ?? []).map((spec) => spec.name);
      if (new Set(names).size !== names.length ||
          names.some((name) => CORE_ABILITIES.has(name) || (owners.get(name)?.size ?? 0) > 1)) {
        set(slot, "unavailable", "MODULE_ABILITY_DUPLICATE");
      } else if (names.some((name) => !ABILITY_NAME.test(name) || !name.startsWith(`${slot.entry.id}_`) || name.startsWith(CORE_PREFIX))) {
        set(slot, "unavailable", "MODULE_ABILITY_INVALID");
      }
    }
  }

  async function checkInstructions(slot: Slot): Promise<void> {
    const definition = slot.definition;
    if (!definition || (!definition.instructions && !definition.abilities?.length)) return;
    let text: string | undefined;
    try { text = await readInstructions(slot.entry.id, slot.path); } catch { text = undefined; }
    if (text === undefined) set(slot, "unavailable", "MODULE_INSTRUCTIONS_MISSING");
    else slot.instructions = text;
  }

  /** Module schema, then `prepare()`; no setting values reach diagnostics. */
  async function prepareSettings(slot: Slot): Promise<void> {
    const definition = slot.definition;
    if (!definition) return;
    let settings: unknown;
    try {
      const parsed = definition.settings.safeParse(slot.entry.settings);
      if (!parsed.success) {
        sink.record("MODULE_SETTINGS_ISSUES", { module: slot.entry.id, count: parsed.error.issues.length });
        set(slot, "unavailable", "MODULE_SETTINGS_INVALID");
        return;
      }
      settings = parsed.data;
    } catch { set(slot, "unavailable", "MODULE_SETTINGS_INVALID"); return; }
    if (definition.prepare) {
      try {
        const result: unknown = await definition.prepare(settings, options.core);
        const outcome = typeof result === "object" && result !== null ? result as { ok?: unknown; settings?: unknown; code?: unknown } : {};
        if (outcome.ok !== true) {
          set(slot, "unavailable", errorCode(outcome, "MODULE_SETTINGS_INVALID"));
          return;
        }
        settings = outcome.settings;
      } catch (error) {
        set(slot, "unavailable", errorCode(error, "MODULE_SETTINGS_INVALID"));
        return;
      }
    }
    slot.settings = settings;
  }

  /** Cycles make every member unavailable; the rest is ordered so dependencies start first. */
  function orderByDependencies(loaded: Slot[]): void {
    const color = new Map<Slot, "open" | "done">();
    const stack: Slot[] = [];
    const cyclic = new Set<Slot>();
    const walk = (slot: Slot): void => {
      color.set(slot, "open");
      stack.push(slot);
      for (const id of requires(slot)) {
        const next = slots.get(id);
        if (!next?.definition) continue;
        const seen = color.get(next);
        if (seen === "open") for (const member of stack.slice(stack.indexOf(next))) cyclic.add(member);
        else if (!seen) walk(next);
      }
      stack.pop();
      color.set(slot, "done");
    };
    for (const slot of loaded) if (!color.has(slot)) walk(slot);
    for (const slot of cyclic) if (pending(slot)) set(slot, "unavailable", "MODULE_DEPENDENCY_CYCLE");

    // Start-order edges: every hard edge, then each optional edge unless it would close a cycle with the edges
    // already accepted (so an optional edge never overrides a hard one and never marks a module unavailable).
    const edges = new Map<Slot, Slot[]>(loaded.map((slot) => [slot, []]));
    const reaches = (from: Slot, target: Slot, seen = new Set<Slot>()): boolean => {
      if (from === target) return true;
      if (seen.has(from)) return false;
      seen.add(from);
      return (edges.get(from) ?? []).some((next) => reaches(next, target, seen));
    };
    for (const slot of loaded) {
      for (const id of requires(slot)) {
        const next = slots.get(id);
        if (next?.definition) edges.get(slot)!.push(next);
      }
    }
    for (const slot of loaded) {
      for (const id of optionalRequires(slot)) {
        const next = slots.get(id);
        if (next?.definition && next !== slot && !reaches(next, slot)) edges.get(slot)!.push(next);
      }
    }
    const visited = new Set<Slot>();
    const visit = (slot: Slot): void => {
      if (visited.has(slot)) return;
      visited.add(slot);
      for (const next of edges.get(slot) ?? []) visit(next);
      if (!pending(slot)) return;
      const missing = requires(slot).find((id) => {
        const dependency = slots.get(id);
        return !dependency || !pending(dependency);
      });
      if (missing !== undefined) set(slot, "unavailable", "MODULE_DEPENDENCY_UNAVAILABLE", missing);
      else startOrder.push(slot);
    };
    for (const slot of loaded) visit(slot);
  }

  async function startAll(): Promise<void> {
    await resolve();
    for (const slot of startOrder) {
      if (stopping) return;
      if (!pending(slot)) continue;
      const missing = requires(slot).find((id) => slots.get(id)?.health.state !== "ready");
      if (missing !== undefined) { set(slot, "unavailable", "MODULE_DEPENDENCY_UNAVAILABLE", missing); continue; }
      await startOne(slot);
    }
    startJobs();
  }

  /** Dedup keys of deliveries into module conversations (`<module>:<dedupKey>`), newest last. */
  const delivered = new Set<string>();
  /**
   * A delivery whose scope is one of a module's own conversations goes to that module's `conversation` inbox, when the
   * conversation's agent is one of the caller's; undefined for any other scope (it goes to Telegram).
   */
  function inboxFor(caller: { id: string; agents: readonly string[] }, scope: Scope):
    { inbox: ConversationInbox; target: ConversationTarget } | null | undefined {
    if (scope.chatId >= 0) return undefined;
    let found;
    try { found = options.conversationOf?.(scope); } catch { found = undefined; }
    if (!found) return undefined;
    const owner = slots.get(found.moduleId);
    const inbox = owner?.health.state === "ready" ? owner.instance?.conversation : undefined;
    if (!inbox || !caller.agents.includes(found.agentId)) {
      sink.record("MODULE_CHAT_REFUSED", { module: caller.id });
      return null;
    }
    return { inbox, target: { key: found.key, agentId: found.agentId, workspace: found.workspace } };
  }
  /** True when this key was delivered already; otherwise remembers it (the newest 2,000). */
  function seen(caller: { id: string }, dedupKey: string): boolean {
    const key = `${caller.id}:${dedupKey}`;
    if (delivered.has(key)) return true;
    delivered.add(key);
    if (delivered.size > 2_000) delivered.delete(delivered.values().next().value!);
    return false;
  }

  /** `ModuleChat` of one module: false without a bridge, after its stop, or when the bridge throws. */
  function moduleChat(slot: Slot, signal: AbortSignal): ModuleChat {
    const caller = { id: slot.entry.id, agents: slot.entry.agents };
    const bridge = () => signal.aborted || stopping ? undefined : options.chat?.();
    const failed = () => { sink.record("MODULE_CHAT_FAILED", { module: caller.id }); return false; };
    /** Delivers into a module conversation; undefined when the scope is not one. */
    function toConversation(scope: Scope, dedupKey: string, deliver: (inbox: ConversationInbox, target: ConversationTarget) => Promise<boolean>):
      Promise<boolean> | undefined {
      const routed = inboxFor(caller, scope);
      if (routed === undefined) return undefined;
      if (routed === null || signal.aborted || stopping || !dedupKey.trim()) return Promise.resolve(false);
      if (seen(caller, dedupKey)) return Promise.resolve(true);
      return deliver(routed.inbox, routed.target).catch(failed);
    }
    return {
      send(scope, text, dedupKey) {
        // Texts are fire-and-forget, as on Telegram's outbox: refused only when the conversation is out of reach.
        if (inboxFor(caller, scope) === null) return false;
        if (toConversation(scope, dedupKey, (inbox, target) => inbox.send(target, text))) return true;
        const target = bridge();
        if (!target) return false;
        try { return target.send(caller, scope, text, dedupKey); } catch { return failed(); }
      },
      async sendFile(scope, path, sendOptions) {
        const routed = toConversation(scope, sendOptions.dedupKey, (inbox, target) => inbox.sendFile(target, path, sendOptions.caption));
        if (routed) return routed;
        const target = bridge();
        if (!target) return false;
        try { return await target.sendFile(caller, scope, path, sendOptions); } catch { return failed(); }
      },
      async wake(scope, note, dedupKey) {
        const routed = toConversation(scope, dedupKey, (inbox, target) => inbox.wake(target, `[Densemble module ${caller.id}] ${note}`));
        if (routed) return routed;
        const target = bridge();
        if (!target) return false;
        try { return await target.wake(caller, scope, note, dedupKey); } catch { return failed(); }
      },
    };
  }

  /** `ModuleAgents` of one module: a turn stops with the module, and nothing runs without a bridge or after its stop. */
  function moduleAgents(slot: Slot, signal: AbortSignal): ModuleAgents {
    const caller = { id: slot.entry.id, agents: slot.entry.agents };
    return {
      async converse(request, turnSignal, onActivity) {
        const target = signal.aborted || stopping ? undefined : options.agents?.();
        if (!target) return { ok: false, code: "MODULE_CONVERSATION_UNAVAILABLE" };
        try { return await target.converse(caller, request, turnSignal ? AbortSignal.any([signal, turnSignal]) : signal, onActivity); }
        catch {
          sink.record("MODULE_CONVERSATION_FAILED", { module: caller.id });
          return { ok: false, code: "MODULE_CONVERSATION_UNAVAILABLE" };
        }
      },
      async models(agentId, conversation) {
        const target = signal.aborted || stopping ? undefined : options.agents?.();
        if (!target) return { ok: false, code: "MODULE_CONVERSATION_UNAVAILABLE" };
        try { return await target.models(caller, agentId, conversation); }
        catch {
          sink.record("MODULE_CONVERSATION_FAILED", { module: caller.id });
          return { ok: false, code: "MODULE_CONVERSATION_UNAVAILABLE" };
        }
      },
      async setModel(agentId, conversation, model) {
        const target = signal.aborted || stopping ? undefined : options.agents?.();
        if (!target) return { ok: false, code: "MODULE_CONVERSATION_UNAVAILABLE" };
        try { return await target.setModel(caller, agentId, conversation, model); }
        catch {
          sink.record("MODULE_CONVERSATION_FAILED", { module: caller.id });
          return { ok: false, code: "MODULE_CONVERSATION_UNAVAILABLE" };
        }
      },
    };
  }

  /** `ModuleSchedule` of one module over the core store; after the module stops it does nothing. */
  function moduleSchedule(slot: Slot, signal: AbortSignal): ModuleSchedule {
    const id = slot.entry.id;
    const store = () => signal.aborted ? undefined : options.jobs?.();
    return {
      at(key, dueAt, payload) {
        const target = store();
        if (signal.aborted) return;
        if (!target) throw new ModuleError("MODULE_SCHEDULER_UNAVAILABLE");
        let text: string | undefined;
        try { text = JSON.stringify(payload); } catch { text = undefined; }
        if (typeof key !== "string" || !key || key.length > JOB_KEY_MAX || !Number.isSafeInteger(dueAt) || dueAt < 0 ||
            text === undefined || text.length > JOB_PAYLOAD_MAX) throw new ModuleError("MODULE_JOB_INVALID");
        target.put(id, key, dueAt, JSON.parse(text) as ModuleJob["payload"], now());
      },
      cancel(key) { return store()?.cancel(id, key) ?? false; },
      list() { return (store()?.list(id) ?? []).map(({ key, dueAt, payload }) => ({ key, dueAt, payload })); },
      onDue(handler) { slot.jobHandlers.due = handler; },
      onMissed(handler) { slot.jobHandlers.missed = handler; },
    };
  }

  /** One poll: every ready module's due jobs are taken (removed) first, then handed to its handler. */
  async function pollJobs(startup: boolean): Promise<void> {
    const store = options.jobs?.();
    if (!store) return;
    const grace = options.jobGraceMs ?? MODULE_JOB_GRACE_MS;
    for (const slot of started) {
      const id = slot.entry.id;
      const due = slot.jobHandlers.due;
      if (stopping || slot.controller?.signal.aborted || slot.health.state !== "ready" || !due) continue;
      let jobs: ReturnType<ModuleJobStore["takeDue"]>;
      const timestamp = now();
      try { jobs = store.takeDue(id, timestamp); } catch { sink.record("MODULE_JOB_STORE_FAILED", { module: id }); continue; }
      let dropped = 0;
      for (const [index, job] of jobs.entries()) {
        if (stopping || slot.controller?.signal.aborted) {
          // Stopped mid-batch: keep the rest for the next start (overdue ones then go to `onMissed`).
          try {
            const present = new Set(store.list(id).map((item) => item.key));
            for (const rest of jobs.slice(index)) if (!present.has(rest.key)) store.put(id, rest.key, rest.dueAt, rest.payload, now());
          } catch { sink.record("MODULE_JOB_STORE_FAILED", { module: id }); }
          break;
        }
        const { key, dueAt, payload } = job;
        const handler = startup && timestamp - dueAt > grace ? slot.jobHandlers.missed : due;
        if (!handler) { dropped += 1; continue; }
        await runJobHandler(id, handler, { key, dueAt, payload });
      }
      if (dropped) sink.record("MODULE_JOB_DROPPED", { module: id, count: dropped });
    }
  }

  /** Never throws; a throwing or hung (`MODULE_JOB_HANDLER_TIMEOUT_MS`) handler is only recorded. */
  async function runJobHandler(id: string, handler: JobHandler, job: ModuleJob): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const outcome = await Promise.race([
        Promise.resolve().then(() => handler(job)).then(() => "done" as const),
        new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), options.jobHandlerTimeoutMs ?? MODULE_JOB_HANDLER_TIMEOUT_MS); }),
      ]);
      if (outcome === "timeout") sink.record("MODULE_JOB_TIMEOUT", { module: id });
    } catch { sink.record("MODULE_JOB_FAILED", { module: id }); }
    finally { clearTimeout(timer); }
  }

  function startJobs(): void {
    if (stopping || jobTimer || !options.jobs) return;
    const run = (startup: boolean) => {
      if (jobTick || stopping) return;
      jobTick = pollJobs(startup).catch(() => { sink.record("MODULE_JOB_POLL_FAILED"); }).finally(() => { jobTick = undefined; });
    };
    run(true);
    jobTimer = setInterval(() => { run(false); }, options.jobPollIntervalMs ?? MODULE_JOB_POLL_MS);
    jobTimer.unref();
  }

  async function startOne(slot: Slot): Promise<void> {
    const definition = slot.definition;
    if (!definition) return;
    const id = slot.entry.id;
    const controller = new AbortController();
    slot.controller = controller;
    const dataPath = join(options.runtimeDataPath, "modules", id);
    try { await mkdir(dataPath, { recursive: true, mode: 0o700 }); }
    catch { set(slot, "failed", "MODULE_START_FAILED"); return; }
    const context: ModuleContext = {
      settings: slot.settings,
      dataPath,
      diagnostics: { record: (code, metadata) => { sink.record(code, { ...metadata, module: id }); } },
      core: moduleCore(options.core, id, slot.entry.agents),
      require<T>(dependency: string): T {
        const target = slots.get(dependency);
        if (!requires(slot).includes(dependency) || target?.health.state !== "ready" || !target.instance) {
          throw new ModuleError("MODULE_DEPENDENCY_UNAVAILABLE");
        }
        return target.instance.provides as T;
      },
      optional<T>(dependency: string): T | undefined {
        const target = slots.get(dependency);
        if (!optionalRequires(slot).includes(dependency) || target?.health.state !== "ready" || !target.instance) return undefined;
        return target.instance.provides as T;
      },
      run(task) {
        (async () => { await task(); })().catch((error: unknown) => {
          if (!controller.signal.aborted) fail(slot, errorCode(error, "MODULE_FAILED"));
        });
      },
      fail(code) { if (!controller.signal.aborted) fail(slot, code); },
      recovered() {
        if (!controller.signal.aborted && !stopping && slot.health.state === "failed") set(slot, "ready", "MODULE_READY");
      },
      signal: controller.signal,
      chat: moduleChat(slot, controller.signal),
      schedule: moduleSchedule(slot, controller.signal),
      agents: moduleAgents(slot, controller.signal),
    };
    let instance: ModuleInstance;
    try {
      instance = await definition.start(context);
      if (typeof instance !== "object" || instance === null || typeof instance.stop !== "function") {
        throw new ModuleError("MODULE_START_FAILED");
      }
    } catch (error) {
      controller.abort();
      if (error instanceof ModuleError && error.unavailable) set(slot, "unavailable", errorCode(error, "MODULE_START_FAILED"));
      else set(slot, "failed", errorCode(error, "MODULE_START_FAILED"));
      return;
    }
    slot.instance = instance;
    started.push(slot);
    if (stopping) return;
    // `ctx.fail()` or a `ctx.run()` rejection during start keeps the module failed.
    if (pending(slot)) set(slot, "ready", "MODULE_READY");
  }

  async function stopOne(slot: Slot): Promise<boolean> {
    slot.controller?.abort();
    const instance = slot.instance;
    if (!instance) return true;
    delete slot.instance;
    let timer: NodeJS.Timeout | undefined;
    try {
      const outcome = await Promise.race([
        Promise.resolve().then(() => instance.stop()).then(() => "stopped" as const),
        new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), stopTimeoutMs); }),
      ]);
      if (outcome === "stopped") return true;
      sink.record("MODULE_STOP_TIMEOUT", { module: slot.entry.id });
    } catch {
      sink.record("MODULE_STOP_FAILED", { module: slot.entry.id });
    } finally { clearTimeout(timer); }
    return false;
  }

  async function stopAll(): Promise<{ incomplete: string[] }> {
    for (const slot of slots.values()) slot.controller?.abort();
    clearInterval(jobTimer);
    jobTimer = undefined;
    if (jobTick) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([jobTick, new Promise<void>((resolve) => { timer = setTimeout(resolve, stopTimeoutMs); })]);
      clearTimeout(timer);
    }
    // A start in flight sees the aborted signal; wait for it (bounded) so its instance is stopped too.
    if (starting) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([starting.catch(() => undefined),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, stopTimeoutMs); })]);
      clearTimeout(timer);
    }
    const incomplete: string[] = [];
    for (const slot of [...started].reverse()) if (!await stopOne(slot)) incomplete.push(slot.entry.id);
    return { incomplete };
  }

  function reason(slot: Slot): ModuleReason | undefined {
    const { code, detail } = slot.health;
    // `reasons` is not checked by the loader: a module without it must not break reports for every session.
    const known = slot.definition?.reasons?.[code] ?? HOST_REASONS[code]?.(slot.entry.id, detail);
    if (known || (slot.health.state !== "unavailable" && slot.health.state !== "failed")) return known;
    // A code without a declared reason still gets a cause and a fix (SC-005).
    return { cause: `Модуль ${slot.health.state === "failed" ? "аварійно зупинився" : "недоступний"} (код ${code}).`,
      fix: "Перегляньте make doctor і журнал сервісу, усуньте причину і виконайте make restart." };
  }

  function statusLine(slot: Slot): string | undefined {
    if (!slot.instance || (slot.health.state !== "ready" && slot.health.state !== "failed")) return undefined;
    try {
      const line = slot.instance.status?.();
      return typeof line === "string" && line.trim() ? line.trim() : undefined;
    } catch { return undefined; }
  }

  async function invoke(slot: Slot, spec: AbilitySpec, args: unknown, call: AbilityCall): Promise<AbilityResult> {
    const instance = slot.instance;
    if (slot.health.state !== "ready" || !instance?.invoke) {
      return { ok: false, code: "MODULE_UNAVAILABLE", message: "The module is not ready." };
    }
    const parsed = spec.input.safeParse(args);
    if (!parsed.success) return { ok: false, code: "MODULE_INPUT_INVALID", message: "The ability input is invalid." };
    try {
      const result: unknown = await instance.invoke(spec.name, parsed.data, call);
      if (typeof result === "object" && result !== null && typeof (result as { ok?: unknown }).ok === "boolean") {
        return result as AbilityResult;
      }
    } catch { /* Reported below; a module error never escapes the host. */ }
    sink.record("MODULE_ABILITY_FAILED", { module: slot.entry.id });
    return { ok: false, code: "MODULE_FAILED", message: "The module failed to handle the request." };
  }

  function resolve(): Promise<void> {
    return resolving ??= resolveAll();
  }

  return {
    resolve,
    declaredAbilityNames() {
      if (!resolved) return [];
      return [...slots.values()].filter((slot) => slot.health.state !== "disabled" && slot.health.state !== "unavailable")
        .flatMap((slot) => (slot.definition?.abilities ?? []).map((spec) => spec.name));
    },
    start() { return starting ??= startAll(); },
    stop() { return stopping ??= stopAll(); },
    health(id) { return slots.get(id)?.health; },
    report() {
      return [...slots.values()].map((slot): ModuleStateReport => {
        const { entry, definition, health } = slot;
        const why = reason(slot);
        const status = statusLine(slot);
        return {
          id: entry.id,
          ...(definition ? { version: definition.version } : {}),
          enabled: entry.enabled,
          state: health.state,
          code: health.code,
          ...(health.detail === undefined ? {} : { detail: health.detail }),
          ...(why ? { cause: why.cause, fix: why.fix } : {}),
          requires: [...requires(slot)],
          optionalRequires: [...optionalRequires(slot)],
          agents: [...entry.agents],
          ...(status === undefined ? {} : { status }),
          ...(entry.movedSettings ? { movedSettings: { ...entry.movedSettings } } : {}),
        };
      });
    },
    onChange(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    abilities() {
      return [...slots.values()].filter((slot) => slot.health.state === "ready").flatMap((slot) =>
        (slot.definition?.abilities ?? []).map((spec): HostAbility => ({
          moduleId: slot.entry.id, spec, invoke: (args, call) => invoke(slot, spec, args, call),
        })));
    },
    activityLabel(name, input) {
      for (const slot of slots.values()) {
        const spec = slot.definition?.abilities?.find((ability) => ability.name === name);
        if (!spec) continue;
        if (typeof spec.activity === "string") return spec.activity;
        if (spec.activity) {
          try { const label = spec.activity(input); if (label.trim()) return label; } catch { /* the generic label below */ }
        }
        return `Модуль ${slot.entry.id}: ${name.slice(slot.entry.id.length + 1).replace(/_/g, " ")}`;
      }
      return undefined;
    },
    get(id) {
      const slot = slots.get(id);
      if (!slot) return undefined;
      return {
        entry: slot.entry, health: slot.health,
        ...(slot.definition ? { definition: slot.definition } : {}),
        ...(slot.instructions === undefined ? {} : { instructions: slot.instructions }),
      };
    },
  };
}
