import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { claudeAuthMode, type ClaudeAuthMode } from "../agents/claude-auth.js";
import { claudeEnvironment, claudeHome, pinnedClaudePath, serviceUser } from "../agents/claude-env.js";
import { enginePlatform } from "../agents/platform.js";
import type { LoadedConfig } from "../config/index.js";
import { enginePath } from "../platform/engines.js";

/** A terminal-attached child process. Its output may hold the login link, the code and a token: it is never logged. */
export interface PtyProcess {
  write(data: string): void;
  kill(): void;
  onData(listener: (chunk: string) => void): void;
  onExit(listener: (code: number) => void): void;
}
export type PtySpawn = (executable: string, args: string[], env: Record<string, string>) => PtyProcess;

export type LoginOutcome = { ok: true; token?: string } | { ok: false; code: string };
/** One sign-in of the service's Claude Code, driven from outside a terminal. */
export interface LoginSession {
  readonly mode: ClaudeAuthMode;
  /** The sign-in page; rejects when the engine ended before printing it. */
  readonly url: Promise<string>;
  /** Hands the code from the sign-in page to the engine. */
  submit(code: string): void;
  readonly done: Promise<LoginOutcome>;
  cancel(): void;
}
export interface LoginSessionOptions {
  /** Called when the engine refused a code and asks for it again. */
  onCodeRejected?(): void;
  spawn?: PtySpawn;
  /** How long to wait for the engine to exit on its own after it reported success. */
  settleMs?: number;
}

const ansi = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]|\x1b[=>78]|[\x00-\x08\x0b-\x1f\x7f]/g;
// Both must be followed by whitespace: output arrives in chunks, and a match at the very end may be cut off.
const linkPattern = /https:\/\/[A-Za-z0-9.-]+\/[^\s"'<>]*oauth\/authorize\?[^\s"'<>]+(?=\s)/;
const tokenPattern = /sk-ant-oat\d{2}-[A-Za-z0-9_-]{20,}(?=\s)/;
const rejectedPattern = /Invalid code|not from this sign-in/g;
const successPattern = /Login successful|token created successfully/i;
/** The server refused the code: `auth login` exits, `setup-token` waits for Enter to start over. */
const refusedPattern = /Login failed|OAuth error/g;
const outputLimit = 512 * 1024;

/** Quotes one word for `sh -c`. */
function shellWord(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** The engine's sign-in for the current mode: a refreshing login file, or a new long-lived token. */
export async function remoteLoginCommand(config: LoadedConfig): Promise<{ executable: string; args: string[]; env: Record<string, string> }> {
  const home = process.env.HOME;
  if (!home) throw new Error("AUTH_HOME_REQUIRED");
  const user = serviceUser();
  // Like `make claude-login`: no ambient tokens, so setup-token never sees the token it is replacing.
  return {
    executable: await pinnedClaudePath(),
    args: claudeAuthMode(config) === "token" ? ["setup-token"] : ["auth", "login", "--claudeai"],
    env: { HOME: home, PATH: enginePath(enginePlatform()), LANG: "en_US.UTF-8", USER: user, LOGNAME: user,
      CLAUDE_CONFIG_DIR: claudeHome(config), DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", TERM: "xterm-256color" },
  };
}

/** Whether a sign-in from Telegram can run here: it needs util-linux `script` for its terminal. */
export function remoteLoginSupported(): boolean {
  return enginePlatform().os === "linux";
}

/**
 * util-linux `script` gives the engine a terminal; the terminal is made wide enough that the link and the
 * token are printed on one line.
 */
export const scriptPty: PtySpawn = (executable, args, env) => {
  const command = `stty cols 4000 rows 50 2>/dev/null; exec ${[executable, ...args].map(shellWord).join(" ")}`;
  const child = spawn("script", ["-q", "-e", "-f", "-c", command, "/dev/null"], { env, stdio: ["pipe", "pipe", "pipe"], shell: false });
  return {
    write: (data) => { child.stdin.write(data); },
    kill: () => { child.kill("SIGTERM"); setTimeout(() => child.kill("SIGKILL"), 2000).unref(); },
    onData: (listener) => {
      child.stdout.on("data", (chunk: Buffer) => listener(chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => listener(chunk.toString("utf8")));
    },
    onExit: (listener) => {
      child.once("error", () => listener(127));
      child.once("exit", (code, signal) => listener(code ?? (signal ? 1 : 0)));
    },
  };
};

export async function startLoginSession(config: LoadedConfig, options: LoginSessionOptions = {}): Promise<LoginSession> {
  const mode = claudeAuthMode(config);
  const command = await remoteLoginCommand(config);
  await mkdir(claudeHome(config), { recursive: true, mode: 0o700 });
  const child = (options.spawn ?? scriptPty)(command.executable, command.args, command.env);
  // Escapes are stripped from the whole buffer, never per chunk: one may be split between two chunks.
  let raw = "";
  let output = "";
  let rejections = 0;
  let refusals = 0;
  let refused = false;
  let token: string | undefined;
  let succeeded = false;
  let submitted = false;
  let exited = false;
  let settle: NodeJS.Timeout | undefined;
  let nudges: NodeJS.Timeout | undefined;
  let resolveUrl!: (url: string) => void;
  let rejectUrl!: (error: Error) => void;
  const url = new Promise<string>((resolve, reject) => { resolveUrl = resolve; rejectUrl = reject; });
  url.catch(() => undefined);
  let finish!: (outcome: LoginOutcome) => void;
  const done = new Promise<LoginOutcome>((resolve) => { finish = resolve; });
  let linkSeen = false;
  const end = (outcome: LoginOutcome) => {
    clearTimeout(settle);
    clearInterval(nudges);
    if (!linkSeen) rejectUrl(new Error(outcome.ok ? "CLAUDE_LOGIN_FAILED" : outcome.code));
    finish(outcome);
  };
  const outcome = (code: number): LoginOutcome => {
    if (refused && !token && !succeeded) return { ok: false, code: "CLAUDE_LOGIN_CODE_REFUSED" };
    // Once the engine has exited its output is complete, so a token at the very end is whole.
    if (mode === "token") token ??= /sk-ant-oat\d{2}-[A-Za-z0-9_-]{20,}/.exec(output)?.[0];
    if (mode === "token") return token ? { ok: true, token } : { ok: false, code: "CLAUDE_LOGIN_FAILED" };
    return code === 0 || succeeded ? { ok: true } : { ok: false, code: "CLAUDE_LOGIN_FAILED" };
  };
  child.onData((chunk) => {
    raw = (raw + chunk).slice(-outputLimit);
    output = raw.replace(ansi, "");
    if (!linkSeen) {
      const link = linkPattern.exec(output)?.[0];
      if (link) { linkSeen = true; resolveUrl(link); }
    }
    if (!submitted) return;
    const invalid = output.match(rejectedPattern)?.length ?? 0;
    if (invalid > rejections) { rejections = invalid; submitted = false; options.onCodeRejected?.(); return; }
    if ((output.match(refusedPattern)?.length ?? 0) > refusals && !succeeded) { refused = true; child.kill(); return; }
    if (mode === "token") token ??= tokenPattern.exec(output)?.[0];
    if (!succeeded && (successPattern.test(output) || token)) {
      succeeded = true;
      // The engine may wait for a key press before it exits; if it still runs, it is ended.
      nudges = setInterval(() => { if (!exited) child.write("\r"); }, 1000);
      settle = setTimeout(() => { if (!exited) child.kill(); }, options.settleMs ?? 15_000);
    }
  });
  child.onExit((code) => { exited = true; end(outcome(code)); });
  return {
    mode, url, done,
    submit(code) {
      if (exited) return;
      rejections = output.match(rejectedPattern)?.length ?? 0;
      refusals = output.match(refusedPattern)?.length ?? 0;
      submitted = true;
      child.write(code.replace(/[\r\n]/g, ""));
      setTimeout(() => { if (!exited) child.write("\r"); }, 200);
    },
    cancel() { if (!exited) child.kill(); },
  };
}

export interface ClaudeAuthStatus { loggedIn: boolean; authMethod: string }
/**
 * `claude auth status` with the service environment. It reads the stored login only: a long-lived token
 * counts as logged in even when the server would refuse it.
 */
export async function claudeAuthStatus(config: LoadedConfig): Promise<ClaudeAuthStatus> {
  const executable = await pinnedClaudePath();
  const env = claudeEnvironment(config);
  return new Promise((resolve) => {
    const child = spawn(executable, ["auth", "status"], { env, stdio: ["ignore", "pipe", "ignore"], shell: false });
    let text = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.stdout.on("data", (chunk: Buffer) => { if (text.length < 64 * 1024) text += chunk.toString("utf8"); });
    child.once("error", () => { clearTimeout(timer); resolve({ loggedIn: false, authMethod: "unavailable" }); });
    child.once("close", () => {
      clearTimeout(timer);
      try {
        const value = JSON.parse(text) as { loggedIn?: unknown; authMethod?: unknown };
        resolve({ loggedIn: value.loggedIn === true, authMethod: typeof value.authMethod === "string" ? value.authMethod : "none" });
      } catch { resolve({ loggedIn: false, authMethod: "unavailable" }); }
    });
  });
}
