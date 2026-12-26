import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { currentSecret, type LoadedConfig } from "../config/index.js";
import { RuntimeError } from "./contracts.js";

/**
 * How the service's Claude Code signs in. `file`: the refreshing login in `<homePath>/.credentials.json`
 * (`claude auth login`). `token`: a long-lived `claude setup-token` token passed as CLAUDE_CODE_OAUTH_TOKEN,
 * which Claude Code never refreshes, so parallel sessions cannot invalidate it.
 */
export type ClaudeAuthMode = "file" | "token";
export type ClaudeTokenSource = "secret" | "minted";

/** A token minted from Telegram; the secrets file is read-only in the container, so it lives in the Claude home. */
const mintedFile = "densemble-oauth-token.json";

export function claudeAuthMode(config: LoadedConfig): ClaudeAuthMode {
  return config.config.claudeCode?.oauthTokenSecret === undefined ? "file" : "token";
}

function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
function mintedPath(config: LoadedConfig): string {
  return join(config.config.claudeCode!.homePath, mintedFile);
}

/**
 * The token in use, read fresh on every call. A minted token replaces the configured secret only while that
 * secret is unchanged: a token put into secrets.local.json by hand always wins over an older minted one.
 */
export function claudeOAuthToken(config: LoadedConfig): { token: string; source: ClaudeTokenSource } | undefined {
  const reference = config.config.claudeCode?.oauthTokenSecret;
  if (reference === undefined) return undefined;
  let secret: string;
  try { secret = currentSecret(config.config, reference); }
  catch { throw new RuntimeError("CLAUDE_LOGIN_REQUIRED"); }
  const minted = readMinted(config);
  if (minted && minted.replaces === fingerprint(secret)) return { token: minted.token, source: "minted" };
  return { token: secret, source: "secret" };
}

function readMinted(config: LoadedConfig): { token: string; replaces: string } | undefined {
  const path = mintedPath(config);
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
    const value = JSON.parse(readFileSync(path, "utf8")) as { token?: unknown; replaces?: unknown };
    return typeof value.token === "string" && value.token.trim() === value.token && value.token &&
      typeof value.replaces === "string" ? { token: value.token, replaces: value.replaces } : undefined;
  } catch { return undefined; }
}

/** Stores a freshly minted token (0600, atomic) so new Claude Code processes use it without a restart. */
export async function saveMintedToken(config: LoadedConfig, token: string): Promise<void> {
  const reference = config.config.claudeCode?.oauthTokenSecret;
  if (reference === undefined || !token || token.trim() !== token) throw new RuntimeError("CLAUDE_LOGIN_FAILED");
  const path = mintedPath(config);
  const replaces = fingerprint(currentSecret(config.config, reference));
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify({ token, replaces }));
      await handle.sync();
    } finally { await handle.close(); }
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

/**
 * What the refreshing login file says, without exposing any value: `cleared` is what Claude Code writes after
 * the server rejected the refresh token (`invalid_grant`), and only a new login fixes it.
 */
export function claudeCredentialsState(config: LoadedConfig): "missing" | "cleared" | "present" {
  try {
    const value = JSON.parse(readFileSync(join(config.config.claudeCode!.homePath, ".credentials.json"), "utf8")) as
      { claudeAiOauth?: { refreshToken?: unknown; accessToken?: unknown } };
    const oauth = value.claudeAiOauth;
    if (!oauth) return "missing";
    return oauth.refreshToken || oauth.accessToken ? "present" : "cleared";
  } catch { return "missing"; }
}
