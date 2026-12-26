import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { LoadedConfig } from "../config/index.js";
import { claudePackage, enginePath } from "../platform/engines.js";
import { claudeOAuthToken } from "./claude-auth.js";
import { RuntimeError } from "./contracts.js";
import { enginePlatform } from "./platform.js";
import type { ServiceSkill } from "./skills.js";

export const CLAUDE_SDK_VERSION = "0.3.305";
export const CLAUDE_CODE_VERSION = "2.1.305";
export const pluginName = "densemble";
const sessionIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

/** The service-owned CLAUDE_CONFIG_DIR; it never falls back to the interactive ~/.claude. */
export function claudeHome(config: LoadedConfig): string {
  const home = config.config.claudeCode?.homePath;
  if (!home) throw new RuntimeError("CLAUDE_CODE_NOT_CONFIGURED");
  return home;
}

/** Resolve the pinned native binary bundled with the pinned SDK, never a global `claude` launcher. */
export async function pinnedClaudePath(): Promise<string> {
  const platform = enginePlatform();
  let manifest: string;
  let sdkEntry: string;
  try {
    manifest = fileURLToPath(import.meta.resolve(`${claudePackage(platform)}/package.json`));
    sdkEntry = fileURLToPath(import.meta.resolve("@anthropic-ai/claude-agent-sdk"));
  } catch { throw new RuntimeError("CLAUDE_ENGINE_UNAVAILABLE"); }
  const native = JSON.parse(await readFile(manifest, "utf8")) as { version: string };
  const sdk = JSON.parse(await readFile(join(dirname(sdkEntry), "package.json"), "utf8")) as { version: string; claudeCodeVersion?: string };
  if (native.version !== CLAUDE_SDK_VERSION || sdk.version !== CLAUDE_SDK_VERSION || sdk.claudeCodeVersion !== CLAUDE_CODE_VERSION) {
    throw new RuntimeError("RUNTIME_VERSION_MISMATCH");
  }
  const binary = join(dirname(manifest), "claude");
  try {
    const stat = await lstat(binary);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("unsafe");
  } catch { throw new RuntimeError("CLAUDE_ENGINE_UNAVAILABLE"); }
  return binary;
}

/**
 * The account name the Claude login is stored under (the macOS Keychain looks it up by name). A container may
 * run under a UID with no passwd entry, where `userInfo()` throws; the login is then a file and any name works.
 */
export function serviceUser(): string {
  try { return userInfo().username; } catch { return process.env.USER || "densemble"; }
}

/**
 * A complete environment: nothing ambient (API keys, tokens, interactive config dirs) is inherited. The only
 * credential it carries is the configured long-lived token (`claudeCode.oauthTokenSecret`), read fresh each time.
 */
export function claudeEnvironment(config: LoadedConfig): Record<string, string> {
  const home = process.env.HOME;
  if (!home) throw new RuntimeError("AUTH_HOME_REQUIRED");
  // The macOS Keychain login is looked up by account name; without USER the service login is invisible.
  // On Linux the login is a file in CLAUDE_CONFIG_DIR, and USER is harmless.
  const user = serviceUser();
  const token = claudeOAuthToken(config);
  return {
    HOME: home, USER: user, LOGNAME: user, CLAUDE_CONFIG_DIR: claudeHome(config),
    TMPDIR: join(config.config.runtimeDataPath, "scratch"),
    PATH: enginePath(enginePlatform()),
    LANG: "en_US.UTF-8", GH_PROMPT_DISABLED: "1",
    DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1",
    CLAUDE_AGENT_SDK_CLIENT_APP: "densemble",
    ...(token ? { CLAUDE_CODE_OAUTH_TOKEN: token.token } : {}),
  };
}

/** The service-owned folder of skill plugins; each plugin is a content-addressed directory of skill symlinks. */
function pluginsRoot(config: LoadedConfig): string {
  return join(claudeHome(config), `${pluginName}-plugins`);
}

async function removeOwned(path: string): Promise<void> {
  try {
    if ((await lstat(path)).isSymbolicLink()) throw new RuntimeError("CLAUDE_PLUGIN_UNSAFE");
    await rm(path, { recursive: true });
  } catch (error) {
    if (error instanceof RuntimeError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new RuntimeError("CLAUDE_PLUGIN_UNSAFE");
  }
}

/** Drop the plugins of an earlier service run, including the single pre-016 plugin. Only service-owned paths go. */
export async function resetSkillPlugins(config: LoadedConfig): Promise<void> {
  const home = claudeHome(config);
  if (await realpath(home) !== home) throw new RuntimeError("CLAUDE_HOME_UNSAFE");
  await removeOwned(join(home, `${pluginName}-plugin`));
  await removeOwned(pluginsRoot(config));
  await mkdir(pluginsRoot(config), { mode: 0o700 });
}

/** The plugin name a workspace's skills carry in a session: plain for its own workspace, with the id for a linked one. */
export function skillPluginName(set: { id: string; own: boolean }): string {
  return set.own ? pluginName : `${pluginName}-${set.id}`;
}

/**
 * The plugin that exposes one workspace's skills to Claude Code. Skills are symlinked, not copied, so the
 * workspace stays their only source. A plugin directory is named by its content and never changed once
 * written, so a new skill set gets a new directory and sessions already running keep theirs.
 */
export async function writeSkillPlugin(config: LoadedConfig, name: string, skills: ServiceSkill[]): Promise<string> {
  const root = pluginsRoot(config);
  const path = join(root, createHash("sha256").update(JSON.stringify({ name, skills })).digest("hex").slice(0, 16));
  try {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new RuntimeError("CLAUDE_PLUGIN_UNSAFE");
    return path;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const staging = await mkdtemp(join(root, ".staging-"));
  try {
    await mkdir(join(staging, ".claude-plugin"), { mode: 0o700 });
    await mkdir(join(staging, "skills"), { mode: 0o700 });
    await writeFile(join(staging, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name, version: "1.0.0", description: "Densemble workspace skills" }), { mode: 0o600 });
    for (const skill of skills) await symlink(skill.path, join(staging, "skills", skill.name), "dir");
    await rename(staging, path);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    // Another session wrote the same plugin first: its content is identical.
    if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
  return path;
}

/** Workspace-level instructions that Copilot loads from `instructionDirectories`, read explicitly. */
export async function workspaceInstructions(workspace: string): Promise<{ source: string; text: string }[]> {
  const result: { source: string; text: string }[] = [];
  for (const source of ["AGENTS.md", join(".github", "copilot-instructions.md")]) {
    const path = join(workspace, source);
    try {
      const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024) continue;
      if (await realpath(path) !== resolve(path)) continue;
      result.push({ source, text: await readFile(path, "utf8") });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new RuntimeError("WORKSPACE_INSTRUCTIONS_UNREADABLE");
    }
  }
  return result;
}

async function entries(directory: string): Promise<import("node:fs").Dirent[]> {
  try {
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(directory) !== directory) throw new RuntimeError("SESSION_HISTORY_UNSAFE");
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
async function owned(path: string): Promise<string | null> {
  try {
    const stat = await lstat(path);
    if (stat.isSymbolicLink() || await realpath(path) !== path) throw new RuntimeError("SESSION_HISTORY_UNSAFE");
    return path;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** The transcript that proves a session has history: `<home>/projects/<project>/<uuid>.jsonl`. */
export async function claudeTranscripts(home: string, sessionId: string): Promise<string[]> {
  if (!sessionIdPattern.test(sessionId)) throw new RuntimeError("UNOWNED_PROVIDER_SESSION");
  const projects = join(home, "projects");
  const found: string[] = [];
  for (const project of await entries(projects)) {
    if (!project.isDirectory()) continue;
    const path = await owned(join(projects, project.name, `${sessionId}.jsonl`));
    if (path) found.push(path);
  }
  return found;
}

/**
 * Every service-owned path Claude Code keys by this session ID: transcript and subagent transcripts, edit
 * backups, session environment, todos and debug log. Nothing is matched by prefix beyond the exact ID.
 */
export async function claudeHistory(home: string, sessionId: string): Promise<string[]> {
  const found = await claudeTranscripts(home, sessionId);
  const projects = join(home, "projects");
  for (const project of await entries(projects)) {
    if (!project.isDirectory()) continue;
    const path = await owned(join(projects, project.name, sessionId));
    if (path) found.push(path);
  }
  for (const path of [join(home, "file-history", sessionId), join(home, "session-env", sessionId), join(home, "debug", `${sessionId}.txt`)]) {
    if (await owned(path)) found.push(path);
  }
  for (const entry of await entries(join(home, "todos"))) {
    if (entry.name === `${sessionId}.json` || (entry.name.startsWith(`${sessionId}-agent-`) && entry.name.endsWith(".json"))) {
      const path = await owned(join(home, "todos", entry.name));
      if (path) found.push(path);
    }
  }
  return found;
}
