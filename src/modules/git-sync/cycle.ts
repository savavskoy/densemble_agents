import { constants, lstatSync } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { isWithin, type DiagnosticSink } from "../core-api.js";
import { HOLDBACK_STASH, matchesSettings, settleLeftovers, unsafeConfig } from "./folder.js";
import { backupRefName, COMMITTER, GitError, type Git } from "./git.js";
import { contentHash, fileHash, heldByName, SCAN_LIMIT, scanContent, secretCheck } from "./secrets.js";
import { checkKey, type ResolvedWorkspace } from "./settings.js";
import {
  RECENT_RUNS, sameFailure, type ConflictRecord, type HeldBack, type RebaseMarker, type RecordPatch, type RunRecord, type WorkspaceRecord,
} from "./state.js";

/**
 * One sync cycle of one workspace (contracts/sync-cycle.md steps 2–10). The caller holds `gate.exclusive(root)`;
 * merge requests for the returned `newConflicts` are the caller's (step 11).
 */

export const MAX_PUSH_ATTEMPTS = 3;
export const AGENT_EMAIL_DOMAIN = "agents.densemble.invalid";
const REWRITTEN = "GIT_SYNC_HISTORY_REWRITTEN";
const MAX_REBASE_STOPS = 10_000;
/** Codes that pause (no network until the cause is gone); everything else is `failing`. */
const PAUSING = new Set([REWRITTEN, "GIT_SYNC_CONFIG_MISMATCH", "GIT_SYNC_REPOSITORY_CONFIG_UNSAFE",
  "GIT_SYNC_REPOSITORY_STATE_UNEXPECTED", "GIT_SYNC_SECRET_IN_HISTORY"]);
export const stateForCode = (code: string): "paused" | "failing" => PAUSING.has(code) ? "paused" : "failing";

export type CycleWorkspace = Pick<ResolvedWorkspace, "id" | "root" | "url" | "branch" | "keyPath" | "holdBack">;

export interface CycleInput {
  git: Git;
  ws: CycleWorkspace;
  /** This workspace's record before the cycle (undefined: first cycle). */
  record?: WorkspaceRecord | undefined;
  diagnostics: DiagnosticSink;
  now?: () => number;
  /** `git-sync_resume`: replay local work since `lastRemoteHead` onto a rewritten remote history. */
  adoptRewrite?: boolean;
  checkKey?: (path: string) => Promise<{ ok: true } | { ok: false; code: string }>;
  /** known_hosts still as configured (the built-in file is rewritten when changed); a failure is its code. */
  checkKnownHosts?: () => Promise<{ ok: true } | { ok: false; code: string }>;
  maxPushAttempts?: number;
  /**
   * Saves these fields of the workspace record at once (the rebase marker and held-back files, before a rebase);
   * false when the state file could not be written (the rebase is then not started).
   */
  persist?: (patch: RecordPatch) => Promise<boolean>;
  /**
   * Stop: checked between steps and between rebase stops (`GIT_SYNC_ABORTED`; a rebase is then aborted cleanly).
   * Network calls end through the Git handle's own signal; local Git work is never killed half-way.
   */
  signal?: AbortSignal;
  /** First cycle after start: a stale `index.lock` is removed too. */
  firstCycle?: boolean;
}

export interface CycleResult {
  record: WorkspaceRecord; pushed: number; pulled: number; newConflicts: ConflictRecord[];
  /** The cycle got past integration (its result must be kept even when stopped right after). */
  integrated?: boolean;
}

const codeOf = (error: unknown) => error instanceof GitError ? error.code : "GIT_SYNC_GIT_FAILED";

/** `YYYYMMDD-HHmm` in UTC. */
function stamp(date: Date): string {
  const iso = date.toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}`;
}

/** File-name-safe agent id; `densemble` when none. */
export function copyAgent(agentId: string | undefined): string {
  const safe = (agentId ?? "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return safe || "densemble";
}

/** `<dir>/<stem>.conflict-<agent>-<YYYYMMDD-HHmm, UTC><ext>`, with `-2`, `-3`, … while `exists` says it is taken. */
export function copyName(file: string, agentId: string | undefined, date: Date, exists: (path: string) => boolean): string {
  const dir = posix.dirname(file);
  const base = posix.basename(file);
  const ext = posix.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  for (let n = 1; n <= 10_000; n += 1) {
    const name = `${stem}.conflict-${copyAgent(agentId)}-${stamp(date)}${n > 1 ? `-${n}` : ""}${ext}`;
    const path = dir === "." ? name : `${dir}/${name}`;
    if (!exists(path)) return path;
  }
  throw new GitError("GIT_SYNC_GIT_FAILED");
}

const clean = (value: string, fallback: string) => value.replace(/[\p{Cc}<>]/gu, " ").replace(/\s+/g, " ").trim() || fallback;
const agentEmail = (agentId: string) => `${agentId.replace(/[^A-Za-z0-9._-]+/g, "-") || "agent"}@${AGENT_EMAIL_DOMAIN}`;
const agentPerson = (run: RunRecord) => `${clean(run.agentName, run.agentId)} <${agentEmail(run.agentId)}>`;

/** Author and message of the commit for these ended runs (research R6, data-model "Sent change"). */
export function commitFor(runs: readonly RunRecord[]): { authorName: string; authorEmail: string; message: string } {
  const ordered = [...runs].sort((a, b) => a.endedAt - b.endedAt);
  const last = ordered.at(-1);
  if (!last) {
    return { authorName: COMMITTER.name, authorEmail: COMMITTER.email,
      message: "Densemble: update\n\nDensemble-Note: changes found outside an agent run\n" };
  }
  const distinct = (values: string[]) => [...new Set(values)];
  const trailers = [
    ...distinct(ordered.map((run) => run.proactive ? "(scheduled check)" : clean(run.requester, "a user"))).map((name) => `Requested-by: ${name}`),
    ...distinct(ordered.filter((run) => run.agentId !== last.agentId).map(agentPerson)).map((person) => `Co-authored-by: ${person}`),
    ...ordered.map((run) => `Densemble-Run: ${clean(run.runId, "unknown")}`),
  ];
  return { authorName: clean(last.agentName, last.agentId), authorEmail: agentEmail(last.agentId),
    message: `${clean(last.agentName, last.agentId)}: update from Telegram request\n\n${trailers.join("\n")}\n` };
}

/** The run behind a replayed commit: its `Densemble-Run:` trailers matched to remembered runs, author's agent first. */
export function runOfCommit(commit: { authorEmail: string; message: string } | null, runs: readonly RunRecord[]):
{ run?: RunRecord; agentId?: string } {
  if (!commit) return {};
  const emailAgent = commit.authorEmail.endsWith(`@${AGENT_EMAIL_DOMAIN}`) ? commit.authorEmail.slice(0, -AGENT_EMAIL_DOMAIN.length - 1) : undefined;
  const ids = [...commit.message.matchAll(/^Densemble-Run: (.+)$/gm)].map((match) => match[1]!.trim());
  const known = ids.map((id) => runs.find((run) => run.runId === id)).filter((run): run is RunRecord => run !== undefined);
  const run = known.find((candidate) => agentEmail(candidate.agentId) === commit.authorEmail) ?? known.at(-1);
  const agentId = run?.agentId ?? emailAgent;
  return { ...(run ? { run } : {}), ...(agentId ? { agentId } : {}) };
}

export async function runCycle(input: CycleInput): Promise<CycleResult> {
  const { git, ws, diagnostics } = input;
  const clock = input.now ?? Date.now;
  const started = clock();
  const prev = input.record;
  const record: WorkspaceRecord = { ...structuredClone(prev ?? { state: "starting", code: "GIT_SYNC_STARTING", since: started }), lastAttemptAt: started };
  const newConflicts: ConflictRecord[] = [];
  let pushed = 0;
  let pulled = 0;
  let integrated = false;
  let stashStuck = false;
  const meta = { workspace: ws.id };

  const finish = (state: WorkspaceRecord["state"], code: string): CycleResult => {
    const now = clock();
    const next: WorkspaceRecord = { ...record, state, code, since: prev?.state === state && sameFailure(prev.code, code) ? prev.since : now };
    if (newConflicts.length > 0) {
      next.conflicts = [...record.conflicts ?? [], ...newConflicts];
      diagnostics.record("GIT_SYNC_CONFLICT_COPY", { ...meta, count: newConflicts.length });
    }
    if (code !== "GIT_SYNC_SECRET_IN_HISTORY") delete next.blocked;
    if (pulled > 0) diagnostics.record("GIT_SYNC_PULLED", { ...meta, count: pulled });
    if (state === "in-step") {
      next.lastSuccessAt = now;
      diagnostics.record("GIT_SYNC_CYCLE_DONE", { ...meta, count: pushed });
    } else diagnostics.record(code, meta);
    for (const key of ["heldBack", "pendingRuns", "backups", "recentRuns", "conflicts", "blocked"] as const) {
      if (next[key]?.length === 0) delete next[key];
    }
    return { record: next, pushed, pulled, newConflicts, ...(integrated ? { integrated } : {}) };
  };
  const fail = (code: string) => finish(stateForCode(code), code);
  const hold = (entry: HeldBack) => { record.heldBack = [...(record.heldBack ?? []).filter((held) => held.path !== entry.path), entry]; };
  const stopped = () => { if (input.signal?.aborted) throw new GitError("GIT_SYNC_ABORTED"); };
  /**
   * Rechecked right before every step that adds, rebases or talks to the network (an agent could have swapped
   * `.git` or edited its config since the last check).
   */
  const guard = async () => {
    if (!await git.dotGitIsDirectory()) throw new GitError("GIT_SYNC_FOLDER_NOT_REPOSITORY");
    if (await unsafeConfig(git)) throw new GitError("GIT_SYNC_REPOSITORY_CONFIG_UNSAFE");
  };

  // 3. Never touch a repository that is not the configured one, or whose config can run programs. Leftovers of an
  // interrupted cycle first: Densemble's own rebase leaves a detached `HEAD` that is not a mismatch.
  try {
    await guard();
    const left = await settleLeftovers(git, prev?.rebase, { lock: input.firstCycle === true });
    if (left.markerDone) delete record.rebase;
    if (left.count > 0) diagnostics.record("GIT_SYNC_RECOVERED", { ...meta, count: left.count });
    if (left.code) return fail(left.code);
    if (!await matchesSettings(git, ws)) return fail("GIT_SYNC_CONFIG_MISMATCH");
  } catch (error) { return fail(codeOf(error)); }

  // 4. Commit (also while paused or with a bad key: attribution is kept per run, nothing waits for the network).
  try { await commitLocal(); }
  catch (error) { return fail(codeOf(error)); }

  // 5. A rewritten history stays paused until resumed.
  if (prev?.state === "paused" && prev.code === REWRITTEN && !input.adoptRewrite) return finish("paused", REWRITTEN);

  // 2. Key file and known_hosts (rechecked every cycle; the owner fixes them on disk).
  const key = await (input.checkKey ?? checkKey)(ws.keyPath);
  if (!key.ok) return finish("failing", key.code);
  const hosts = await input.checkKnownHosts?.();
  if (hosts && !hosts.ok) return finish("failing", hosts.code);

  // 6–9.
  const attempts = Math.max(1, input.maxPushAttempts ?? MAX_PUSH_ATTEMPTS);
  try {
    for (let attempt = 1; ; attempt += 1) {
      stopped();
      await guard();
      const remote = await git.fetch();
      if (!remote) return finish("failing", "GIT_SYNC_GIT_FAILED");
      let from: string | undefined;
      const seen = record.lastRemoteHead;
      if (seen && seen !== remote && !await ancestor(seen, remote)) {
        if (!input.adoptRewrite) return finish("paused", REWRITTEN);
        if (await ancestor(seen, "HEAD")) from = seen;
      }
      const { ahead, behind } = await git.aheadBehind();
      if (behind > 0 || from) {
        stopped();
        const moved = await integrate(ahead, from, remote);
        integrated = true;
        pulled += behind;
        // Untracked files moved aside for incoming ones: committed now, unless held back or ignored.
        if (moved.length > 0) await commitPaths(moved);
      }
      record.lastRemoteHead = remote;
      const after = await git.aheadBehind();
      if (after.ahead === 0) break;
      stopped();
      await guard();
      const blocked = await outgoingSecrets();
      if (blocked.length > 0) {
        record.blocked = blocked;
        return finish("paused", "GIT_SYNC_SECRET_IN_HISTORY");
      }
      try {
        await git.push();
        pushed += after.ahead;
        record.lastRemoteHead = (await git.headSha()) ?? remote;
        break;
      } catch (error) {
        const code = codeOf(error);
        if (code !== "GIT_SYNC_NON_FAST_FORWARD") throw error;
        if (attempt >= attempts) return finish("failing", "GIT_SYNC_PUSH_RACE");
      }
    }
  } catch (error) { return fail(codeOf(error)); }
  if (stashStuck) return finish("failing", "GIT_SYNC_STASH_CONFLICT");
  return finish("in-step", "GIT_SYNC_IN_STEP");

  async function ancestor(older: string, newer: string): Promise<boolean> {
    // An unknown object counts as rewritten: pausing is the safe side.
    try { return await git.isAncestor(older, newer); }
    catch { return false; }
  }

  /** Held by a previous cycle as a copy of a held-back file: held while it exists, whatever its name or content. */
  async function stickyHeld(): Promise<HeldBack[]> {
    const kept: HeldBack[] = [];
    for (const entry of record.heldBack ?? []) {
      if (!entry.sticky) continue;
      const stat = await lstat(join(ws.root, entry.path)).catch(() => null);
      if (!stat) continue;
      const hash = stat.isFile() ? await fileHash(join(ws.root, entry.path)).catch(() => undefined) : undefined;
      kept.push({ path: entry.path, sticky: true, ...(hash ? { hash } : {}) });
    }
    return kept;
  }

  /**
   * S4: what is actually staged (the index blobs, not the files read earlier) is scanned right before the commit;
   * every hit is unstaged and held back.
   */
  async function stagedSecrets(): Promise<HeldBack[]> {
    const staged = await git.stagedBlobs();
    const blobs = await git.readBlobs(staged.map((entry) => entry.id), SCAN_LIMIT);
    const hits: HeldBack[] = [];
    for (const { path, id } of staged) {
      const content = blobs.get(id);
      if (heldByName(path, ws.holdBack) || !(content instanceof Buffer) || scanContent(content)) {
        hits.push({ path, ...(content instanceof Buffer ? { hash: contentHash(content) } : {}) });
      }
    }
    if (hits.length > 0) await git.unstage(hits.map((hit) => hit.path));
    return hits;
  }

  /** Step 4: everything except secret-looking paths, attributed from `pendingRuns`. */
  async function commitLocal(): Promise<void> {
    const status = await git.statusPorcelain();
    const paths = [...new Set(status.flatMap((entry) => entry.from === undefined ? [entry.path] : [entry.path, entry.from]))];
    const held = await stickyHeld();
    const sticky = new Set(held.map((entry) => entry.path));
    for (const path of paths) {
      if (sticky.has(path)) continue;
      const check = await secretCheck(ws.root, path, ws.holdBack);
      if (check.secret) held.push({ path, ...(check.hash ? { hash: check.hash } : {}) });
    }
    const heldPaths = new Set(held.map((entry) => entry.path));
    // Left staged by an interrupted cycle: never committed.
    const staged = status.filter((entry) => entry.x !== " " && entry.x !== "?" && (heldPaths.has(entry.path) || heldPaths.has(entry.from ?? "")));
    if (staged.length > 0) await git.unstage(staged.flatMap((entry) => entry.from === undefined ? [entry.path] : [entry.path, entry.from]));
    await guard();
    await git.addAllExcept([...heldPaths]);
    for (const hit of await stagedSecrets()) if (!heldPaths.has(hit.path)) held.push(hit);
    const runs = record.pendingRuns ?? [];
    const sha = await git.commit(commitFor(runs));
    if (sha && runs.length > 0) record.recentRuns = [...record.recentRuns ?? [], ...runs].slice(-RECENT_RUNS);
    delete record.pendingRuns;
    record.heldBack = held;
  }

  /** Commits these (new, untracked) paths as Densemble, after the same staged-content scan. */
  async function commitPaths(paths: readonly string[]): Promise<void> {
    await guard();
    await git.add(paths);
    for (const hit of await stagedSecrets()) hold(hit);
    await git.commit(commitFor([]));
  }

  /** S4: blobs `push` would send; any secret-looking path or content blocks the push. */
  async function outgoingSecrets(): Promise<string[]> {
    const objects = await git.outgoingObjects();
    const sticky = new Set((record.heldBack ?? []).filter((entry) => entry.sticky).map((entry) => entry.path));
    const blobs = await git.readBlobs(objects.map((object) => object.id), SCAN_LIMIT);
    const hits = new Set<string>();
    for (const { id, path } of objects) {
      const content = blobs.get(id);
      if (content === undefined) continue;
      if (sticky.has(path) || heldByName(path, ws.holdBack) || content === "large" || scanContent(content)) hits.add(path);
    }
    return [...hits].sort();
  }

  /** S6: the real parent folder of `rel` (created when missing) is inside the workspace; never follows a symlink out. */
  async function insideParent(rel: string, create: boolean): Promise<string> {
    const target = join(ws.root, rel);
    const rootReal = await realpath(ws.root);
    let existing = dirname(target);
    while (!await lstat(existing).catch(() => null)) existing = dirname(existing);
    if (!isWithin(rootReal, await realpath(existing))) throw new GitError("GIT_SYNC_PATH_OUTSIDE_WORKSPACE");
    if (create && existing !== dirname(target)) await mkdir(dirname(target), { recursive: true });
    if (!isWithin(rootReal, await realpath(dirname(target)).catch(() => "/"))) throw new GitError("GIT_SYNC_PATH_OUTSIDE_WORKSPACE");
    return target;
  }

  /** New file, never through a symlink or over an existing file. */
  async function writeInside(rel: string, content: Buffer, mode: number): Promise<void> {
    const target = await insideParent(rel, true);
    const handle = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
    try { await handle.writeFile(content); } finally { await handle.close(); }
  }

  async function removeInside(rel: string): Promise<void> {
    await rm(await insideParent(rel, false), { force: true });
  }

  /**
   * Step 8: rebase local work onto the fetched remote. Held-back files are stashed around it (a held-back file the
   * repository changed: its local version becomes a sticky held-back conflict copy and the path follows the
   * repository); untracked files an incoming file would replace are moved aside as conflict copies (returned when
   * they should be committed). Conflicts: repository side kept, replayed side (index stage 3) written as a conflict
   * copy. Any error: Densemble's rebase aborted, copies of this rebase removed, stash restored, rethrown.
   */
  async function integrate(ahead: number, from: string | undefined, remote: string): Promise<string[]> {
    const date = new Date(clock());
    const taken = new Set<string>();
    const used = (path: string) => {
      if (taken.has(path)) return true;
      try { lstatSync(join(ws.root, path)); return true; } catch { return false; }
    };
    const stash: string[] = [];
    for (const entry of [...record.heldBack ?? []]) {
      const mine = await git.blobId("HEAD", entry.path);
      if (mine === await git.blobId(git.remoteRef, entry.path)) { stash.push(entry.path); continue; }
      const file = await insideParent(entry.path, false);
      if ((await lstat(file).catch(() => null))?.isFile()) {
        const copy = copyName(entry.path, undefined, date, used);
        taken.add(copy);
        const content = await readFile(file);
        await writeInside(copy, content, 0o600);
        hold({ path: copy, hash: contentHash(content), sticky: true });
      }
      if (mine) await git.restore([entry.path]);
      else await removeInside(entry.path);
      record.heldBack = (record.heldBack ?? []).filter((held) => held.path !== entry.path);
    }
    const moved = await moveAside(date, used, taken);

    const head = await git.headSha();
    if (!head) throw new GitError("GIT_SYNC_GIT_FAILED");
    const marker: RebaseMarker = { onto: remote, origHead: head, at: clock() };
    record.rebase = marker;
    // Saved before the rebase starts: after a crash the next start knows this rebase (and its held copies) as ours.
    if (input.persist && !await input.persist({ rebase: marker, heldBack: record.heldBack, conflicts: [...record.conflicts ?? [], ...newConflicts] })) {
      delete record.rebase;
      throw new GitError("GIT_SYNC_STATE_WRITE_FAILED");
    }
    await guard();
    const stashed = await git.stashPush(stash, HOLDBACK_STASH);
    const written: string[] = [];
    const found: ConflictRecord[] = [];
    try {
      if (ahead > 0) {
        const existing = new Set(await git.listBackups());
        let name = backupRefName(date);
        for (let n = 2; existing.has(name); n += 1) name = backupRefName(date, n);
        await git.updateRef(name, head);
        record.backups = [...record.backups ?? [], name];
      }
      let result = await git.rebaseOnto(git.remoteRef, from ? { from } : {});
      for (let stops = 0; "conflict" in result; stops += 1) {
        if (stops > MAX_REBASE_STOPS) throw new GitError("GIT_SYNC_GIT_FAILED");
        stopped();
        // S3: only ever continue the rebase this cycle started, and only with `pick` steps.
        const state = await git.rebaseState();
        if (!state || state.onto !== marker.onto || state.origHead !== marker.origHead || !state.picksOnly) {
          throw new GitError("GIT_SYNC_REPOSITORY_STATE_UNEXPECTED");
        }
        const { run, agentId } = runOfCommit(await git.rebaseHeadCommit(), [...record.recentRuns ?? [], ...record.pendingRuns ?? []]);
        const heldPaths = new Set((record.heldBack ?? []).map((entry) => entry.path));
        for (const path of result.paths) {
          // The replayed side: stage 3 (also for renames and file/directory moves), else the replayed commit's file.
          const local = await git.showStage(path, 3) ?? await git.showRebaseHead(path);
          const upstream = await git.showStage(path, 2);
          if (!await git.checkoutOurs(path)) await git.rm(path);
          // Deleted locally, changed in the repository: the repository's file stays, nothing of the agent's to keep.
          if (local === null || (upstream !== null && local.equals(upstream))) continue;
          const file = await originalPath(path);
          const copy = copyName(file, agentId, date, used);
          taken.add(copy);
          await writeInside(copy, local, 0o644);
          written.push(copy);
          const check = await secretCheck(ws.root, copy, ws.holdBack);
          const inherited = heldPaths.has(file) || heldPaths.has(path) || heldByName(file, ws.holdBack);
          if (check.secret || inherited) {
            hold({ path: copy, ...(check.hash ? { hash: check.hash } : { hash: contentHash(local) }), ...(inherited ? { sticky: true as const } : {}) });
          } else await git.add([copy]);
          found.push({ file, copy, ...(run ? { runId: run.runId, scope: run.scope } : {}), ...(agentId ? { agentId } : {}),
            since: date.getTime(), attempts: 0, state: "waiting-agent" });
        }
        await guard();
        result = await git.rebaseContinue();
      }
    } catch (error) {
      const state = await git.rebaseState().catch(() => null);
      if (state && state.onto === marker.onto && state.origHead === marker.origHead) {
        for (let n = 0; n < 3 && await git.rebaseInProgress().catch(() => true); n += 1) await git.rebaseAbort().catch(() => undefined);
      }
      if (!await git.rebaseInProgress().catch(() => true)) delete record.rebase;
      for (const copy of written) await removeInside(copy).catch(() => undefined);
      record.heldBack = (record.heldBack ?? []).filter((held) => !written.includes(held.path));
      if (stashed) await popStash();
      throw error;
    }
    newConflicts.push(...found);
    delete record.rebase;
    await input.persist?.({ rebase: undefined });
    if (stashed) await popStash();
    return moved;
  }

  /** C6: a pop that conflicts keeps the stash entry; the cycle ends `GIT_SYNC_STASH_CONFLICT` and retries next time. */
  async function popStash(): Promise<void> {
    try { await git.stashPop(HOLDBACK_STASH); }
    catch (error) {
      if (codeOf(error) !== "GIT_SYNC_STASH_CONFLICT") throw error;
      stashStuck = true;
    }
  }

  /** `d~49dd6d8 (subject)` (Git's name for a file moved out of a directory's way) → `d` when that is the replayed file. */
  async function originalPath(path: string): Promise<string> {
    const tilde = path.lastIndexOf("~");
    if (tilde <= path.lastIndexOf("/") + 1) return path;
    if (await git.showRebaseHead(path) !== null) return path;
    const candidate = path.slice(0, tilde);
    return await git.showRebaseHead(candidate) !== null ? candidate : path;
  }

  /**
   * C4: an untracked (usually ignored) local file where the fetched branch brings a file (or a folder) would be
   * silently replaced by the rebase; it is moved aside as a conflict copy first. Returns the copies to commit.
   */
  async function moveAside(date: Date, used: (path: string) => boolean, taken: Set<string>): Promise<string[]> {
    const held = new Set((record.heldBack ?? []).map((entry) => entry.path));
    const candidates = new Set<string>();
    for (const path of await git.changedUpstream()) {
      const parts = path.split("/");
      for (let n = 1; n <= parts.length; n += 1) candidates.add(parts.slice(0, n).join("/"));
    }
    const commit: string[] = [];
    for (const path of candidates) {
      if (held.has(path)) continue;
      const stat = await lstat(join(ws.root, path)).catch(() => null);
      if (!stat || stat.isDirectory()) continue;
      if (await git.blobId("HEAD", path) !== null) continue;
      const source = await insideParent(path, false);
      const copy = copyName(path, undefined, date, used);
      taken.add(copy);
      await rename(source, await insideParent(copy, false));
      const check = await secretCheck(ws.root, copy, ws.holdBack);
      if (check.secret || heldByName(path, ws.holdBack)) hold({ path: copy, ...(check.hash ? { hash: check.hash } : {}), sticky: true });
      else if (!await git.isIgnored(copy)) commit.push(copy);
      newConflicts.push({ file: path, copy, since: date.getTime(), attempts: 0, state: "waiting-agent" });
    }
    return commit;
  }
}
