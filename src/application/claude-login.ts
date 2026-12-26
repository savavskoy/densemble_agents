import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claudeAuthMode, claudeCredentialsState, saveMintedToken } from "../agents/claude-auth.js";
import { authorizeScope, botEngine, scopeOwnerId, type LoadedConfig } from "../config/index.js";
import type { IncomingCallback, IncomingMessage, Scope } from "../domain.js";
import type { DiagnosticSink } from "../ports.js";
import type { ClaudeAuthStatus, LoginOutcome, LoginSession, LoginSessionOptions } from "../operations/claude-login.js";

/** Fixed callback data: the button works for its listed users even after a restart, unlike session menus. */
export const loginButton = "claude-login:start";
export const cancelButton = "claude-login:cancel";

export interface ClaudeLoginDeps {
  config: LoadedConfig;
  diagnostics: DiagnosticSink;
  /** Durable plain text to one chat; the key makes a repeat a no-op. */
  send(scope: Scope, text: string, key: string, extra?: { buttons?: { text: string; data: string }[][];
    links?: { text: string; url: string }[] }): void;
  acknowledge(botId: string, callbackId: string, text?: string): void;
  deleteMessage(scope: Scope, messageId: number): Promise<boolean>;
  /** Restarts idle Claude Code processes so they use the new login. */
  releaseIdleHosts(): Promise<void>;
  startLogin?(options: LoginSessionOptions): Promise<LoginSession>;
  authStatus?(): Promise<ClaudeAuthStatus>;
  remoteLoginSupported?(): boolean;
  now?(): number;
  /** A new reminder while the same failure lasts; default 4 hours. */
  reminderMs?: number;
  /** One sign-in from Telegram may wait this long for the code; default 10 minutes. */
  loginTimeoutMs?: number;
}
export interface ClaudeLoginGuard {
  /** A Claude Code turn or session failed with CLAUDE_LOGIN_REQUIRED. */
  failed(): void;
  /** A Claude Code turn completed: the login works. */
  succeeded(): void;
  /** True when the callback was the login button (handled or ignored here). */
  callback(ingress: IncomingCallback): boolean;
  /** True when the message was the code for a running sign-in: it never reaches the agent. */
  message(ingress: IncomingMessage): boolean;
  /** Reminders while a failure lasts. */
  tick(): void;
  stop(): void;
}

interface Incident { since: number; alertedAt: number; reminders: number }
/**
 * The one sign-in in progress. It stays `running` until `login()` has fully finished (engine exited and the result
 * checked), so a new press never starts a second engine; cancel and timeout only end the engine and mark why.
 */
interface Running {
  session?: LoginSession; scope: Scope; userId: number; awaitingCode: boolean; timer: NodeJS.Timeout; id: number;
  ended?: "cancelled" | "expired";
}

export function createClaudeLoginGuard(deps: ClaudeLoginDeps): ClaudeLoginGuard {
  const { config, diagnostics } = deps;
  const now = deps.now ?? Date.now;
  const statePath = join(config.config.runtimeDataPath, "claude-login.json");
  const settings = config.config.claudeCode;
  const loginUsers = new Set(settings?.loginUserIds ?? []);
  let incident = readIncident();
  let lastSince = incident?.since ?? 0;
  // A failure while the login file still looks valid may be a passing refresh contention: it is confirmed by a
  // second failure before anyone is alerted.
  let unconfirmed = 0;
  let running: Running | undefined;
  let runs = 0;
  let stopped = false;

  function readIncident(): Incident | undefined {
    try {
      const value = JSON.parse(readFileSync(statePath, "utf8")) as Partial<Incident> | null;
      return value && typeof value.since === "number" && typeof value.alertedAt === "number" && typeof value.reminders === "number"
        ? { since: value.since, alertedAt: value.alertedAt, reminders: value.reminders } : undefined;
    } catch { return undefined; }
  }
  function writeIncident(): void {
    try {
      mkdirSync(config.config.runtimeDataPath, { recursive: true });
      const temp = `${statePath}.tmp`;
      writeFileSync(temp, JSON.stringify(incident ?? null), { mode: 0o600 });
      renameSync(temp, statePath);
    } catch { diagnostics.record("CLAUDE_LOGIN_STATE_UNSAVED"); }
  }
  /** The private chat a person already has with one of the bots; a Copilot bot is preferred while Claude is down. */
  function chatOf(userId: number): Scope | undefined {
    const chats = config.config.bindings.filter((binding) => binding.kind === "private" && binding.chatId === userId)
      .map((binding) => ({ ownerId: scopeOwnerId(config.config, binding), botId: binding.botId, chatId: binding.chatId, topicId: null }))
      .filter((scope) => authorizeScope(config.config, { ...scope, chatKind: "private", isBot: false }));
    const coordinator = config.config.coordinatorAgentId;
    const agentOf = (scope: Scope) => config.config.bots.find((bot) => bot.id === scope.botId)?.agentId;
    return chats.find((scope) => agentOf(scope) === coordinator && botEngine(config.config, scope.botId) !== "claude-code") ??
      chats.find((scope) => botEngine(config.config, scope.botId) !== "claude-code") ??
      chats.find((scope) => agentOf(scope) === coordinator) ?? chats[0];
  }
  function recipients(): number[] {
    return [...new Set([config.config.ownerId, ...settings?.loginAlertUserIds ?? [], ...loginUsers])];
  }
  function tell(userId: number, text: string, key: string, button = false): void {
    const scope = chatOf(userId);
    if (!scope) return;
    try {
      deps.send(scope, text, key, button && loginUsers.has(userId)
        ? { buttons: [[{ text: "Увійти в Claude", data: loginButton }]] } : undefined);
    } catch { diagnostics.record("CLAUDE_LOGIN_ALERT_UNDELIVERED"); }
  }
  function alert(kind: "alert" | "reminder"): void {
    const current = incident!;
    const text = kind === "alert"
      ? "⚠️ Claude Code сервісу втратив вхід: боти на Claude не відповідають."
      : "⚠️ Claude Code сервісу досі без входу: боти на Claude не відповідають.";
    const key = kind === "alert" ? `claude-login:${current.since}:alert` : `claude-login:${current.since}:reminder:${current.reminders}`;
    for (const userId of recipients()) {
      const button = loginUsers.has(userId) && (deps.remoteLoginSupported?.() ?? true);
      tell(userId, button ? `${text}\nНатисніть «Увійти в Claude», щоб відновити вхід.` : text, key, button);
    }
    diagnostics.record(kind === "alert" ? "CLAUDE_LOGIN_ALERT_SENT" : "CLAUDE_LOGIN_REMINDER_SENT");
  }
  function restored(): void {
    if (!incident) return;
    const key = `claude-login:${incident.since}:restored`;
    incident = undefined;
    unconfirmed = 0;
    writeIncident();
    for (const userId of recipients()) tell(userId, "✅ Claude знову працює.", key);
    diagnostics.record("CLAUDE_LOGIN_RESTORED");
  }
  function finishRunning(entry: Running): void {
    clearTimeout(entry.timer);
    if (running === entry) running = undefined;
  }
  /** Ends the engine; `login()` then reports and frees the slot once the engine has exited. */
  function end(entry: Running, why: "cancelled" | "expired"): void {
    if (entry.ended) return;
    entry.ended = why;
    entry.awaitingCode = false;
    clearTimeout(entry.timer);
    entry.session?.cancel();
  }
  /** The person who pressed the button and the owner both learn how it ended. */
  function report(entry: Running, text: string, key: string): void {
    deps.send(entry.scope, text, key);
    if (entry.userId !== config.config.ownerId) tell(config.config.ownerId, text, key);
  }
  async function login(entry: Running): Promise<void> {
    const key = `claude-login:run:${entry.id}`;
    let session: LoginSession;
    try {
      session = await deps.startLogin!({ onCodeRejected: () => {
        if (entry.ended) return;
        entry.awaitingCode = true;
        deps.send(entry.scope, "Код не підійшов. Надішліть код зі сторінки входу ще раз.", `${key}:rejected:${opaqueCount()}`);
      } });
    } catch {
      finishRunning(entry);
      report(entry, "❌ Не вдалося запустити вхід у Claude: рушій не стартував. Перевірте `make doctor` на сервері.", `${key}:failed`);
      return;
    }
    entry.session = session;
    if (entry.ended) session.cancel();
    try {
      const url = await session.url;
      if (entry.ended) throw new Error("ENDED");
      entry.awaitingCode = true;
      deps.send(entry.scope, "Відкрийте сторінку входу, увійдіть в обліковий запис Claude і надішліть сюди код, який покаже сторінка.",
        `${key}:link`, { links: [{ text: "Відкрити сторінку входу", url }], buttons: [[{ text: "Скасувати", data: cancelButton }]] });
    } catch { /* The outcome below says why. */ }
    const outcome = await session.done;
    entry.awaitingCode = false;
    clearTimeout(entry.timer);
    try { await settleLogin(entry, session, outcome, key); }
    finally { finishRunning(entry); }
  }
  async function settleLogin(entry: Running, session: LoginSession, outcome: LoginOutcome, key: string): Promise<void> {
    // An engine that already reported success before a cancel or timeout still signed in: that result counts.
    if (!outcome.ok && entry.ended === "cancelled") return;
    if (!outcome.ok && entry.ended === "expired") {
      report(entry, "⌛ Час на вхід у Claude минув (10 хвилин). Натисніть кнопку ще раз, щоб почати знову.", `${key}:timeout`);
      return;
    }
    if (!outcome.ok) {
      report(entry, outcome.code === "CLAUDE_LOGIN_CODE_REFUSED"
        ? "❌ Вхід у Claude не вдався: сервер Claude не прийняв код (він одноразовий і діє кілька хвилин). Натисніть кнопку ще раз і надішліть новий код."
        : "❌ Вхід у Claude не вдався: рушій завершив вхід з помилкою. Спробуйте ще раз кнопкою.", `${key}:failed`);
      return;
    }
    try {
      if (session.mode === "token") await saveMintedToken(config, outcome.token!);
      else {
        const status = await deps.authStatus!();
        if (!status.loggedIn) throw new Error("CLAUDE_LOGIN_REQUIRED");
      }
    } catch {
      report(entry, "❌ Вхід у Claude не вдався: після входу Claude Code досі без облікового запису. Спробуйте ще раз кнопкою.", `${key}:failed`);
      return;
    }
    try { await deps.releaseIdleHosts(); } catch { diagnostics.record("CLAUDE_LOGIN_RELEASE_FAILED"); }
    report(entry, "✅ Вхід у Claude вдався.", `${key}:done`);
    diagnostics.record("CLAUDE_LOGIN_REMOTE_DONE");
    restored();
  }
  let counter = 0;
  function opaqueCount(): number { return ++counter; }

  return {
    failed() {
      if (stopped || incident) return;
      const solid = claudeAuthMode(config) === "token" || claudeCredentialsState(config) !== "present";
      if (!solid && ++unconfirmed < 2) return;
      // `since` names the failure in every message key, so a new failure never reuses an old one's keys.
      const since = Math.max(now(), lastSince + 1);
      lastSince = since;
      incident = { since, alertedAt: now(), reminders: 0 };
      writeIncident();
      alert("alert");
    },
    succeeded() {
      unconfirmed = 0;
      if (incident) restored();
    },
    tick() {
      if (stopped || !incident || now() - incident.alertedAt < (deps.reminderMs ?? 4 * 60 * 60_000)) return;
      incident.alertedAt = now();
      incident.reminders += 1;
      writeIncident();
      alert("reminder");
    },
    callback(ingress) {
      if (ingress.data !== loginButton && ingress.data !== cancelButton) return false;
      const userId = ingress.scope.ownerId;
      // Only listed people in their own private chat; anyone else's press is ignored.
      if (!loginUsers.has(userId) || ingress.chatKind !== "private" || ingress.scope.chatId !== userId) {
        deps.acknowledge(ingress.scope.botId, ingress.callbackId, "Ця кнопка недоступна.");
        diagnostics.record("CLAUDE_LOGIN_BUTTON_REFUSED");
        return true;
      }
      if (ingress.data === cancelButton) {
        if (running && running.userId === userId && !running.ended) {
          end(running, "cancelled");
          deps.acknowledge(ingress.scope.botId, ingress.callbackId, "Вхід скасовано.");
        } else deps.acknowledge(ingress.scope.botId, ingress.callbackId, "Немає входу, який можна скасувати.");
        return true;
      }
      if (stopped || !deps.startLogin || !(deps.remoteLoginSupported?.() ?? true)) {
        deps.acknowledge(ingress.scope.botId, ingress.callbackId, "Вхід з Telegram тут недоступний.");
        return true;
      }
      if (running) {
        deps.acknowledge(ingress.scope.botId, ingress.callbackId, "Вхід уже триває.");
        return true;
      }
      deps.acknowledge(ingress.scope.botId, ingress.callbackId, "Запускаю вхід…");
      const id = ++runs;
      const entry: Running = { scope: ingress.scope, userId, awaitingCode: false, id,
        timer: setTimeout(() => end(entry, "expired"), deps.loginTimeoutMs ?? 10 * 60_000) };
      entry.timer.unref?.();
      running = entry;
      diagnostics.record("CLAUDE_LOGIN_REMOTE_STARTED");
      void login(entry).catch(() => {
        finishRunning(entry);
        diagnostics.record("CLAUDE_LOGIN_REMOTE_FAILED");
      });
      return true;
    },
    message(ingress) {
      const entry = running;
      if (!entry || !entry.awaitingCode || ingress.command || ingress.scope.chatId !== entry.scope.chatId ||
          ingress.scope.botId !== entry.scope.botId || ingress.scope.ownerId !== entry.userId) return false;
      const code = ingress.text.trim();
      if (!code || ingress.attachments.length || /\s/.test(code) || code.length > 2048) return false;
      entry.awaitingCode = false;
      // The code is consumed here: it is deleted from the chat at once and never stored or logged.
      void deps.deleteMessage(ingress.scope, ingress.messageId);
      entry.session?.submit(code);
      deps.send(entry.scope, "Код отримано, перевіряю вхід…", `claude-login:run:${entry.id}:code:${ingress.updateId}`);
      return true;
    },
    stop() {
      stopped = true;
      if (running) end(running, "cancelled");
    },
  };
}
