import { constants } from "node:fs";
import { access, lstat } from "node:fs/promises";
import { z } from "zod";
import { isWithin } from "../core-api.js";

export const GIT_SYNC_DEFAULTS = Object.freeze({ failureNoticeMinutes: 30, branch: "main", intervalMinutes: 5 });

const nonempty = z.string().trim().min(1);
/** Raw strings (no trim): whitespace in a URL or branch is an error, not something to repair silently. */
const raw = z.string().min(1).max(512);

const workspaceSchema = z.object({
  repository: raw,
  branch: raw.optional(),
  keyPath: nonempty,
  intervalMinutes: z.number().int().min(1).max(1440).optional(),
  /** Extra glob patterns (`*`, `**`, `?`) never sent to the repository. */
  holdBack: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
}).strict();

/** `modules["git-sync"].settings` (contracts/config.md). */
export const gitSyncSchema = z.object({
  failureNoticeMinutes: z.number().int().min(5).max(1440).optional(),
  /** Replaces the built-in GitHub host keys (for other hosts). */
  knownHostsPath: nonempty.optional(),
  workspaces: z.record(z.string().min(1).max(64), workspaceSchema),
}).strict();
export type GitSyncConfig = z.infer<typeof gitSyncSchema>;

export interface CoreWorkspace { id: string; name: string; path: string; ownerUserId: number }
export interface WorkspaceCoreInput {
  workspaces: readonly CoreWorkspace[];
  managedRoots: readonly string[];
  resolveFromConfig(path: string): string;
}

export interface ResolvedWorkspace {
  ok: true;
  id: string;
  name: string;
  root: string;
  ownerUserId: number;
  /** As configured; used for every network call. */
  repository: string;
  /** `repositoryIdentity(repository)`, for comparing with an existing `origin`. */
  url: string;
  branch: string;
  /** Absolute. */
  keyPath: string;
  intervalMs: number;
  holdBack: string[];
}
export interface InvalidWorkspace { ok: false; id: string; code: string }
export type WorkspaceResult = ResolvedWorkspace | InvalidWorkspace;

/** Module-level settings with defaults; `knownHostsPath` resolved from the config directory. */
export function moduleSettings(settings: GitSyncConfig, core: Pick<WorkspaceCoreInput, "resolveFromConfig">):
{ failureNoticeMs: number; knownHostsPath?: string } {
  return {
    failureNoticeMs: (settings.failureNoticeMinutes ?? GIT_SYNC_DEFAULTS.failureNoticeMinutes) * 60_000,
    ...(settings.knownHostsPath ? { knownHostsPath: core.resolveFromConfig(settings.knownHostsPath) } : {}),
  };
}

/**
 * Per-workspace checks that need no disk access (FR-001–003): a bad entry fails only that workspace. The key
 * file itself is checked by `checkKey` before every cycle, since the owner fixes it on disk.
 */
export function validateWorkspaces(settings: GitSyncConfig, core: WorkspaceCoreInput): WorkspaceResult[] {
  return Object.entries(settings.workspaces).map(([id, entry]): WorkspaceResult => {
    const workspace = core.workspaces.find((candidate) => candidate.id === id);
    if (!workspace) return { ok: false, id, code: "GIT_SYNC_WORKSPACE_UNKNOWN" };
    if (!parseRepository(entry.repository)) return { ok: false, id, code: "GIT_SYNC_REPOSITORY_INVALID" };
    const branch = entry.branch ?? GIT_SYNC_DEFAULTS.branch;
    if (!isValidBranch(branch)) return { ok: false, id, code: "GIT_SYNC_BRANCH_INVALID" };
    const keyPath = core.resolveFromConfig(entry.keyPath);
    if ([...core.workspaces.map((other) => other.path), ...core.managedRoots].some((root) => isWithin(root, keyPath))) {
      return { ok: false, id, code: "GIT_SYNC_KEY_INSIDE_WORKSPACE" };
    }
    // ssh expands `%` and `${…}` in identity paths; such a path can never name the file.
    if (/[%$"\p{Cc}]/u.test(keyPath)) return { ok: false, id, code: "GIT_SYNC_KEY_UNREADABLE" };
    return {
      ok: true, id, name: workspace.name, root: workspace.path, ownerUserId: workspace.ownerUserId,
      repository: entry.repository, url: repositoryIdentity(entry.repository), branch, keyPath,
      intervalMs: (entry.intervalMinutes ?? GIT_SYNC_DEFAULTS.intervalMinutes) * 60_000,
      holdBack: [...entry.holdBack ?? []],
    };
  });
}

/** S7: `knownHostsPath` inside a workspace (where an agent could edit it). */
export function knownHostsInsideWorkspace(path: string, core: { workspaces: readonly { path: string }[]; ownerWorkspaces?: readonly string[] }): boolean {
  return [...core.workspaces.map((workspace) => workspace.path), ...core.ownerWorkspaces ?? []].some((root) => isWithin(root, path));
}

/** Stats the key (never reads it): a regular file, not a symlink, readable, without group/other permission bits. */
export async function checkKey(path: string): Promise<{ ok: true } | { ok: false; code: string }> {
  let stat;
  try { stat = await lstat(path); }
  catch (error) {
    return { ok: false, code: (error as NodeJS.ErrnoException).code === "ENOENT" ? "GIT_SYNC_KEY_MISSING" : "GIT_SYNC_KEY_UNREADABLE" };
  }
  if (stat.isSymbolicLink()) return { ok: false, code: "GIT_SYNC_KEY_PERMISSIONS" };
  if (!stat.isFile()) return { ok: false, code: "GIT_SYNC_KEY_UNREADABLE" };
  if ((stat.mode & 0o077) !== 0) return { ok: false, code: "GIT_SYNC_KEY_PERMISSIONS" };
  try { await access(path, constants.R_OK); }
  catch { return { ok: false, code: "GIT_SYNC_KEY_UNREADABLE" }; }
  return { ok: true };
}

interface Repository { host: string; port?: number; owner: string; name: string }

const SEGMENT = "([A-Za-z0-9_.][A-Za-z0-9_.-]*)";
const HOST = "([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)";
const SCP = new RegExp(`^git@${HOST}:${SEGMENT}/${SEGMENT}$`);
const SSH = new RegExp(`^ssh://git@${HOST}(?::([0-9]{1,5}))?/${SEGMENT}/${SEGMENT}/?$`);

/** Only `git@host:owner/repo(.git)` and `ssh://git@host[:port]/owner/repo(.git)`. */
function parseRepository(url: string): Repository | undefined {
  const scp = SCP.exec(url);
  const ssh = scp ? undefined : SSH.exec(url);
  const match = scp ?? ssh;
  if (!match) return undefined;
  const host = match[1]!;
  const port = ssh?.[2] === undefined ? undefined : Number(ssh[2]);
  const owner = scp ? match[2]! : match[3]!;
  const name = (scp ? match[3]! : match[4]!).replace(/\.git$/, "");
  if (port !== undefined && (port < 1 || port > 65_535)) return undefined;
  if ([owner, name].some((part) => part === "" || part === "." || part === "..")) return undefined;
  return { host: host.toLowerCase(), ...(port === undefined || port === 22 ? {} : { port }), owner, name };
}

export function isValidRepository(url: string): boolean {
  return parseRepository(url) !== undefined;
}

/**
 * Comparable identity: `git@github.com:o/r.git` ≡ `ssh://git@GitHub.com:22/o/r/` → `ssh://git@github.com/o/r`.
 * Anything else (e.g. a local path) only loses a trailing slash and `.git`.
 */
export function repositoryIdentity(url: string): string {
  const parsed = parseRepository(url.trim());
  if (!parsed) return url.trim().replace(/\/+$/, "").replace(/\.git$/, "");
  return `ssh://git@${parsed.host}${parsed.port === undefined ? "" : `:${parsed.port}`}/${parsed.owner}/${parsed.name}`;
}

/** `git check-ref-format --branch` rules, in code. */
export function isValidBranch(branch: string): boolean {
  if (branch === "" || branch.length > 200 || branch === "@" || branch === "HEAD") return false;
  if (/[\p{Cc} ~^:?*[\\]/u.test(branch)) return false;
  if (branch.includes("..") || branch.includes("@{") || branch.includes("//")) return false;
  if (branch.startsWith("-") || branch.startsWith("/") || branch.endsWith("/") || branch.endsWith(".")) return false;
  return branch.split("/").every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"));
}
