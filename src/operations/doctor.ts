import { CopilotClient } from "@github/copilot-sdk";
import { mkdir } from "node:fs/promises";
import type { LoadedConfig } from "../config/index.js";
import { checkedPath } from "../config/paths.js";
import { pinnedRuntimePath, serviceClientOptions } from "../agents/copilot.js";
import { checkAudioReadiness } from "../media/index.js";
import { bounded } from "../agents/contracts.js";
import { audioSettings } from "./audio-settings.js";
import { basename, join } from "node:path";
import type { ClaudeHostFactory } from "../agents/claude.js";
import { createCursorGateway, type CursorGateway } from "../agents/cursor.js";
import { botEngine, DEFAULT_WORKSPACE_ID, ignoredSkillDirectories, moduleEntries } from "../config/index.js";
import { sessionSkills } from "../agents/skills.js";
import { SpeechGate } from "../media/speech-gate.js";
import { createModuleHost } from "../modules/host.js";
import type { ModuleLoader } from "../modules/loader.js";
import { createCoreOffer } from "../modules/offer.js";
import { currentPlatform } from "../platform/index.js";

export interface DoctorReport {
  ready: boolean;
  checks: { component: string; ready: boolean; code: string; count?: number }[];
  /** Owner-local configuration names for humans (voice model; module checks by component); never written to logs. */
  details?: Record<string, string>;
}

/**
 * Module readiness without starting anything: `config-migration` for moved settings, the coordinator, one
 * `module:<id>` line per configured module and the module's own checks only when it is enabled and resolves.
 */
export async function moduleChecks(config: LoadedConfig, loader?: ModuleLoader): Promise<{
  checks: DoctorReport["checks"]; details: Record<string, string>;
}> {
  const checks: DoctorReport["checks"] = [];
  const details: Record<string, string> = {};
  const entries = moduleEntries(config.config);
  for (const entry of entries) {
    if (entry.movedSettings) checks.push({ component: "config-migration", ready: true, code: "MODULE_SETTING_MOVED" });
  }
  checks.push({ component: "coordinator", ready: true,
    code: config.config.coordinatorAgentId ? "MODULE_COORDINATOR_CONFIGURED" : "MODULE_COORDINATOR_NOT_CONFIGURED" });
  if (!entries.length) return { checks, details };
  const core = createCoreOffer(config, new SpeechGate());
  const host = createModuleHost({ entries, core, runtimeDataPath: config.config.runtimeDataPath,
    diagnostics: { record: () => undefined }, ...(loader ? { loader } : {}) });
  await host.resolve();
  for (const entry of entries) {
    const view = host.get(entry.id);
    const health = view?.health;
    if (!view || !health) continue;
    const component = `module:${entry.id}`;
    if (health.state === "disabled") { checks.push({ component, ready: true, code: "MODULE_DISABLED" }); continue; }
    // After resolve, `starting` means loaded, valid and with its dependencies in place.
    if (health.state !== "starting" || !view.definition) { checks.push({ component, ready: false, code: health.code }); continue; }
    checks.push({ component, ready: true, code: "MODULE_ENABLED" });
    const definition = view.definition;
    const moduleDoctor = definition.doctor;
    if (!moduleDoctor) continue;
    try {
      const parsed = definition.settings.safeParse(entry.settings);
      if (!parsed.success) throw new Error("MODULE_SETTINGS_INVALID");
      let settings: unknown = parsed.data;
      if (definition.prepare) {
        const prepared = await definition.prepare(settings, core);
        if (!prepared.ok) throw new Error("MODULE_SETTINGS_INVALID");
        settings = prepared.settings;
      }
      const dataPath = join(config.config.runtimeDataPath, "modules", entry.id);
      for (const check of await moduleDoctor.call(definition, settings, core, dataPath)) {
        checks.push({ component: check.component, ready: check.ready, code: check.code,
          ...(check.count === undefined ? {} : { count: check.count }) });
        if (check.detail !== undefined) details[check.component] = check.detail;
      }
    } catch {
      checks.push({ component: `${component}:doctor`, ready: false, code: "MODULE_DOCTOR_FAILED" });
    }
  }
  return { checks, details };
}

/**
 * Which skills each workspace's sessions get and from where (spec 016): one `skills:<workspace>` line per
 * workspace, with `own` or the linked workspace's id in front of each skill name in `details`.
 */
export async function skillChecks(config: LoadedConfig): Promise<{ checks: DoctorReport["checks"]; details: Record<string, string> }> {
  const checks: DoctorReport["checks"] = [];
  const details: Record<string, string> = {};
  const ignored = ignoredSkillDirectories(config.config);
  if (ignored.length) {
    checks.push({ component: "skills-config", ready: true, code: "SKILL_DIRECTORIES_IGNORED", count: ignored.length });
    details["skills-config"] = "Ці папки зі skillDirectories більше не дають навичок жодній сесії: " + ignored.join(", ") +
      ". Тепер навички кожного workspace лежать у його власній папці agent/skills. Перенесіть потрібні навички туди " +
      "й приберіть ці шляхи зі skillDirectories у конфігурації.";
  }
  const workspaces = config.config.workspaces ?? [];
  const reach = [
    ...(workspaces.some((entry) => entry.path === config.config.workspacePath) ? []
      : [{ id: DEFAULT_WORKSPACE_ID, path: config.config.workspacePath }]),
    ...workspaces.map((entry) => ({ id: entry.id, path: entry.path })),
  ];
  for (const workspace of reach) {
    const component = `skills:${workspace.id}`;
    try {
      const sets = await sessionSkills(config, workspace.path);
      const skipped = sets.reduce((sum, set) => sum + set.skipped, 0);
      checks.push({ component, ready: true, code: skipped ? "SKILL_LINKS_NOT_FOLLOWED" : "SKILLS_READY",
        count: sets.reduce((sum, set) => sum + set.skills.length, 0) });
      const listed = sets.filter((set) => set.skills.length)
        .map((set) => `${set.own ? "own" : set.id}: ${set.skills.map((skill) => skill.name).join(", ")}`);
      if (listed.length) details[component] = listed.join("; ");
    } catch (error) {
      checks.push({ component, ready: false, code: error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message : "SKILLS_UNREADABLE" });
    }
  }
  return { checks, details };
}

/**
 * Which login the service uses, never its value. A long-lived token is only checked to be present: whether the
 * server still accepts it shows on the first turn. A login file Claude Code cleared after the server refused
 * its refresh token reads CLAUDE_LOGIN_REVOKED.
 */
async function claudeLoginCheck(config: LoadedConfig): Promise<DoctorReport["checks"][number]> {
  const { claudeAuthMode, claudeCredentialsState, claudeOAuthToken } = await import("../agents/claude-auth.js");
  const component = "claude-login-mode";
  if (claudeAuthMode(config) === "token") {
    try {
      const token = claudeOAuthToken(config)!;
      return { component, ready: true, code: token.source === "minted" ? "CLAUDE_AUTH_TOKEN_MINTED" : "CLAUDE_AUTH_TOKEN" };
    } catch { return { component, ready: false, code: "CLAUDE_LOGIN_REQUIRED" }; }
  }
  const state = claudeCredentialsState(config);
  return { component, ready: state === "present",
    code: state === "present" ? "CLAUDE_AUTH_FILE" : state === "cleared" ? "CLAUDE_LOGIN_REVOKED" : "CLAUDE_LOGIN_REQUIRED" };
}

/** Zero-inference Claude Code readiness: pinned version, service login and the configured models. */
async function claudeChecks(config: LoadedConfig, factory?: ClaudeHostFactory): Promise<DoctorReport["checks"]> {
  const checks: DoctorReport["checks"] = [];
  checks.push(await claudeLoginCheck(config));
  const settings = config.config.claudeCode;
  const { remoteLoginSupported } = await import("./claude-login.js");
  checks.push({ component: "claude-login-alerts", ready: true,
    count: new Set([config.config.ownerId, ...settings?.loginAlertUserIds ?? [], ...settings?.loginUserIds ?? []]).size,
    code: !settings?.loginUserIds?.length ? "CLAUDE_LOGIN_BUTTON_OFF"
      : remoteLoginSupported() ? "CLAUDE_LOGIN_BUTTON_READY" : "CLAUDE_LOGIN_BUTTON_LINUX_ONLY" });
  const { CLAUDE_CODE_VERSION } = await import("../agents/claude-env.js");
  const { catalogOptions, claudeModels, supervisedClaudeHost } = await import("../agents/claude.js");
  let host: Awaited<ReturnType<ClaudeHostFactory>> | undefined;
  try {
    const options = catalogOptions(config);
    await mkdir(options.cwd!, { recursive: true, mode: 0o700 });
    host = await (factory ?? supervisedClaudeHost(config, { record: () => undefined }))(options);
    const init = await bounded(host.start({ message: () => undefined, end: () => undefined }), 30_000, "DOCTOR_CLAUDE_TIMEOUT");
    const versioned = init.version === CLAUDE_CODE_VERSION;
    checks.push({ component: "claude-runtime", ready: versioned, code: versioned ? "RUNTIME_READY" : "RUNTIME_VERSION_MISMATCH" });
    checks.push({ component: "claude-authentication", ready: init.authenticated,
      code: init.authenticated ? "AUTHENTICATED" : "CLAUDE_LOGIN_REQUIRED" });
    if (init.authenticated) {
      const available = new Set(init.models.flatMap((model) => [model.value, model.resolvedModel ?? model.value]));
      const wanted = config.config.bots.filter((bot) => botEngine(config.config, bot.id) === "claude-code")
        .map((bot) => bot.model ?? config.config.claudeCode?.defaultModel ?? "");
      const missing = wanted.filter((model) => !available.has(model));
      checks.push({ component: "claude-models", ready: missing.length === 0,
        code: missing.length ? "AGENT_MODEL_UNAVAILABLE" : "MODELS_READY", count: claudeModels(init).length });
    }
  } catch {
    checks.push({ component: "claude-runtime", ready: false, code: "CLAUDE_DIAGNOSTIC_FAILED" });
  } finally {
    try { await host?.stop(); } catch { checks.push({ component: "claude-cleanup", ready: false, code: "DOCTOR_FORCED_STOP" }); }
  }
  return checks;
}

/** Zero-inference Cursor readiness: service login under cursor.homePath and the configured models. */
async function cursorChecks(config: LoadedConfig, gateway?: CursorGateway): Promise<DoctorReport["checks"]> {
  const checks: DoctorReport["checks"] = [];
  try {
    const client = gateway ?? await createCursorGateway(config);
    const authenticated = await client.authenticated();
    checks.push({ component: "cursor-authentication", ready: authenticated,
      code: authenticated ? "AUTHENTICATED" : "CURSOR_LOGIN_REQUIRED" });
    if (authenticated) {
      const catalog = await client.models();
      const wanted = config.config.bots.filter((bot) => botEngine(config.config, bot.id) === "cursor")
        .map((bot) => bot.model ?? config.config.cursor?.defaultModel ?? "");
      const missing = wanted.filter((model) => !catalog.accepted.has(model));
      checks.push({ component: "cursor-models", ready: missing.length === 0,
        code: missing.length ? "AGENT_MODEL_UNAVAILABLE" : "MODELS_READY", count: catalog.models.length });
    }
  } catch {
    checks.push({ component: "cursor-runtime", ready: false, code: "CURSOR_DIAGNOSTIC_FAILED" });
  }
  return checks;
}

/** Zero-inference Copilot readiness: pinned runtime, service login and every agent's default model. */
async function copilotChecks(config: LoadedConfig): Promise<DoctorReport["checks"]> {
  const checks: DoctorReport["checks"] = [];
  let client: CopilotClient | undefined;
  try {
    const options = serviceClientOptions(config, await pinnedRuntimePath());
    if (options.env?.TMPDIR) {
      await mkdir(options.env.TMPDIR, { recursive: true, mode: 0o700 });
      checkedPath(options.env.TMPDIR, "directory");
    }
    client = new CopilotClient(options);
    await bounded(client.start(), 25_000, "DOCTOR_RUNTIME_TIMEOUT");
    const [status, auth] = await Promise.all([
      bounded(client.getStatus(), 10_000, "DOCTOR_STATUS_TIMEOUT"),
      bounded(client.getAuthStatus(), 10_000, "DOCTOR_AUTH_TIMEOUT"),
    ]);
    checks.push({ component: "runtime", ready: status.version === "1.0.91", code: status.version === "1.0.91" ? "RUNTIME_READY" : "RUNTIME_VERSION_MISMATCH" });
    checks.push({ component: "authentication", ready: auth.isAuthenticated, code: auth.isAuthenticated ? "AUTHENTICATED" : "SERVICE_LOGIN_REQUIRED" });
    if (auth.isAuthenticated) {
      const models = await bounded(client.listModels(), 15_000, "DOCTOR_MODELS_TIMEOUT");
      const available = new Set(models.map((model) => model.id));
      const missing = config.agents.filter((agent) => !available.has(agent.defaultModel));
      checks.push({ component: "models", ready: missing.length === 0,
        code: missing.length ? "AGENT_MODEL_UNAVAILABLE" : "MODELS_READY", count: models.length });
    }
  } catch {
    checks.push({ component: "runtime", ready: false, code: "RUNTIME_DIAGNOSTIC_FAILED" });
  } finally {
    if (client) {
      try {
        const errors = await bounded(client.stop(), 8_000, "DOCTOR_STOP_TIMEOUT");
        if (errors.length) throw new Error("DOCTOR_STOP_FAILED");
      } catch {
        checks.push({ component: "runtime-cleanup", ready: false, code: "DOCTOR_FORCED_STOP" });
      } finally {
        await bounded(client.forceStop(), 3_000, "DOCTOR_FORCE_STOP_FAILED");
      }
    }
  }
  return checks;
}

export async function doctor(config: LoadedConfig, options: {
  claudeHost?: ClaudeHostFactory; cursorGateway?: CursorGateway; moduleLoader?: ModuleLoader;
} = {}): Promise<DoctorReport> {
  const checks: DoctorReport["checks"] = [];
  const platform = currentPlatform();
  // Reaching doctor means the platform, user and (in a container) state mounts already passed the start guards.
  checks.push({ component: "platform", ready: true, code: platform.container ? "PLATFORM_CONTAINER" : "PLATFORM_NATIVE" });
  for (const bot of config.config.bots) {
    const engine = botEngine(config.config, bot.id);
    const code = engine === "copilot" ? "ENGINE_COPILOT" : engine === "cursor" ? "ENGINE_CURSOR" : "ENGINE_CLAUDE_CODE";
    checks.push({ component: `bot-engine:${bot.id}`, ready: true, code });
  }
  // Only the engines that bots actually use are checked: a Claude-only setup needs no Copilot login, and vice versa.
  const engines = new Set(config.config.bots.map((bot) => botEngine(config.config, bot.id)));
  if (engines.has("copilot")) checks.push(...await copilotChecks(config));
  if (engines.has("claude-code")) checks.push(...await claudeChecks(config, options.claudeHost));
  if (engines.has("cursor")) checks.push(...await cursorChecks(config, options.cursorGateway));
  for (const bot of config.config.bots) {
    try {
      const { Api } = await import("grammy");
      const api = new Api(config.tokenForBot(bot.id), { timeoutSeconds: 10, sensitiveLogs: false });
      const [identity, webhook] = await Promise.all([api.getMe(), api.getWebhookInfo()]);
      const correct = identity.id === Number(config.tokenForBot(bot.id).split(":")[0]);
      checks.push({ component: `bot:${bot.id}`, ready: correct && !webhook.url,
        code: !correct ? "BOT_IDENTITY_MISMATCH" : webhook.url ? "WEBHOOK_CONFLICT" : "BOT_READY" });
    } catch {
      checks.push({ component: `bot:${bot.id}`, ready: false, code: "BOT_DIAGNOSTIC_FAILED" });
    }
  }
  const audio = await checkAudioReadiness(audioSettings(config.config));
  checks.push({ component: "audio", ready: audio.ready, code: audio.code });
  const modules = await moduleChecks(config, options.moduleLoader);
  checks.push(...modules.checks);
  const skills = await skillChecks(config);
  checks.push(...skills.checks);
  const details = { platform: platform.id, ...(config.config.audio?.modelPath ? { voiceModel: basename(config.config.audio.modelPath) } : {}),
    ...modules.details, ...skills.details };
  checks.push({ component: "mcp", ready: config.config.mcp.mode === "none",
    code: config.config.mcp.mode === "none" ? "MCP_EXPLICITLY_DISABLED" : "MCP_REQUIRES_TOOL_ACCEPTANCE" });
  return { ready: checks.every((check) => check.ready), checks, ...(Object.keys(details).length ? { details } : {}) };
}
