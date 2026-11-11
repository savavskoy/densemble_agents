import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HOLDBACK_STASH, prepareFolder, recover, settleLeftovers, unsafeConfig } from "../../src/modules/git-sync/folder.js";
import { createGit } from "../../src/modules/git-sync/git.js";
import { repositoryIdentity } from "../../src/modules/git-sync/settings.js";
import { emptyState, readState, StateStore, writeState, type WorkspaceRecord } from "../../src/modules/git-sync/state.js";

const humanEnv = {
  PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Person", GIT_AUTHOR_EMAIL: "person@example.invalid", GIT_COMMITTER_NAME: "Person",
  GIT_COMMITTER_EMAIL: "person@example.invalid",
};
const human = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "protocol.file.allow=always", ...args], { cwd, env: humanEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

describe("prepareFolder and recover (R10, R11)", () => {
  let dir: string;
  let remote: string;
  let root: string;
  const make = (branch = "main", url = remote) => createGit({ root, url, branch, keyPath: join(dir, "key"), dataPath: join(dir, "data"),
    knownHostsPath: join(dir, "data", "known_hosts"), allowFileProtocol: true });
  const ws = (branch = "main", url = remote) => ({ root, url: repositoryIdentity(url), branch });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "densemble-git-folder-"));
    remote = join(dir, "remote.git");
    human(dir, "init", "-q", "--bare", "-b", "main", remote);
    const person = join(dir, "person");
    human(dir, "clone", "-q", remote, person);
    human(person, "symbolic-ref", "HEAD", "refs/heads/main");
    writeFileSync(join(person, "decisions.md"), "one\n");
    human(person, "add", "-A");
    human(person, "commit", "-q", "-m", "init");
    human(person, "push", "-q", "origin", "main");
    human(person, "push", "-q", "origin", "main:other");
    root = join(dir, "workspace");
    mkdirSync(root);
    mkdirSync(join(dir, "data"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("clones into an empty folder", async () => {
    expect(await prepareFolder(make(), ws())).toEqual({ state: "ready" });
    expect(readFileSync(join(root, "decisions.md"), "utf8")).toBe("one\n");
    // Adopted on the next start.
    expect(await prepareFolder(make(), ws())).toEqual({ state: "ready" });
    expect(await unsafeConfig(make())).toBeNull();
  });

  it("reports a missing folder and a failed clone", async () => {
    rmSync(root, { recursive: true });
    expect(await prepareFolder(make(), ws())).toEqual({ state: "failing", code: "GIT_SYNC_FOLDER_MISSING" });
    mkdirSync(root);
    expect(await prepareFolder(make("nope"), ws("nope"))).toEqual({ state: "failing", code: "GIT_SYNC_CLONE_FAILED" });
  });

  it("never touches a non-empty folder without its own .git", async () => {
    writeFileSync(join(root, "notes.md"), "mine\n");
    expect(await prepareFolder(make(), ws())).toEqual({ state: "failing", code: "GIT_SYNC_FOLDER_NOT_REPOSITORY" });
    expect(readFileSync(join(root, "notes.md"), "utf8")).toBe("mine\n");
    expect(existsSync(join(root, ".git"))).toBe(false);
    // A `.git` file (gitdir link) is not adopted either.
    writeFileSync(join(root, ".git"), "gitdir: /elsewhere\n");
    expect(await prepareFolder(make(), ws())).toEqual({ state: "failing", code: "GIT_SYNC_FOLDER_NOT_REPOSITORY" });
  });

  it("pauses on another repository or branch, untouched", async () => {
    await make().clone();
    const other = join(dir, "other.git");
    human(dir, "init", "-q", "--bare", "-b", "main", other);
    expect(await prepareFolder(make("main", other), ws("main", other))).toEqual({ state: "paused", code: "GIT_SYNC_CONFIG_MISMATCH" });
    expect(await prepareFolder(make("other"), ws("other"))).toEqual({ state: "paused", code: "GIT_SYNC_CONFIG_MISMATCH" });
    human(root, "checkout", "-q", "--detach");
    expect(await prepareFolder(make(), ws())).toEqual({ state: "paused", code: "GIT_SYNC_CONFIG_MISMATCH" });
    // `.git` suffix and trailing slash do not matter.
    human(root, "checkout", "-q", "main");
    expect(await prepareFolder(make(), { root, url: repositoryIdentity(`${remote}/`), branch: "main" })).toEqual({ state: "ready" });
  });

  it.each([["filter.lfs.clean", "x"], ["merge.evil.driver", "x"], ["diff.x.textconv", "x"], ["url./tmp/.insteadOf", "x"],
    ["include.path", "/tmp/x"], ["core.worktree", "/tmp"], ["core.hooksPath", ".git/hooks"],
    // S2: push redirection and anything else outside the allowlist.
    ["remote.origin.pushurl", "/tmp/evil.git"], ["remote./tmp/x.git.pushurl", "/tmp/evil.git"], ["remote.evil.url", "/tmp/evil.git"],
    ["log.showSignature", "true"], ["core.bare", "true"], ["extensions.worktreeConfig", "true"], ["gpg.program", "/tmp/x"],
  ])("pauses on unsafe config %s", async (key, value) => {
    await make().clone();
    human(root, "config", key, value);
    expect(await unsafeConfig(make())).toBe("GIT_SYNC_REPOSITORY_CONFIG_UNSAFE");
    expect(await prepareFolder(make(), ws())).toEqual({ state: "paused", code: "GIT_SYNC_REPOSITORY_CONFIG_UNSAFE" });
  });

  /** A local commit, a conflicting person commit, the hold-back stash pushed and a rebase stopped on the conflict. */
  async function interrupted() {
    const git = make();
    await git.clone();
    writeFileSync(join(root, "decisions.md"), "agent\n");
    await git.addAllExcept([]);
    const local = (await git.commit({ authorName: "Barry", authorEmail: "barry@agents.densemble.invalid", message: "Barry: x" }))!;
    const person = join(dir, "person");
    writeFileSync(join(person, "decisions.md"), "person\n");
    human(person, "commit", "-q", "-am", "p");
    human(person, "push", "-q", "origin", "main");
    writeFileSync(join(root, ".env"), "TOKEN=x\n");
    expect(await git.stashPush([".env"], HOLDBACK_STASH)).toBe(true);
    const remoteHead = (await git.fetch())!;
    expect(await git.rebaseOnto(git.remoteRef)).toMatchObject({ conflict: true });
    return { git, local, marker: { onto: remoteHead, origHead: local, at: 1 } };
  }

  it("recovers Densemble's own interrupted rebase (marker), a stale lock and the hold-back stash without losing local work", async () => {
    const { git, local, marker } = await interrupted();
    // The detached HEAD of our own rebase is not a mismatch: the first cycle settles it.
    expect(await prepareFolder(git, ws())).toEqual({ state: "ready" });
    writeFileSync(join(root, ".git", "index.lock"), "");
    const records: [string, unknown][] = [];
    expect(await recover(git, { diagnostics: { record: (code, meta) => records.push([code, meta]) }, workspace: "tech", marker }))
      .toEqual({ count: 3, markerDone: true });
    expect(records).toEqual([["GIT_SYNC_RECOVERED", { workspace: "tech", count: 3 }]]);
    expect(await git.rebaseInProgress()).toBe(false);
    expect(await git.headSha()).toBe(local);
    expect(readFileSync(join(root, "decisions.md"), "utf8")).toBe("agent\n");
    expect(readFileSync(join(root, ".env"), "utf8")).toBe("TOKEN=x\n");
    expect(existsSync(join(root, ".git", "index.lock"))).toBe(false);
    expect(await recover(git)).toEqual({ count: 0, markerDone: true });
  });

  it("never continues or aborts a rebase it did not record (S3): pauses, the folder untouched", async () => {
    const { git, marker } = await interrupted();
    // A planted `exec` line would run on --continue; nothing runs it.
    const todo = join(root, ".git", "rebase-merge", "git-rebase-todo");
    writeFileSync(todo, `exec touch ${join(dir, "PWNED")}\n${readFileSync(todo, "utf8")}`);
    expect((await git.rebaseState())?.picksOnly).toBe(false);
    for (const other of [undefined, { ...marker, onto: "f".repeat(40) }, { ...marker, origHead: "e".repeat(40) }]) {
      expect(await settleLeftovers(git, other)).toEqual({ count: 0, code: "GIT_SYNC_REPOSITORY_STATE_UNEXPECTED", markerDone: false });
    }
    expect(await git.rebaseInProgress()).toBe(true);
    expect(existsSync(join(dir, "PWNED"))).toBe(false);
    expect(human(root, "stash", "list")).toContain(HOLDBACK_STASH);
    // A merge in progress is never Densemble's either.
    human(root, "rebase", "--abort");
    writeFileSync(join(root, ".git", "MERGE_HEAD"), `${human(root, "rev-parse", "HEAD")}\n`);
    expect((await settleLeftovers(git, marker)).code).toBe("GIT_SYNC_REPOSITORY_STATE_UNEXPECTED");
    expect(existsSync(join(root, ".git", "MERGE_HEAD"))).toBe(true);
  });

  it("keeps a hold-back stash that cannot be popped (GIT_SYNC_STASH_CONFLICT)", async () => {
    const git = make();
    await git.clone();
    writeFileSync(join(root, ".env"), "TOKEN=old\n");
    expect(await git.stashPush([".env"], HOLDBACK_STASH)).toBe(true);
    writeFileSync(join(root, ".env"), "TOKEN=new\n");
    expect(await settleLeftovers(git, undefined)).toEqual({ count: 0, code: "GIT_SYNC_STASH_CONFLICT", markerDone: true });
    expect(readFileSync(join(root, ".env"), "utf8")).toBe("TOKEN=new\n");
    expect(human(root, "stash", "list")).toContain(HOLDBACK_STASH);
  });
});

describe("state.json", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "densemble-git-state-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const record: WorkspaceRecord = { state: "in-step", code: "GIT_SYNC_IN_STEP", since: 1, lastRemoteHead: "a".repeat(40),
    heldBack: [{ path: ".env", hash: "h" }] };

  it("writes atomically with 0600 and reads back", async () => {
    const path = join(dir, "data", "state.json");
    await writeState(path, { version: 1, updatedAt: 5, workspaces: { tech: record } });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(await readState(path)).toEqual({ version: 1, updatedAt: 5, workspaces: { tech: record } });
  });

  it("tolerates missing, corrupt and partly invalid files", async () => {
    const path = join(dir, "state.json");
    expect((await readState(path)).workspaces).toEqual({});
    writeFileSync(path, "{nope");
    expect((await readState(path)).workspaces).toEqual({});
    writeFileSync(path, JSON.stringify({ version: 2, workspaces: { tech: record } }));
    expect((await readState(path)).workspaces).toEqual({});
    writeFileSync(path, JSON.stringify({ version: 1, updatedAt: 1, workspaces: { tech: record, bad: { state: "weird" }, worse: 3 } }));
    expect(Object.keys((await readState(path)).workspaces)).toEqual(["tech"]);
  });

  it("serializes updates, removes undefined keys and reports a failed write without a path", async () => {
    const path = join(dir, "state.json");
    const codes: unknown[] = [];
    const store = await StateStore.open(path, { now: () => 7, diagnostics: { record: (code, meta) => codes.push([code, meta]) } });
    expect(store.get("tech")).toBeUndefined();
    const writes = [store.set("tech", record), store.update("tech", { state: "syncing" }),
      store.update("tech", (current) => ({ lastRemoteHead: undefined, since: (current?.since ?? 0) + 1 }))];
    expect(await Promise.all(writes)).toEqual([true, true, true]);
    expect(store.get("tech")).toEqual({ state: "syncing", code: "GIT_SYNC_IN_STEP", since: 2, heldBack: [{ path: ".env", hash: "h" }] });
    expect((await readState(path))).toEqual({ version: 1, updatedAt: 7, workspaces: { tech: store.get("tech") } });
    expect(() => store.update("new", { code: "X" })).toThrow("GIT_SYNC_STATE_INVALID");
    const broken = new StateStore(join(dir, "missing-file-as-dir", "x", "\0bad"), emptyState(), { diagnostics: { record: (code, meta) => codes.push([code, meta]) } });
    expect(await broken.update("tech", record)).toBe(false);
    expect(codes).toEqual([["GIT_SYNC_STATE_WRITE_FAILED", undefined]]);
  });
});
