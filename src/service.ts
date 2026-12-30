import { join } from "node:path";
import type { LoadedConfig } from "./config/index.js";
import { defaultQuietHours, moduleEntries } from "./config/index.js";
import { createApplication, type Application } from "./application/index.js";
import { createConversations, type Conversations } from "./application/conversations.js";
import { createClaudeRuntime, createCopilotRuntime, createCursorRuntime, createEngineRouter, type ControlledRuntime } from "./agents/index.js";
import { staticGitProtection } from "./agents/git-guard.js";
import { bounded } from "./agents/contracts.js";
import { createMediaPipeline } from "./media/index.js";
import type { MediaPipeline } from "./media/index.js";
import { createTelegramAdapter, type TelegramAdapter } from "./telegram/index.js";
import type { EngineId, Scope } from "./domain.js";
import type { StateStore } from "./ports.js";
import { createProactiveScheduler } from "./scheduling/scheduler.js";
import { openStore } from "./storage/index.js";
import { acquireProcessLock } from "./storage/process-lock.js";
import { createDiagnostics } from "./operations/diagnostics.js";
import { audioSettings } from "./operations/audio-settings.js";
import { SpeechGate } from "./media/speech-gate.js";
import { createModuleHost, type ModuleHost } from "./modules/host.js";
import { startLocalModuleMcp, type LocalModuleMcpServer } from "./modules/local-mcp.js";
import { createCoreOffer } from "./modules/offer.js";
import { startModulesStateWriter } from "./modules/state.js";
import { startModuleNotices } from "./modules/notices.js";
import { createWorkspaceGate } from "./application/workspace-gate.js";
import { claudeAuthStatus, remoteLoginSupported, startLoginSession } from "./operations/claude-login.js";

/** How long processed message bodies and delivered replies stay in the state database. */
const stateRetentionMs = 7 * 24 * 60 * 60_000;

export async function startService(config: LoadedConfig, options: { shutdownTimeoutMs?: number } = {}): Promise<{ stop(): Promise<void> }> {
  const diagnostics = createDiagnostics({ botIds: config.config.bots.map((bot) => bot.id) });
  const lock = acquireProcessLock(config.config.runtimeDataPath);
  let closing: Promise<void> | undefined;
  let runtime: ControlledRuntime | undefined;
  let store: StateStore | undefined;
  let application: Application | undefined;
  let conversations: Conversations | undefined;
  let telegram: TelegramAdapter | undefined;
  let maintenance: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let scheduler: { start(): void; stop(): void } | undefined;
  let modules: ModuleHost | undefined;
  let localMcp: LocalModuleMcpServer | undefined;
  let moduleState: { stop(): Promise<void> } | undefined;
  let notices: { stop(): Promise<void> } | undefined;
  let chatReady = false;
  function stop(): Promise<void> {
    return closing ??= (async () => {
      scheduler?.stop();
      clearInterval(timer);
      const errors: unknown[] = [];
      try { await localMcp?.stop(); } catch (error) { errors.push(error); }
      // Observers first, so no notice is queued and no fresh snapshot is written while everything stops.
      try { await notices?.stop(); } catch (error) { errors.push(error); }
      try { await moduleState?.stop(); } catch (error) { errors.push(error); }
      // Modules stop first (reverse start order, each bounded); one that fails or times out counts as an error.
      try {
        const { incomplete } = await modules?.stop() ?? { incomplete: [] };
        errors.push(...incomplete.map(() => new Error("MODULE_STOP_INCOMPLETE")));
      } catch (error) { errors.push(error); }
      // Module conversation turns end before the engines shut down; modules have already aborted theirs.
      try { await conversations?.shutdown(); } catch (error) { errors.push(error); }
      let confirmed = true;
      try { await maintenance; } catch (error) { errors.push(error); confirmed = false; }
      try { await telegram?.stop(); } catch (error) { errors.push(error); confirmed = false; }
      try { await application?.shutdown(); } catch (error) { errors.push(error); }
      try { await runtime?.shutdown(); } catch (error) { errors.push(error); confirmed = false; }
      if (application) {
        try {
          await bounded(application.drain(), options.shutdownTimeoutMs ?? 35_000, "SERVICE_DRAIN_TIMEOUT");
        } catch (error) { errors.push(error); confirmed = false; }
      }
      if (confirmed) {
        try { store?.close(); } finally { lock.release(); }
      } else {
        diagnostics.record("SERVICE_OWNERSHIP_RETAINED");
      }
      if (errors.length) {
        diagnostics.record("SERVICE_SHUTDOWN_INCOMPLETE", { count: errors.length });
        throw new Error("SERVICE_SHUTDOWN_INCOMPLETE");
      }
      diagnostics.record("SERVICE_STOPPED");
    })();
  }
  try {
    const speechGate = new SpeechGate();
    const entries = moduleEntries(config.config);
    for (const entry of entries) if (entry.movedSettings) diagnostics.record("MODULE_SETTING_MOVED", { module: entry.id });
    // Runs hold their workspace roots here; modules (e.g. Git sync) take one root exclusively.
    const gate = createWorkspaceGate(diagnostics);
    // Synced Git roots and secret files registered by modules, consumed by the engines' Git guard.
    // Core secrets and all module-private data stay protected regardless of module registrations.
    const secretFiles = (extra: readonly string[]) => [config.config.secretsPath, ...extra];
    const protectedDirs = [join(config.config.runtimeDataPath, "modules")];
    const gitProtection = staticGitProtection({
      secretFiles: secretFiles([]), protectedDirs,
    });
    // The chat bridge, owner notice and run-chat wake are late-bound: modules start before the application exists
    // and lose them once stopping begins.
    const ready = () => closing || !chatReady ? undefined : application;
    let media: MediaPipeline;
    let recognition: MediaPipeline["transcribeRecording"] | undefined;
    const core = createCoreOffer(config, speechGate, {
      gate,
      notifyOwner: () => {
        const app = ready();
        return app && config.config.coordinatorAgentId !== undefined ? (text, key) => app.notifyCoordinator(text, key) : undefined;
      },
      notifyAgent: () => {
        const app = ready();
        return app ? (agentId, text, key) => app.notifyAgent(agentId, text, key) : undefined;
      },
      wakeRunChat: () => {
        const app = ready();
        return app ? (caller, scope, root, note, key) => app.wakeRunChat(caller, scope, root, note, key) : undefined;
      },
      protectPaths: (paths) => gitProtection.set({
        gitRoots: [...paths.gitRoots], secretFiles: secretFiles(paths.secretFiles), protectedDirs,
      }),
      transcribeRecording: () => closing ? undefined : recognition,
    });
    const host = createModuleHost({ entries, core,
      runtimeDataPath: config.config.runtimeDataPath, diagnostics,
      chat: () => ready()?.moduleChat,
      agents: () => ready() ? conversations : undefined,
      conversationOf: (scope) => closing ? undefined : store?.moduleConversations.byChatId(scope.chatId),
      // The store opens after the host is created and before modules start.
      jobs: () => closing ? undefined : store?.moduleJobs });
    modules = host;
    // Resolved before the engines so their tool sets can include the declared module abilities.
    await host.resolve();
    moduleState = startModulesStateWriter({ host, runtimeDataPath: config.config.runtimeDataPath, diagnostics });
    const copilot = createCopilotRuntime({ config, diagnostics, modules: host, gitProtection });
    const claude = config.config.claudeCode ? createClaudeRuntime({ config, diagnostics, modules: host, gitProtection }) : undefined;
    const engines: Partial<Record<EngineId, ControlledRuntime>> = {
      copilot,
      ...(claude ? { "claude-code": claude } : {}),
      ...(config.config.cursor ? { cursor: createCursorRuntime({ config, diagnostics, modules: host, gitProtection }) } : {}),
    };
    runtime = createEngineRouter({
      engines,
      sessionEngine: (scope, sessionId) => store?.sessions.get(scope, sessionId)?.engine,
      // Process journals are engine-neutral; the Copilot runtime recovers all of them once.
      recoverOwnedProcesses: () => copilot.recoverOwnedProcesses(),
    });
    await runtime.recoverOwnedProcesses();
    store = openStore({ path: join(config.config.runtimeDataPath, "state.sqlite") });
    telegram = createTelegramAdapter({
      config, store, diagnostics,
      resolveAttachment: (scope, id) => media.resolveAttachment(scope, id),
    });
    media = createMediaPipeline({
      config, store, diagnostics, download: telegram.downloadFile, audio: audioSettings(config.config), speechGate,
    });
    recognition = media.transcribeRecording;
    const recovery = store.recover();
    const state = store;
    let stateCleaned = 0;
    // Message bodies and delivered replies are kept only as long as recovery and dedup may need them.
    const cleanState = () => {
      stateCleaned = Date.now();
      try { state.cleanup({ before: stateCleaned - stateRetentionMs }); }
      catch { diagnostics.record("STATE_RETENTION_FAILED"); }
    };
    cleanState();
    await media.cleanup();
    // Claude Code and Cursor list their models without a session; Copilot needs an open one, so it lists none here.
    // A valid scope no chat uses: module conversations take -(8e15 + seq) with seq >= 1.
    const catalogScope: Scope = { ownerId: config.config.ownerId, botId: "module-catalog", chatId: -8e15, topicId: null };
    conversations = createConversations({ config, store, runtime, diagnostics, gate,
      abilityLabel: (name, input) => host.activityLabel(name, input),
      catalog: async (engine) => {
        const target = engine === "copilot" ? undefined : engines[engine];
        if (!target) throw new Error("MODEL_LIST_UNAVAILABLE");
        return target.models(catalogScope, "module-catalog");
      } });
    await host.start();
    application = createApplication({ config, store, runtime, media, delivery: telegram.transport, diagnostics,
      modules: host, gate,
      ...(claude ? { claudeLogin: {
        releaseIdleHosts: () => claude.releaseIdleHosts(),
        startLogin: (login) => startLoginSession(config, login),
        authStatus: () => claudeAuthStatus(config),
        remoteLoginSupported,
      } } : {}) });
    await application.start(recovery);
    chatReady = true;
    const app = application;
    notices = startModuleNotices({
      host, runtimeDataPath: config.config.runtimeDataPath, diagnostics,
      quietHours: config.config.quietHours ?? defaultQuietHours,
      ...(config.config.coordinatorAgentId === undefined ? {} : { notify: (text: string, key: string) => app.notifyCoordinator(text, key) }),
    });
    scheduler = createProactiveScheduler({
      store,
      quietHours: config.config.quietHours ?? defaultQuietHours,
      onDue: (item) => application!.triggerProactive(item),
    });
    scheduler.start();
    await telegram.start(application);
    const coordinator = config.config.coordinatorAgentId;
    const botIds = new Set(config.config.bots
      .filter((bot) => coordinator === undefined || bot.agentId === coordinator)
      .map((bot) => bot.id));
    const ownerBinding = config.config.bindings.find((binding) => binding.kind === "private" &&
      binding.chatId === config.config.ownerId && binding.topicId === null && botIds.has(binding.botId));
    const localBotId = ownerBinding?.botId ?? config.config.bots.find((bot) => bot.agentId === coordinator)?.id ?? config.config.bots[0]!.id;
    localMcp = await startLocalModuleMcp({
      socketPath: join(config.config.runtimeDataPath, "modules", "owner-mcp.sock"),
      host,
      ownerId: config.config.ownerId,
      workspace: config.config.workspacePath,
      // Local MCP calls act as the owner. Module chat still checks that this scope is configured and live.
      scope: {
        ownerId: config.config.ownerId,
        botId: ownerBinding?.botId ?? localBotId,
        chatId: ownerBinding?.chatId ?? config.config.ownerId,
        topicId: ownerBinding?.topicId ?? null,
      },
    });
    timer = setInterval(() => {
      if (closing || maintenance) return;
      if (Date.now() - stateCleaned >= 3_600_000) cleanState();
      maintenance = media.cleanup().catch(() => { diagnostics.record("MEDIA_RETENTION_FAILED"); })
        .finally(() => { maintenance = undefined; });
    }, 60_000);
    timer.unref();
    diagnostics.record("SERVICE_STARTED", { count: config.config.bots.length });
    return { stop };
  } catch (error) {
    try { await stop(); } catch { throw new Error("SERVICE_START_AND_CLEANUP_FAILED"); }
    throw error;
  }
}
