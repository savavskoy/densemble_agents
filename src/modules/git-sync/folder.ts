import { lstat, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { DiagnosticSink } from "../core-api.js";
import { GitError, unsafeConfigKeys, type Git } from "./git.js";
import { repositoryIdentity, type ResolvedWorkspace } from "./settings.js";
import type { RebaseMarker } from "./state.js";

/** Folder states at start (research R10); the folder is never overwritten or "fixed". */

export const HOLDBACK_STASH = "densemble-holdback";

export type FolderResult = { state: "ready" } | { state: "failing" | "paused"; code: string };

const codeOf = (error: unknown) => error instanceof GitError ? error.code : "GIT_SYNC_GIT_FAILED";

/**
 * A repository whose own config holds anything outside the allowlist (`unsafeConfigKeys`: filters, drivers,
 * `include`, `insteadOf`, `pushurl`, `core.worktree`, hooks, …) is never synced: `GIT_SYNC_REPOSITORY_CONFIG_UNSAFE`,
 * else null.
 */
export async function unsafeConfig(git: Git): Promise<string | null> {
  return unsafeConfigKeys(await git.localConfig()).length > 0 ? "GIT_SYNC_REPOSITORY_CONFIG_UNSAFE" : null;
}

/** `origin` (normalised) and the current branch match the settings; detached `HEAD` does not. */
export async function matchesSettings(git: Git, ws: Pick<ResolvedWorkspace, "url" | "branch">): Promise<boolean> {
  return await originMatches(git, ws) && await git.currentBranch() === ws.branch;
}

async function originMatches(git: Git, ws: Pick<ResolvedWorkspace, "url">): Promise<boolean> {
  const origin = await git.originUrl();
  return origin !== null && repositoryIdentity(origin) === ws.url;
}

/**
 * empty → clone; own `.git` folder with the configured origin and branch → ready (caller then runs `recover`);
 * other origin/branch or unsafe config → paused; anything else non-empty → failing, untouched.
 */
export async function prepareFolder(git: Git, ws: Pick<ResolvedWorkspace, "root" | "url" | "branch">): Promise<FolderResult> {
  try {
    let entries: string[];
    try { entries = await readdir(ws.root); }
    catch { return { state: "failing", code: "GIT_SYNC_FOLDER_MISSING" }; }
    if (entries.length === 0) {
      await git.clone();
      return { state: "ready" };
    }
    // A `.git` file (gitdir link) or symlink could point Git anywhere: not adopted.
    const dotGit = await lstat(join(ws.root, ".git")).catch(() => null);
    if (!dotGit?.isDirectory()) return { state: "failing", code: "GIT_SYNC_FOLDER_NOT_REPOSITORY" };
    // Before anything else reads it: e.g. `core.worktree` would make the repository look like another folder's.
    if (await unsafeConfig(git)) return { state: "paused", code: "GIT_SYNC_REPOSITORY_CONFIG_UNSAFE" };
    if (!await git.isRepository()) return { state: "failing", code: "GIT_SYNC_FOLDER_NOT_REPOSITORY" };
    if (!await originMatches(git, ws)) return { state: "paused", code: "GIT_SYNC_CONFIG_MISMATCH" };
    // Mid-rebase (detached `HEAD`) after a crash: the first cycle tells Densemble's own rebase from anything else.
    if (await git.currentBranch() !== ws.branch && !await git.rebaseInProgress()) return { state: "paused", code: "GIT_SYNC_CONFIG_MISMATCH" };
    return { state: "ready" };
  } catch (error) {
    return { state: "failing", code: codeOf(error) };
  }
}

export interface Leftovers {
  /** Repairs made (stale lock removed, own rebase aborted, hold-back stash popped). */
  count: number;
  /** `GIT_SYNC_REPOSITORY_STATE_UNEXPECTED` or `GIT_SYNC_STASH_CONFLICT`: the sync must not go on. */
  code?: string;
  /** No rebase of Densemble's is in progress any more: the caller drops its marker. */
  markerDone: boolean;
}

/**
 * Leftovers of an interrupted cycle, checked at the start of every cycle under the exclusive hold (research R11):
 * a stale `index.lock` (`lock`: first cycle only, when the module is the only Git user) is removed; a rebase in
 * progress is aborted only when it is Densemble's own — its `onto` and `orig-head` match `marker` — and anything
 * else (a rebase nobody recorded, a merge) is never continued or aborted: `GIT_SYNC_REPOSITORY_STATE_UNEXPECTED`.
 * Then the hold-back stash is popped; a pop that conflicts keeps the entry: `GIT_SYNC_STASH_CONFLICT`.
 */
export async function settleLeftovers(git: Git, marker: RebaseMarker | undefined, options: { lock?: boolean } = {}): Promise<Leftovers> {
  let count = 0;
  const lock = join(git.root, ".git", "index.lock");
  if (options.lock && (await lstat(lock).catch(() => null))?.isFile()) { await unlink(lock); count += 1; }
  const rebase = await git.rebaseState();
  if (rebase) {
    const ours = marker !== undefined && rebase.onto === marker.onto && rebase.origHead === marker.origHead;
    if (!ours) return { count, code: "GIT_SYNC_REPOSITORY_STATE_UNEXPECTED", markerDone: false };
    await git.rebaseAbort();
    if (await git.rebaseInProgress()) return { count, code: "GIT_SYNC_REBASE_STUCK", markerDone: false };
    count += 1;
  }
  if (await git.mergeInProgress()) return { count, code: "GIT_SYNC_REPOSITORY_STATE_UNEXPECTED", markerDone: true };
  for (let n = 0; n < 10 && await git.stashCount(HOLDBACK_STASH) > 0; n += 1) {
    try { if (await git.stashPop(HOLDBACK_STASH)) count += 1; }
    catch (error) {
      if (codeOf(error) !== "GIT_SYNC_STASH_CONFLICT") throw error;
      return { count, code: "GIT_SYNC_STASH_CONFLICT", markerDone: true };
    }
  }
  return { count, markerDone: true };
}

/** `settleLeftovers` for a first cycle, recording `GIT_SYNC_RECOVERED` when it repaired anything. */
export async function recover(git: Git, report?: { diagnostics: DiagnosticSink; workspace: string; marker?: RebaseMarker }): Promise<Leftovers> {
  const result = await settleLeftovers(git, report?.marker, { lock: true });
  if (result.count > 0) report?.diagnostics.record("GIT_SYNC_RECOVERED", { workspace: report.workspace, count: result.count });
  return result;
}
