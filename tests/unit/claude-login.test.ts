import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claudeOAuthToken } from "../../src/agents/claude-auth.js";
import { cancelButton, createClaudeLoginGuard, loginButton, type ClaudeLoginDeps } from "../../src/application/claude-login.js";
import type { LoadedConfig } from "../../src/config/index.js";
import type { IncomingCallback, IncomingMessage, Scope } from "../../src/domain.js";
import { startLoginSession, type LoginOutcome, type LoginSession, type PtyProcess } from "../../src/operations/claude-login.js";

vi.mock("../../src/agents/claude-env.js", () => ({
  pinnedClaudePath: async () => "/pinned/claude",
  serviceUser: () => "densemble",
  claudeHome: (config: LoadedConfig) => config.config.claudeCode!.homePath,
  claudeEnvironment: () => ({}),
}));

const owner = 100;
const max = 200;
const stranger = 300;
const token = "sk-ant-oat01-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";

function setup(options: { mode?: "token" | "file"; credentials?: object } = {}) {
  const root = mkdtempSync(join(tmpdir(), "claude-login-"));
  const secretsPath = join(root, "secrets.local.json");
  writeFileSync(secretsPath, JSON.stringify({ claude: { token } }));
  if (options.credentials) writeFileSync(join(root, ".credentials.json"), JSON.stringify(options.credentials));
  const config = { agents: [], config: {
    ownerId: owner, runtimeDataPath: root, secretsPath, coordinatorAgentId: "glim",
    users: [{ telegramUserId: max, allowedBotIds: ["barry"] }],
    bots: [{ id: "glim", agentId: "glim", engine: "copilot" }, { id: "barry", agentId: "barry" }],
    bindings: [
      { botId: "glim", chatId: owner, kind: "private", topicId: null },
      { botId: "barry", chatId: owner, kind: "private", topicId: null },
      { botId: "barry", chatId: max, kind: "private", topicId: null },
      { botId: "barry", chatId: -500, kind: "group", topicId: null },
    ],
    claudeCode: { homePath: root, defaultModel: "m", loginUserIds: [max], loginAlertUserIds: [max],
      ...(options.mode === "file" ? {} : { oauthTokenSecret: "claude.token" }) },
  } } as unknown as LoadedConfig;
  const sent: { scope: Scope; text: string; key: string; extra?: unknown }[] = [];
  const keys = new Set<string>();
  const deps = {
    config, diagnostics: { record: vi.fn() },
    send: (scope: Scope, text: string, key: string, extra?: unknown) => {
      const dedup = `${scope.botId}:${scope.chatId}:${key}`;
      if (keys.has(dedup)) return;
      keys.add(dedup);
      sent.push({ scope, text, key, extra });
    },
    acknowledge: vi.fn(),
    deleteMessage: vi.fn(async () => true),
    releaseIdleHosts: vi.fn(async () => undefined),
    authStatus: vi.fn(async () => ({ loggedIn: true, authMethod: "claude.ai" })),
    remoteLoginSupported: () => true,
  } satisfies ClaudeLoginDeps;
  return { root, config, deps, sent, secretsPath };
}
function press(userId: number, data = loginButton, chatId = userId, chatKind: "private" | "group" = "private"): IncomingCallback {
  return { kind: "callback", scope: { ownerId: userId, botId: "barry", chatId, topicId: null }, chatKind,
    updateId: 1, messageId: 9, receivedAt: 0, callbackId: "cb", data };
}
function code(userId: number, text: string): IncomingMessage {
  return { kind: "message", scope: { ownerId: userId, botId: "barry", chatId: userId, topicId: null }, chatKind: "private",
    updateId: 2, messageId: 77, receivedAt: 0, text, attachments: [] };
}
function fakeSession(mode: "token" | "file") {
  let finish!: (outcome: LoginOutcome) => void;
  const session = {
    mode, url: Promise.resolve("https://claude.com/cai/oauth/authorize?code=true&state=s"),
    done: new Promise<LoginOutcome>((resolve) => { finish = resolve; }),
    submit: vi.fn(), cancel: vi.fn(() => finish({ ok: false, code: "CLAUDE_LOGIN_FAILED" })),
  } satisfies LoginSession;
  return { session, finish };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => { vi.useRealTimers(); });

describe("Claude login alerts", () => {
  it("sends one alert per failure to the owner and listed people, with the button only for login users", () => {
    const { deps, sent } = setup();
    const guard = createClaudeLoginGuard(deps);
    guard.failed();
    guard.failed();
    guard.failed();
    expect(sent.map((entry) => entry.scope.chatId).sort()).toEqual([owner, max]);
    // The owner is told through the Copilot coordinator bot, which keeps working while Claude is down.
    expect(sent.find((entry) => entry.scope.chatId === owner)!.scope.botId).toBe("glim");
    expect(sent.find((entry) => entry.scope.chatId === owner)!.extra).toBeUndefined();
    expect(sent.find((entry) => entry.scope.chatId === max)!.extra).toEqual({ buttons: [[{ text: "Увійти в Claude", data: loginButton }]] });
  });

  it("keeps the same failure across a restart, then says once that Claude works again", () => {
    const { deps, sent } = setup();
    createClaudeLoginGuard(deps).failed();
    const restarted = createClaudeLoginGuard(deps);
    restarted.failed();
    expect(sent).toHaveLength(2);
    restarted.succeeded();
    restarted.succeeded();
    expect(sent.slice(2).map((entry) => entry.text)).toEqual(["✅ Claude знову працює.", "✅ Claude знову працює."]);
    restarted.failed();
    expect(sent).toHaveLength(6);
  });

  it("reminds while the failure lasts, not before", () => {
    let now = 1_000;
    const { deps, sent } = setup();
    const guard = createClaudeLoginGuard({ ...deps, now: () => now, reminderMs: 60_000 });
    guard.failed();
    now += 59_000; guard.tick();
    expect(sent).toHaveLength(2);
    now += 1_000; guard.tick(); guard.tick();
    expect(sent).toHaveLength(4);
    expect(sent[2]!.text).toContain("досі без входу");
  });

  it("waits for a second failure while the login file still looks valid", () => {
    const { deps, sent } = setup({ mode: "file", credentials: { claudeAiOauth: { refreshToken: "r", accessToken: "a", expiresAt: 1 } } });
    const guard = createClaudeLoginGuard(deps);
    guard.failed();
    expect(sent).toHaveLength(0);
    guard.failed();
    expect(sent).toHaveLength(2);
  });

  it("alerts at once when Claude Code cleared the login after a refused refresh", () => {
    const { deps, sent } = setup({ mode: "file", credentials: { claudeAiOauth: { refreshToken: "", accessToken: "", expiresAt: 0 } } });
    createClaudeLoginGuard(deps).failed();
    expect(sent).toHaveLength(2);
  });
});

describe("«Увійти в Claude» button", () => {
  it("ignores presses from anyone not listed, or outside their private chat", () => {
    const { deps } = setup();
    const startLogin = vi.fn(async () => fakeSession("token").session);
    const guard = createClaudeLoginGuard({ ...deps, startLogin });
    expect(guard.callback(press(stranger))).toBe(true);
    expect(guard.callback(press(owner))).toBe(true);
    expect(guard.callback(press(max, loginButton, -500, "group"))).toBe(true);
    expect(startLogin).not.toHaveBeenCalled();
    expect(deps.acknowledge).toHaveBeenCalledWith("barry", "cb", "Ця кнопка недоступна.");
    expect(guard.callback(press(max, "other:data"))).toBe(false);
  });

  it("runs one sign-in at a time and takes the code out of the chat", async () => {
    const { deps, sent } = setup();
    const fake = fakeSession("token");
    const startLogin = vi.fn(async () => fake.session);
    const guard = createClaudeLoginGuard({ ...deps, startLogin });
    expect(guard.message(code(max, "abc#def"))).toBe(false);
    guard.callback(press(max));
    guard.callback(press(max));
    expect(startLogin).toHaveBeenCalledTimes(1);
    expect(deps.acknowledge).toHaveBeenLastCalledWith("barry", "cb", "Вхід уже триває.");
    await settle();
    const link = sent.find((entry) => entry.key.endsWith(":link"))!;
    expect(link.scope.chatId).toBe(max);
    expect(link.extra).toMatchObject({ links: [{ url: "https://claude.com/cai/oauth/authorize?code=true&state=s" }] });
    expect(guard.message(code(owner, "abc#def"))).toBe(false);
    expect(guard.message(code(max, "abc#def"))).toBe(true);
    expect(deps.deleteMessage).toHaveBeenCalledWith(expect.objectContaining({ chatId: max }), 77);
    expect(fake.session.submit).toHaveBeenCalledWith("abc#def");
    // A second message is a normal message again: the code is taken once.
    expect(guard.message(code(max, "hello"))).toBe(false);
    expect(sent.some((entry) => entry.text.includes("abc#def"))).toBe(false);
  });

  it("stores a minted token, restarts idle engines and tells both people", async () => {
    const { deps, sent, config, secretsPath } = setup();
    const fake = fakeSession("token");
    const guard = createClaudeLoginGuard({ ...deps, startLogin: async () => fake.session });
    guard.failed();
    guard.callback(press(max));
    await settle();
    guard.message(code(max, "abc#def"));
    fake.finish({ ok: true, token: "sk-ant-oat01-NEWNEWNEWNEWNEWNEWNEWNEWNEW" });
    await vi.waitFor(() => expect(deps.releaseIdleHosts).toHaveBeenCalled());
    expect(claudeOAuthToken(config)).toEqual({ token: "sk-ant-oat01-NEWNEWNEWNEWNEWNEWNEWNEWNEW", source: "minted" });
    const done = sent.filter((entry) => entry.text === "✅ Вхід у Claude вдався.").map((entry) => entry.scope.chatId).sort();
    expect(done).toEqual([owner, max]);
    expect(sent.filter((entry) => entry.text === "✅ Claude знову працює.")).toHaveLength(2);
    expect(sent.some((entry) => entry.text.includes("NEWNEW"))).toBe(false);
    // A token put into secrets.local.json by hand afterwards wins over the minted one.
    writeFileSync(secretsPath, JSON.stringify({ claude: { token: "sk-ant-oat01-HANDHANDHANDHANDHANDHANDHAND" } }));
    expect(claudeOAuthToken(config)).toEqual({ token: "sk-ant-oat01-HANDHANDHANDHANDHANDHANDHAND", source: "secret" });
  });

  it("starts no second sign-in while the first is still being checked, and a late timeout keeps a success", async () => {
    vi.useFakeTimers();
    const { deps, sent } = setup({ mode: "file" });
    let release!: (status: { loggedIn: boolean; authMethod: string }) => void;
    deps.authStatus.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const fake = fakeSession("file");
    const startLogin = vi.fn(async () => fake.session);
    const guard = createClaudeLoginGuard({ ...deps, startLogin, loginTimeoutMs: 1_000 });
    guard.callback(press(max));
    await vi.advanceTimersByTimeAsync(0);
    fake.finish({ ok: true });
    await vi.advanceTimersByTimeAsync(5_000);
    guard.callback(press(max));
    expect(startLogin).toHaveBeenCalledTimes(1);
    expect(deps.acknowledge).toHaveBeenLastCalledWith("barry", "cb", "Вхід уже триває.");
    release({ loggedIn: true, authMethod: "claude.ai" });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.some((entry) => entry.text === "✅ Вхід у Claude вдався.")).toBe(true);
    expect(sent.some((entry) => entry.text.startsWith("⌛"))).toBe(false);
  });

  it("checks the login file after a file-mode sign-in and reports a failure", async () => {
    const { deps, sent } = setup({ mode: "file" });
    deps.authStatus.mockResolvedValueOnce({ loggedIn: false, authMethod: "none" });
    const fake = fakeSession("file");
    const guard = createClaudeLoginGuard({ ...deps, startLogin: async () => fake.session });
    guard.callback(press(max));
    await settle();
    fake.finish({ ok: true });
    await vi.waitFor(() => expect(sent.some((entry) => entry.text.startsWith("❌"))).toBe(true));
    expect(sent.filter((entry) => entry.text.startsWith("❌")).map((entry) => entry.scope.chatId).sort()).toEqual([owner, max]);
    expect(deps.releaseIdleHosts).not.toHaveBeenCalled();
  });

  it("gives up after the timeout and can be cancelled", async () => {
    vi.useFakeTimers();
    const { deps, sent } = setup();
    const first = fakeSession("token");
    const restarted = fakeSession("token");
    const startLogin = vi.fn().mockResolvedValueOnce(first.session).mockResolvedValueOnce(restarted.session);
    const guard = createClaudeLoginGuard({ ...deps, startLogin, loginTimeoutMs: 600_000 });
    guard.callback(press(max));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(first.session.cancel).toHaveBeenCalled();
    expect(sent.some((entry) => entry.text.startsWith("⌛"))).toBe(true);
    expect(guard.message(code(max, "abc#def"))).toBe(false);
    // The slot is free again once the ended sign-in has been reported.
    guard.callback(press(max));
    await vi.advanceTimersByTimeAsync(0);
    expect(startLogin).toHaveBeenCalledTimes(2);
    const second = fakeSession("token");
    const again = createClaudeLoginGuard({ ...deps, startLogin: async () => second.session });
    again.callback(press(max));
    again.callback(press(max, cancelButton));
    await vi.advanceTimersByTimeAsync(0);
    expect(second.session.cancel).toHaveBeenCalled();
  });
});

describe("sign-in through a terminal", () => {
  function fakePty() {
    const data: ((chunk: string) => void)[] = [];
    const exit: ((code: number) => void)[] = [];
    const written: string[] = [];
    const pty: PtyProcess = {
      write: (value) => { written.push(value); },
      kill: vi.fn(() => exit.forEach((listener) => listener(143))),
      onData: (listener) => { data.push(listener); },
      onExit: (listener) => { exit.push(listener); },
    };
    return { pty, written, emit: (chunk: string) => data.forEach((listener) => listener(chunk)),
      exit: (code: number) => exit.forEach((listener) => listener(code)) };
  }

  it("finds the link through terminal escapes, passes the code and captures the new token", async () => {
    vi.stubEnv("HOME", "/home/test");
    const { config } = setup();
    const fake = fakePty();
    let args: string[] = [];
    const rejected = vi.fn();
    const session = await startLoginSession(config, { onCodeRejected: rejected,
      spawn: (_executable, given) => { args = given; return fake.pty; } });
    expect(args).toEqual(["setup-token"]);
    fake.emit("\x1b[2J\x1b[1mBrowser didn't open? Use the url below to sign in\x1b[0m\r\nhttps://claude.com/cai/oauth/authorize?code=true&client_id=x&state=abc\x1b[0m\r\n");
    expect(await session.url).toBe("https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=abc");
    session.submit("wrong");
    fake.emit("Invalid code. Please make sure the full code was copied.\r\n");
    expect(rejected).toHaveBeenCalledTimes(1);
    session.submit("good#abc");
    expect(fake.written).toContain("good#abc");
    fake.emit("✓ Long-lived authentication token created successfully!\r\nYour OAuth token (valid for 1 year):\r\n\x1b[33msk-ant-oat01-TOKENTOKENTOKENTOKENTOKEN_-1\x1b[39m\r\n");
    expect(rejected).toHaveBeenCalledTimes(1);
    fake.exit(0);
    expect(await session.done).toEqual({ ok: true, token: "sk-ant-oat01-TOKENTOKENTOKENTOKENTOKEN_-1" });
    vi.unstubAllEnvs();
  });

  it("waits for a link and a token split between output chunks to arrive whole", async () => {
    vi.stubEnv("HOME", "/home/test");
    const { config } = setup();
    const fake = fakePty();
    const session = await startLoginSession(config, { spawn: () => fake.pty });
    let link: string | undefined;
    void session.url.then((value) => { link = value; });
    fake.emit("https://claude.com/cai/oauth/authorize?code=true&sta");
    fake.emit("te=abc\x1b[3");
    await settle();
    expect(link).toBeUndefined();
    fake.emit("9m\r\n");
    await settle();
    expect(link).toBe("https://claude.com/cai/oauth/authorize?code=true&state=abc");
    session.submit("good#abc");
    fake.emit("token created successfully\r\nsk-ant-oat01-PARTPARTPARTPARTPARTPART");
    fake.emit("REST\r\n");
    fake.exit(0);
    expect(await session.done).toEqual({ ok: true, token: "sk-ant-oat01-PARTPARTPARTPARTPARTPARTREST" });
    vi.unstubAllEnvs();
  });

  it("ends at once when the server refuses the code, instead of waiting for Enter", async () => {
    vi.stubEnv("HOME", "/home/test");
    const { config } = setup();
    const fake = fakePty();
    const session = await startLoginSession(config, { spawn: () => fake.pty });
    fake.emit("https://claude.com/cai/oauth/authorize?code=true&state=abc\r\n");
    session.submit("stale#abc");
    fake.emit("OAuth error: Request failed with status code 400\r\nPress Enter to retry.");
    expect(fake.pty.kill).toHaveBeenCalled();
    expect(await session.done).toEqual({ ok: false, code: "CLAUDE_LOGIN_CODE_REFUSED" });
    vi.unstubAllEnvs();
  });

  it("logs the file login in with the subscription and fails when the engine fails", async () => {
    vi.stubEnv("HOME", "/home/test");
    const { config } = setup({ mode: "file" });
    const fake = fakePty();
    let args: string[] = [];
    const session = await startLoginSession(config, { spawn: (_executable, given) => { args = given; return fake.pty; } });
    expect(args).toEqual(["auth", "login", "--claudeai"]);
    fake.exit(1);
    await expect(session.url).rejects.toThrow();
    expect(await session.done).toEqual({ ok: false, code: "CLAUDE_LOGIN_FAILED" });
    vi.unstubAllEnvs();
  });
});
