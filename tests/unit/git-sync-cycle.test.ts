import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitFor, copyName, runCycle, runOfCommit, type CycleInput } from "../../src/modules/git-sync/cycle.js";
import { assertSafePush, createGit, spawnGit, type GitProcess, type GitRunResult } from "../../src/modules/git-sync/git.js";
import { repositoryIdentity } from "../../src/modules/git-sync/settings.js";
import type { RecordPatch, RunRecord, WorkspaceRecord } from "../../src/modules/git-sync/state.js";

const humanEnv = {
  PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Person", GIT_AUTHOR_EMAIL: "person@example.invalid", GIT_COMMITTER_NAME: "Person",
  GIT_COMMITTER_EMAIL: "person@example.invalid",
};
const human = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "protocol.file.allow=always", ...args], { cwd, env: humanEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const humanRaw = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: humanEnv, stdio: ["ignore", "pipe", "pipe"] });

const NOW = Date.parse("2026-11-10T14:05:30Z");
const STAMP = "20261110-1405";
const scope = { ownerId: 1, botId: "barry", chatId: 42, topicId: null };
const run = (runId: string, agentId: string, agentName: string, requester: string, endedAt: number, proactive = false): RunRecord =>
  ({ runId, scope: { ...scope, botId: agentId }, agentId, agentName, requester, proactive, endedAt });
const BARRY = run("r1", "barry", "Barry", "Oleh", 1);

describe("pure helpers", () => {
  it("names conflict copies (UTC) and avoids taken names", () => {
    const date = new Date(NOW);
    expect(copyName("decisions.md", "barry", date, () => false)).toBe(`decisions.conflict-barry-${STAMP}.md`);
    expect(copyName("a/b/archive.tar.gz", undefined, date, () => false)).toBe(`a/b/archive.tar.conflict-densemble-${STAMP}.gz`);
    expect(copyName(".env", "Bad Id/../x", date, () => false)).toBe(`.env.conflict-bad-id-x-${STAMP}`);
    const taken = new Set([`notes.conflict-barry-${STAMP}`, `notes.conflict-barry-${STAMP}-2`]);
    expect(copyName("notes", "barry", date, (path) => taken.has(path))).toBe(`notes.conflict-barry-${STAMP}-3`);
  });

  it("attributes commits (R6)", () => {
    expect(commitFor([])).toEqual({ authorName: "Densemble", authorEmail: "densemble@densemble.invalid",
      message: "Densemble: update\n\nDensemble-Note: changes found outside an agent run\n" });
    expect(commitFor([BARRY])).toEqual({ authorName: "Barry", authorEmail: "barry@agents.densemble.invalid",
      message: "Barry: update from Telegram request\n\nRequested-by: Oleh\nDensemble-Run: r1\n" });
    const several = commitFor([run("r3", "barry", "Barry", "x", 3, true), BARRY, run("r2", "alfred", "Alfred", "Anna\n<x>", 2)]);
    expect(several).toEqual({ authorName: "Barry", authorEmail: "barry@agents.densemble.invalid",
      message: "Barry: update from Telegram request\n\nRequested-by: Oleh\nRequested-by: Anna x\nRequested-by: (scheduled check)\n" +
        "Co-authored-by: Alfred <alfred@agents.densemble.invalid>\nDensemble-Run: r1\nDensemble-Run: r2\nDensemble-Run: r3\n" });
    const runs = [BARRY, run("r2", "alfred", "Alfred", "Anna", 2)];
    expect(runOfCommit({ authorEmail: "alfred@agents.densemble.invalid", message: "x\n\nDensemble-Run: r1\nDensemble-Run: r2\n" }, runs))
      .toEqual({ run: runs[1], agentId: "alfred" });
    expect(runOfCommit({ authorEmail: "zed@agents.densemble.invalid", message: "x" }, runs)).toEqual({ agentId: "zed" });
    expect(runOfCommit({ authorEmail: "densemble@densemble.invalid", message: "x" }, runs)).toEqual({});
  });
});

describe("runCycle against real repositories", () => {
  let dir: string;
  let remote: string;
  let person: string;
  let root: string;
  let calls: string[][];
  let hook: ((args: readonly string[]) => Promise<GitRunResult | undefined>) | undefined;
  let codes: [string, unknown][];
  const runner: GitProcess = async (executable, args, options) => {
    calls.push([...args]);
    return await hook?.(args) ?? spawnGit(executable, args, options);
  };
  const ws = (holdBack: string[] = []) => ({ id: "tech", root, url: repositoryIdentity(remote), branch: "main", keyPath: join(dir, "key"), holdBack });
  const git = (signal?: AbortSignal) => createGit({ root, url: remote, branch: "main", keyPath: join(dir, "key"), dataPath: join(dir, "data"),
    knownHostsPath: join(dir, "data", "known_hosts"), runner, allowFileProtocol: true, ...(signal ? { signal } : {}) });
  const cycle = (record: WorkspaceRecord | undefined, extra: Partial<CycleInput> = {}) =>
    runCycle({ git: git(), ws: ws(), record, now: () => NOW, diagnostics: { record: (code, meta) => codes.push([code, meta]) }, ...extra });
  const write = (file: string, content: string | Buffer) => {
    mkdirSync(join(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), content);
  };
  const read = (file: string) => readFileSync(join(root, file), "utf8");
  const personCommit = (file: string, content: string | Buffer | null) => {
    human(person, "pull", "-q", "--rebase");
    if (content === null) human(person, "rm", "-q", file);
    else { writeFileSync(join(person, file), content); human(person, "add", "-A"); }
    human(person, "commit", "-q", "-m", `person: ${file}`);
    human(person, "push", "-q", "origin", "HEAD:main");
  };
  const onRemote = (file: string) => {
    try { return humanRaw(remote, "show", `main:${file}`).toString("utf8"); }
    catch { return null; }
  };
  const pending = (runs: RunRecord[], extra: Partial<WorkspaceRecord> = {}): WorkspaceRecord =>
    ({ state: "in-step", code: "GIT_SYNC_IN_STEP", since: 0, lastRemoteHead: human(remote, "rev-parse", "main"), pendingRuns: runs, ...extra });
  /** No edit lost: the repository file holds the people's text, the copy the agent's, and a backup ref the pre-rebase local commit. */
  const noLoss = (result: Awaited<ReturnType<typeof cycle>>, file: string, people: string | null, agent: string) => {
    expect(onRemote(file)).toBe(people);
    const copy = result.newConflicts.find((record) => record.file === file)!.copy;
    expect(read(copy)).toBe(agent);
    const backup = result.record.backups!.at(-1)!;
    expect(humanRaw(root, "show", `${backup}:${file}`).toString("utf8")).toBe(agent);
    return copy;
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "densemble-git-cycle-"));
    calls = [];
    codes = [];
    hook = undefined;
    remote = join(dir, "remote.git");
    human(dir, "init", "-q", "--bare", "-b", "main", remote);
    person = join(dir, "person");
    human(dir, "clone", "-q", remote, person);
    human(person, "symbolic-ref", "HEAD", "refs/heads/main");
    writeFileSync(join(person, "decisions.md"), "one\n");
    writeFileSync(join(person, "notes.md"), "notes\n");
    human(person, "add", "-A");
    human(person, "commit", "-q", "-m", "init");
    human(person, "push", "-q", "origin", "main");
    root = join(dir, "workspace");
    mkdirSync(root);
    mkdirSync(join(dir, "data"));
    writeFileSync(join(dir, "key"), "not a real key\n", { mode: 0o600 });
    await git().clone();
  });
  afterEach(() => {
    for (const argv of calls) {
      const push = argv.indexOf("push");
      if (push >= 0) expect(() => assertSafePush(argv.slice(push))).not.toThrow();
      expect(argv.some((arg) => arg.startsWith("--force"))).toBe(false);
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("pulls people's changes and records the remote head", async () => {
    personCommit("people.md", "p\n");
    const result = await cycle(undefined);
    expect(result).toMatchObject({ pushed: 0, pulled: 1, newConflicts: [] });
    expect(result.record).toMatchObject({ state: "in-step", code: "GIT_SYNC_IN_STEP", since: NOW, lastSuccessAt: NOW, lastAttemptAt: NOW,
      lastRemoteHead: human(remote, "rev-parse", "main") });
    expect(read("people.md")).toBe("p\n");
    expect(codes).toEqual([["GIT_SYNC_PULLED", { workspace: "tech", count: 1 }], ["GIT_SYNC_CYCLE_DONE", { workspace: "tech", count: 0 }]]);
  });

  it("commits one run's change as the agent and pushes it", async () => {
    write("decisions.md", "two\n");
    write("new/file.md", "n\n");
    const result = await cycle(pending([BARRY]));
    expect(result).toMatchObject({ pushed: 1, pulled: 0 });
    expect(result.record.pendingRuns).toBeUndefined();
    expect(result.record.recentRuns).toEqual([BARRY]);
    expect(result.record.lastRemoteHead).toBe(human(remote, "rev-parse", "main"));
    expect(human(remote, "log", "-1", "--format=%an <%ae>|%cn <%ce>|%B", "main")).toBe("Barry <barry@agents.densemble.invalid>|" +
      "Densemble <densemble@densemble.invalid>|Barry: update from Telegram request\n\nRequested-by: Oleh\nDensemble-Run: r1");
    expect(onRemote("new/file.md")).toBe("n\n");
  });

  it("commits concurrent runs as one change with co-authors and requesters", async () => {
    write("notes.md", "both\n");
    const runs = [BARRY, run("r2", "alfred", "Alfred", "Anna", 2), run("r3", "alfred", "Alfred", "-", 3, true)];
    expect((await cycle(pending(runs))).pushed).toBe(1);
    expect(human(remote, "log", "-1", "--format=%an|%B", "main")).toBe("Alfred|Alfred: update from Telegram request\n\n" +
      "Requested-by: Oleh\nRequested-by: Anna\nRequested-by: (scheduled check)\nCo-authored-by: Barry <barry@agents.densemble.invalid>\n" +
      "Densemble-Run: r1\nDensemble-Run: r2\nDensemble-Run: r3");
  });

  it("commits unattributed changes as Densemble, and nothing when nothing changed", async () => {
    write("notes.md", "by hand\n");
    expect((await cycle(pending([]))).pushed).toBe(1);
    expect(human(remote, "log", "-1", "--format=%an|%B", "main")).toBe("Densemble|Densemble: update\n\nDensemble-Note: changes found outside an agent run");
    const head = human(remote, "rev-parse", "main");
    const result = await cycle(pending([BARRY]));
    expect(result).toMatchObject({ pushed: 0, pulled: 0 });
    expect(result.record.pendingRuns).toBeUndefined();
    expect(result.record.recentRuns).toBeUndefined();
    expect(human(remote, "rev-parse", "main")).toBe(head);
  });

  it("keeps people's and the agent's non-conflicting changes, the agent's on top", async () => {
    personCommit("notes.md", "people\n");
    write("decisions.md", "agent\n");
    const result = await cycle(pending([BARRY]));
    expect(result).toMatchObject({ pushed: 1, pulled: 1, newConflicts: [] });
    expect(onRemote("notes.md")).toBe("people\n");
    expect(onRemote("decisions.md")).toBe("agent\n");
    expect(human(remote, "log", "--format=%an", "-2", "main")).toBe("Barry\nPerson");
    expect(result.record.backups).toHaveLength(1);
  });

  it("on a conflict keeps the repository's version and pushes the agent's as a copy", async () => {
    personCommit("decisions.md", "people\n");
    write("decisions.md", "agent\n");
    const result = await cycle(pending([BARRY]));
    expect(result).toMatchObject({ pushed: 1, pulled: 1 });
    const copy = noLoss(result, "decisions.md", "people\n", "agent\n");
    expect(copy).toBe(`decisions.conflict-barry-${STAMP}.md`);
    expect(onRemote(copy)).toBe("agent\n");
    expect(read("decisions.md")).toBe("people\n");
    expect(result.newConflicts).toEqual([{ file: "decisions.md", copy, runId: "r1", scope: BARRY.scope, agentId: "barry", since: NOW,
      attempts: 0, state: "waiting-agent" }]);
    expect(result.record.conflicts).toEqual(result.newConflicts);
    expect(result.record.backups![0]).toMatch(/^refs\/densemble\/backup\/20261110T140530Z$/);
    expect(human(root, "status", "--porcelain")).toBe("");
    expect(codes).toContainEqual(["GIT_SYNC_CONFLICT_COPY", { workspace: "tech", count: 1 }]);
  });

  it("copies a conflicting binary file whole", async () => {
    const people = Buffer.from([0, 1, 2, 3, 255]);
    const agent = Buffer.from([0, 9, 9, 9, 254, 0]);
    personCommit("image.bin", Buffer.from([0, 0]));
    await cycle(undefined);
    personCommit("image.bin", people);
    write("image.bin", agent);
    const result = await cycle(pending([BARRY]));
    const copy = result.newConflicts[0]!.copy;
    expect(copy).toBe(`image.conflict-barry-${STAMP}.bin`);
    expect(humanRaw(remote, "show", "main:image.bin")).toEqual(people);
    expect(humanRaw(remote, "show", `main:${copy}`)).toEqual(agent);
    expect(humanRaw(root, "show", `${result.record.backups![0]}:image.bin`)).toEqual(agent);
  });

  it("agent changed, people deleted: the file goes, the agent's version stays as a copy", async () => {
    personCommit("decisions.md", null);
    write("decisions.md", "agent\n");
    const result = await cycle(pending([BARRY]));
    noLoss(result, "decisions.md", null, "agent\n");
    expect(existsSync(join(root, "decisions.md"))).toBe(false);
    expect(result.pushed).toBe(1);
  });

  it("agent deleted, people changed: people's file stays, no copy", async () => {
    personCommit("decisions.md", "people\n");
    rmSync(join(root, "decisions.md"));
    write("notes.md", "agent\n");
    const result = await cycle(pending([BARRY]));
    expect(result.newConflicts).toEqual([]);
    expect(onRemote("decisions.md")).toBe("people\n");
    expect(onRemote("notes.md")).toBe("agent\n");
    expect(result.record.backups).toHaveLength(1);
  });

  it("numbers a copy whose name is taken", async () => {
    personCommit(`decisions.conflict-barry-${STAMP}.md`, "older copy\n");
    personCommit("decisions.md", "people\n");
    write("decisions.md", "agent\n");
    const result = await cycle(pending([BARRY]));
    const copy = noLoss(result, "decisions.md", "people\n", "agent\n");
    expect(copy).toBe(`decisions.conflict-barry-${STAMP}-2.md`);
    expect(onRemote(`decisions.conflict-barry-${STAMP}.md`)).toBe("older copy\n");
  });

  it("holds back a conflict copy that looks secret, keeping it locally", async () => {
    personCommit("decisions.md", "people\n");
    write("decisions.md", "agent\n");
    const result = await runCycle({ git: git(), ws: ws(["*.conflict-*"]), record: pending([BARRY]), now: () => NOW,
      diagnostics: { record: () => undefined } });
    const copy = result.newConflicts[0]!.copy;
    expect(read(copy)).toBe("agent\n");
    expect(onRemote(copy)).toBeNull();
    expect(onRemote("decisions.md")).toBe("people\n");
    expect(result.record.heldBack).toEqual([{ path: copy, hash: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
    expect(humanRaw(root, "show", `${result.record.backups![0]}:decisions.md`).toString()).toBe("agent\n");
  });

  it("never pushes a secret-looking file while other changes go, also across a rebase", async () => {
    personCommit("people.md", "p\n");
    write(".env", "TOKEN=x\n");
    write("deploy/github.txt", "token ghp_" + "a".repeat(36) + "\n");
    write("notes.md", "agent\n");
    const result = await cycle(pending([BARRY]));
    expect(result).toMatchObject({ pushed: 1, pulled: 1 });
    expect(onRemote("notes.md")).toBe("agent\n");
    expect(onRemote(".env")).toBeNull();
    expect(onRemote("deploy/github.txt")).toBeNull();
    expect(result.record.heldBack?.map((entry) => entry.path).sort()).toEqual([".env", "deploy/github.txt"]);
    expect(read(".env")).toBe("TOKEN=x\n");
    expect(read("deploy/github.txt")).toContain("ghp_");
    expect(read("people.md")).toBe("p\n");
    expect(human(root, "stash", "list")).toBe("");
    // A held-back file left staged by an interrupted cycle is unstaged, never committed.
    human(root, "add", ".env");
    write("notes.md", "again\n");
    await cycle(pending([BARRY]));
    expect(onRemote(".env")).toBeNull();
    expect(onRemote("notes.md")).toBe("again\n");
  });

  it("a held-back tracked file changed in the repository: repository version kept, local one as a held-back copy", async () => {
    personCommit("secrets.json", "{\"v\":1}\n");
    await cycle(undefined);
    personCommit("secrets.json", "{\"v\":\"people\"}\n");
    write("secrets.json", "{\"v\":\"local\"}\n");
    write("notes.md", "agent\n");
    const result = await cycle(pending([BARRY]));
    expect(read("secrets.json")).toBe("{\"v\":\"people\"}\n");
    const copy = `secrets.conflict-densemble-${STAMP}.json`;
    expect(read(copy)).toBe("{\"v\":\"local\"}\n");
    expect(onRemote(copy)).toBeNull();
    expect(onRemote("notes.md")).toBe("agent\n");
    expect(result.record.heldBack?.map((entry) => entry.path)).toEqual([copy]);
    expect(result.record.state).toBe("in-step");
  });

  it("pauses on a rewritten history without touching local work, and resumes on top of the new history", async () => {
    personCommit("people.md", "p\n");
    const first = await cycle(undefined);
    human(person, "commit", "-q", "--amend", "-m", "rewritten");
    human(person, "push", "-q", "--force", "origin", "HEAD:main");
    write("notes.md", "agent\n");
    const paused = await cycle({ ...first.record, pendingRuns: [BARRY] });
    expect(paused.record).toMatchObject({ state: "paused", code: "GIT_SYNC_HISTORY_REWRITTEN", lastRemoteHead: first.record.lastRemoteHead });
    const localHead = human(root, "rev-parse", "HEAD");
    expect(human(root, "log", "-1", "--format=%an", "HEAD")).toBe("Barry");
    expect(human(root, "rev-parse", "HEAD~1")).toBe(first.record.lastRemoteHead);
    expect(human(remote, "log", "-1", "--format=%s", "main")).toBe("rewritten");
    // Still paused, no network.
    calls = [];
    write("more.md", "m\n");
    const still = await cycle(paused.record);
    expect(still.record.state).toBe("paused");
    expect(calls.some((argv) => argv.includes("fetch") || argv.includes("push"))).toBe(false);
    // Resume: only local work since the last seen remote head goes on top of the new history.
    const resumed = await cycle(still.record, { adoptRewrite: true });
    expect(resumed.record).toMatchObject({ state: "in-step", code: "GIT_SYNC_IN_STEP" });
    expect(human(remote, "log", "--format=%s", "main")).toBe("Densemble: update\nBarry: update from Telegram request\nrewritten\ninit");
    expect(onRemote("notes.md")).toBe("agent\n");
    expect(onRemote("more.md")).toBe("m\n");
    expect(human(root, "rev-parse", resumed.record.backups![0]!)).not.toBe(localHead);
    expect(human(root, "merge-base", "--is-ancestor", localHead, resumed.record.backups![0]!)).toBe("");
  });

  it("retries a push race and succeeds", async () => {
    write("notes.md", "agent\n");
    let raced = false;
    hook = async (args) => {
      if (args.includes("push") && !raced) { raced = true; personCommit("people.md", "p\n"); }
      return undefined;
    };
    const result = await cycle(pending([BARRY]));
    expect(result.record.state).toBe("in-step");
    expect(result.pushed).toBe(1);
    expect(onRemote("people.md")).toBe("p\n");
    expect(onRemote("notes.md")).toBe("agent\n");
    expect(calls.filter((argv) => argv.includes("push"))).toHaveLength(2);
  });

  it("gives up after three push races, keeping local commits", async () => {
    write("notes.md", "agent\n");
    let n = 0;
    hook = async (args) => {
      if (args.includes("push")) { n += 1; personCommit(`people${n}.md`, "p\n"); }
      return undefined;
    };
    const result = await cycle(pending([BARRY]));
    expect(result.record).toMatchObject({ state: "failing", code: "GIT_SYNC_PUSH_RACE" });
    expect(n).toBe(3);
    expect(human(root, "log", "-1", "--format=%an")).toBe("Barry");
    expect(read("notes.md")).toBe("agent\n");
  });

  it("a read-only key still pulls", async () => {
    personCommit("people.md", "p\n");
    write("notes.md", "agent\n");
    hook = async (args) => args.includes("push") ? { code: 128, stdout: Buffer.alloc(0), timedOut: false,
      stderr: "ERROR: The key you are authenticating with has been marked as read only.\nfatal: Could not read from remote repository.\n" } : undefined;
    const result = await cycle(pending([BARRY]));
    expect(result.record).toMatchObject({ state: "failing", code: "GIT_SYNC_KEY_READ_ONLY", lastRemoteHead: human(remote, "rev-parse", "main") });
    expect(result.pulled).toBe(1);
    expect(read("people.md")).toBe("p\n");
    expect(human(root, "log", "-1", "--format=%an")).toBe("Barry");
  });

  it("commits locally but fails on a bad key or an unreachable repository", async () => {
    write("notes.md", "agent\n");
    rmSync(join(dir, "key"));
    const noKey = await cycle(pending([BARRY]));
    expect(noKey.record).toMatchObject({ state: "failing", code: "GIT_SYNC_KEY_MISSING", since: NOW });
    expect(human(root, "log", "-1", "--format=%an")).toBe("Barry");
    expect(calls.some((argv) => argv.includes("fetch"))).toBe(false);
    writeFileSync(join(dir, "key"), "k\n", { mode: 0o600 });
    renameSync(remote, `${remote}.away`);
    const away = await cycle(noKey.record);
    expect(away.record.state).toBe("failing");
    expect(away.record.code).toMatch(/^GIT_SYNC_/);
    renameSync(`${remote}.away`, remote);
    const back = await cycle(away.record);
    expect(back.record.state).toBe("in-step");
    expect(onRemote("notes.md")).toBe("agent\n");
  });

  it("pauses without committing when origin or branch no longer match", async () => {
    human(root, "remote", "set-url", "origin", join(dir, "elsewhere.git"));
    write("notes.md", "agent\n");
    const result = await cycle(pending([BARRY]));
    expect(result.record).toMatchObject({ state: "paused", code: "GIT_SYNC_CONFIG_MISMATCH", pendingRuns: [BARRY] });
    expect(human(root, "status", "--porcelain")).toBe("M notes.md");
    human(root, "remote", "set-url", "origin", remote);
    human(root, "config", "filter.x.clean", "cat");
    expect((await cycle(pending([BARRY]))).record.code).toBe("GIT_SYNC_REPOSITORY_CONFIG_UNSAFE");
  });

  it("an error in the middle of a rebase leaves the repository as it was", async () => {
    personCommit("decisions.md", "people\n");
    write("decisions.md", "agent\n");
    write(".env", "TOKEN=x\n");
    hook = async (args) => args.includes("--continue") ? { code: 1, stdout: Buffer.alloc(0), stderr: "boom", timedOut: false } : undefined;
    const result = await cycle(pending([BARRY]));
    expect(result.record).toMatchObject({ state: "failing", code: "GIT_SYNC_GIT_FAILED" });
    expect(result.newConflicts).toEqual([]);
    expect(existsSync(join(root, ".git", "rebase-merge"))).toBe(false);
    expect(read("decisions.md")).toBe("agent\n");
    expect(read(".env")).toBe("TOKEN=x\n");
    expect(existsSync(join(root, `decisions.conflict-barry-${STAMP}.md`))).toBe(false);
    expect(human(root, "status", "--porcelain")).toBe("?? .env");
    expect(human(root, "stash", "list")).toBe("");
    expect(onRemote("decisions.md")).toBe("people\n");
    // The next cycle completes it.
    hook = undefined;
    const next = await cycle(result.record);
    noLoss(next, "decisions.md", "people\n", "agent\n");
  });

  // ---- Review findings (each asserts that no edit from either side is lost) ----------------------------------------

  it("C1: people renamed and edited a file the agent edited: the agent's edit survives as a copy of the new path", async () => {
    personCommit("r.md", "line1\nline2\nline3\nline4\nline5\nline6\n");
    const first = await cycle(undefined);
    write("r.md", "AGENT\nline2\nline3\nline4\nline5\nline6\n");
    human(person, "pull", "-q", "--rebase");
    human(person, "mv", "r.md", "s.md");
    writeFileSync(join(person, "s.md"), "PEOPLE\nline2\nline3\nline4\nline5\nline6\n");
    human(person, "add", "-A");
    human(person, "commit", "-q", "-m", "rename");
    human(person, "push", "-q", "origin", "HEAD:main");
    const result = await cycle({ ...first.record, pendingRuns: [BARRY] });
    expect(result.record.state).toBe("in-step");
    expect(onRemote("s.md")).toBe("PEOPLE\nline2\nline3\nline4\nline5\nline6\n");
    expect(onRemote("r.md")).toBeNull();
    expect(result.newConflicts).toHaveLength(1);
    const copy = result.newConflicts[0]!.copy;
    expect(copy).toBe(`s.conflict-barry-${STAMP}.md`);
    expect(onRemote(copy)).toBe("AGENT\nline2\nline3\nline4\nline5\nline6\n");
    expect(humanRaw(root, "show", `${result.record.backups![0]}:r.md`).toString()).toBe("AGENT\nline2\nline3\nline4\nline5\nline6\n");
  });

  it("C1: a file the agent changed where people put a folder: the agent's file survives as a copy, the folder stays", async () => {
    personCommit("d", "base\n");
    const first = await cycle(undefined);
    write("d", "AGENT\n");
    human(person, "pull", "-q", "--rebase");
    human(person, "rm", "-q", "d");
    mkdirSync(join(person, "d"));
    writeFileSync(join(person, "d", "x.md"), "people\n");
    human(person, "add", "-A");
    human(person, "commit", "-q", "-m", "folder");
    human(person, "push", "-q", "origin", "HEAD:main");
    const result = await cycle({ ...first.record, pendingRuns: [BARRY] });
    expect(result.record.state).toBe("in-step");
    expect(onRemote("d/x.md")).toBe("people\n");
    expect(result.newConflicts.map((record) => [record.file, record.copy])).toEqual([["d", `d.conflict-barry-${STAMP}`]]);
    expect(onRemote(`d.conflict-barry-${STAMP}`)).toBe("AGENT\n");
    expect(readdirSync(root).filter((name) => name.includes("~"))).toEqual([]);
  });

  it("C2: a conflict copy of a holdBack file stays held across later cycles and is never pushed", async () => {
    personCommit("diary.md", "base\n");
    const run = (record: WorkspaceRecord | undefined) => runCycle({ git: git(), ws: ws(["diary.md"]), record, now: () => NOW,
      diagnostics: { record: () => undefined } });
    const first = await run(undefined);
    write("diary.md", "PRIVATE AGENT\n");
    personCommit("diary.md", "people\n");
    const second = await run(first.record);
    const copy = `diary.conflict-densemble-${STAMP}.md`;
    expect(read(copy)).toBe("PRIVATE AGENT\n");
    expect(second.record.heldBack).toEqual([{ path: copy, hash: expect.any(String), sticky: true }]);
    const third = await run(second.record);
    const fourth = await run(third.record);
    expect(onRemote(copy)).toBeNull();
    expect(human(remote, "log", "--all", "--format=%H", "--", copy)).toBe("");
    expect(fourth.record.heldBack).toEqual([{ path: copy, hash: expect.any(String), sticky: true }]);
    expect(read(copy)).toBe("PRIVATE AGENT\n");
    // Deleted by the owner: no longer held.
    rmSync(join(root, copy));
    expect((await run(fourth.record)).record.heldBack).toBeUndefined();
  });

  it("C3: a stop during a conflict rebase finishes local work cleanly; the result is kept and the next cycle pushes", async () => {
    const first = await cycle(undefined);
    write("decisions.md", "agent\n");
    personCommit("decisions.md", "people\n");
    const controller = new AbortController();
    hook = async (args) => {
      if (args.includes("rebase") && args.includes("--continue")) controller.abort();
      return undefined;
    };
    const stopped = await runCycle({ git: git(controller.signal), ws: ws(), record: { ...first.record, pendingRuns: [BARRY] }, now: () => NOW,
      diagnostics: { record: () => undefined }, signal: controller.signal });
    hook = undefined;
    expect(stopped.record.code).toBe("GIT_SYNC_ABORTED");
    expect(stopped.integrated).toBe(true);
    expect(existsSync(join(root, ".git", "rebase-merge"))).toBe(false);
    expect(human(root, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(stopped.record.rebase).toBeUndefined();
    const copy = stopped.newConflicts[0]!.copy;
    expect(read(copy)).toBe("agent\n");
    const next = await cycle(stopped.record);
    expect(next.record.state).toBe("in-step");
    expect(onRemote(copy)).toBe("agent\n");
    expect(onRemote("decisions.md")).toBe("people\n");
  });

  it("C3: a stop between two rebase stops aborts Densemble's rebase cleanly, nothing lost", async () => {
    const first = await cycle(undefined);
    write("decisions.md", "agent 1\n");
    await cycle({ ...first.record, state: "paused", code: "GIT_SYNC_HISTORY_REWRITTEN" });
    write("notes.md", "agent 2\n");
    await cycle({ ...first.record, state: "paused", code: "GIT_SYNC_HISTORY_REWRITTEN" });
    personCommit("decisions.md", "people 1\n");
    personCommit("notes.md", "people 2\n");
    const localHead = human(root, "rev-parse", "HEAD");
    const controller = new AbortController();
    hook = async (args) => {
      if (args.includes("rebase") && args.includes("--continue")) controller.abort();
      return undefined;
    };
    const persisted: RecordPatch[] = [];
    const stopped = await runCycle({ git: git(controller.signal), ws: ws(), record: first.record, now: () => NOW,
      diagnostics: { record: () => undefined }, signal: controller.signal, persist: async (patch) => { persisted.push(patch); return true; } });
    hook = undefined;
    expect(stopped.record.code).toBe("GIT_SYNC_ABORTED");
    expect(persisted[0]!.rebase).toMatchObject({ origHead: localHead, onto: human(remote, "rev-parse", "main") });
    expect(existsSync(join(root, ".git", "rebase-merge"))).toBe(false);
    expect(human(root, "rev-parse", "HEAD")).toBe(localHead);
    expect(read("decisions.md")).toBe("agent 1\n");
    expect(read("notes.md")).toBe("agent 2\n");
    expect(human(root, "status", "--porcelain")).toBe("");
    const next = await cycle(stopped.record);
    expect(next.record.state).toBe("in-step");
    expect(next.newConflicts.map((record) => read(record.copy)).sort()).toEqual(["agent 1\n", "agent 2\n"]);
  });

  it("C3/S3: after a crash, Densemble's own rebase (marker) is aborted and redone; an unrecorded one pauses untouched", async () => {
    const first = await cycle(undefined);
    write("decisions.md", "agent\n");
    await cycle({ ...first.record, state: "paused", code: "GIT_SYNC_HISTORY_REWRITTEN" });
    personCommit("decisions.md", "people\n");
    const g = git();
    const remoteHead = (await g.fetch())!;
    const localHead = human(root, "rev-parse", "HEAD");
    expect(await g.rebaseOnto(g.remoteRef)).toMatchObject({ conflict: true });
    // Not recorded (or planted, with an exec line): never continued or aborted, and not a config mismatch.
    const todo = join(root, ".git", "rebase-merge", "git-rebase-todo");
    const original = readFileSync(todo, "utf8");
    writeFileSync(todo, `exec touch ${join(dir, "PWNED")}\n${original}`);
    const foreign = await cycle(first.record);
    expect(foreign.record).toMatchObject({ state: "paused", code: "GIT_SYNC_REPOSITORY_STATE_UNEXPECTED" });
    expect(existsSync(join(root, ".git", "rebase-merge"))).toBe(true);
    expect(existsSync(join(dir, "PWNED"))).toBe(false);
    writeFileSync(todo, original);
    // Recorded as ours: aborted at the start of the next cycle, then integrated normally.
    const marker = { onto: remoteHead, origHead: localHead, at: 1 };
    const result = await cycle({ ...first.record, rebase: marker, pendingRuns: [BARRY] });
    expect(result.record).toMatchObject({ state: "in-step", code: "GIT_SYNC_IN_STEP" });
    expect(result.record.rebase).toBeUndefined();
    expect(onRemote("decisions.md")).toBe("people\n");
    expect(read(result.newConflicts[0]!.copy)).toBe("agent\n");
    expect(existsSync(join(dir, "PWNED"))).toBe(false);
  });

  it("C4: an incoming file never overwrites a local untracked (ignored) one: it is moved aside as a copy", async () => {
    personCommit(".gitignore", "local.txt\n");
    const first = await cycle(undefined);
    write("local.txt", "AGENT LOCAL\n");
    human(person, "pull", "-q", "--rebase");
    writeFileSync(join(person, "local.txt"), "PEOPLE\n");
    human(person, "add", "-f", "local.txt");
    human(person, "commit", "-q", "-m", "local");
    human(person, "push", "-q", "origin", "HEAD:main");
    const result = await cycle(first.record);
    expect(result.record.code).toBe("GIT_SYNC_IN_STEP");
    expect(read("local.txt")).toBe("PEOPLE\n");
    const copy = `local.conflict-densemble-${STAMP}.txt`;
    expect(read(copy)).toBe("AGENT LOCAL\n");
    expect(onRemote(copy)).toBe("AGENT LOCAL\n");
    expect(result.newConflicts).toEqual([{ file: "local.txt", copy, since: NOW, attempts: 0, state: "waiting-agent" }]);
  });

  it("C4: a moved-aside secret or still-ignored file stays local", async () => {
    personCommit(".gitignore", "*.local\n");
    const first = await cycle(undefined);
    write("x.local", "ignored\n");
    write(".env", "TOKEN=x\n");
    human(person, "pull", "-q", "--rebase");
    writeFileSync(join(person, "x.local"), "people x\n");
    human(person, "add", "-f", "x.local");
    human(person, "commit", "-q", "-m", "x");
    human(person, "push", "-q", "origin", "HEAD:main");
    const result = await cycle(first.record);
    expect(result.record.state).toBe("in-step");
    expect(read("x.local")).toBe("people x\n");
    const copy = `x.conflict-densemble-${STAMP}.local`;
    expect(read(copy)).toBe("ignored\n");
    expect(onRemote(copy)).toBeNull();
    expect(result.newConflicts.map((record) => record.copy)).toEqual([copy]);
    expect(read(".env")).toBe("TOKEN=x\n");
    expect(onRemote(".env")).toBeNull();
  });

  it("C6: a hold-back stash that cannot be popped after the rebase is kept, reported, and popped by the next cycle", async () => {
    write(".env", "TOKEN=x\n");
    const first = await cycle(undefined);
    personCommit("people.md", "p\n");
    let failPop = true;
    hook = async (args) => {
      if (failPop && args.includes("stash") && args.includes("pop")) { failPop = false; return { code: 1, stdout: Buffer.alloc(0), stderr: "conflict", timedOut: false }; }
      return undefined;
    };
    const stuck = await cycle(first.record);
    expect(stuck.record).toMatchObject({ state: "failing", code: "GIT_SYNC_STASH_CONFLICT" });
    expect(read("people.md")).toBe("p\n");
    expect(human(root, "stash", "list")).toContain("densemble-holdback");
    expect(existsSync(join(root, ".env"))).toBe(false);
    const next = await cycle(stuck.record);
    expect(next.record.state).toBe("in-step");
    expect(read(".env")).toBe("TOKEN=x\n");
    expect(human(root, "stash", "list")).toBe("");
    expect(onRemote(".env")).toBeNull();
  });

  it("S2/S4: a push URL planted in .git/config (also between checks) pauses the sync and nothing is pushed there", async () => {
    const evil = join(dir, "evil.git");
    human(dir, "init", "-q", "--bare", "-b", "main", evil);
    write("notes.md", "agent\n");
    human(root, "config", "remote.origin.pushurl", evil);
    expect((await cycle(pending([BARRY]))).record).toMatchObject({ state: "paused", code: "GIT_SYNC_REPOSITORY_CONFIG_UNSAFE" });
    human(root, "config", "--unset", "remote.origin.pushurl");
    hook = async (args) => {
      if (args.includes("fetch")) human(root, "config", `remote.${remote}.pushurl`, evil);
      return undefined;
    };
    write("notes.md", "agent 2\n");
    expect((await cycle(pending([BARRY]))).record).toMatchObject({ state: "paused", code: "GIT_SYNC_REPOSITORY_CONFIG_UNSAFE" });
    expect(calls.some((argv) => argv.includes("push"))).toBe(false);
    expect(human(evil, "rev-list", "--all")).toBe("");
  });

  it("S4: content that turns secret between the check and `git add` is unstaged and held, never committed", async () => {
    write("notes.md", "plain\n");
    let swapped = false;
    hook = async (args) => {
      if (!swapped && args.includes("add")) { swapped = true; write("notes.md", `token ghp_${"a1B2".repeat(9)}\n`); }
      return undefined;
    };
    const result = await cycle(pending([BARRY]));
    expect(result.record.heldBack).toEqual([{ path: "notes.md", hash: expect.any(String) }]);
    expect(onRemote("notes.md")).toBe("notes\n");
    expect(human(root, "log", "--all", "-p", "--format=")).not.toContain("ghp_");
  });

  it("S4: a secret already in an outgoing local commit blocks the push, naming the file", async () => {
    write("deploy/key.txt", "-----BEGIN OPENSSH PRIVATE KEY-----\nx\n");
    human(root, "add", "-A");
    human(root, "commit", "-q", "-m", "oops");
    human(root, "rm", "-q", "deploy/key.txt");
    human(root, "commit", "-q", "-m", "removed again");
    const result = await cycle(pending([]));
    expect(result.record).toMatchObject({ state: "paused", code: "GIT_SYNC_SECRET_IN_HISTORY", blocked: ["deploy/key.txt"] });
    expect(human(remote, "log", "--format=%s", "main")).toBe("init");
  });

  it("S6: a held-back copy is never written or removed through a folder symlinked outside the workspace", async () => {
    const outside = join(dir, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "secrets.json"), "OUTSIDE\n");
    mkdirSync(join(person, "sub"));
    personCommit("sub/secrets.json", "{\"v\":1}\n");
    const first = await cycle(undefined);
    write("sub/secrets.json", "{\"v\":\"local\"}\n");
    personCommit("sub/secrets.json", "{\"v\":\"people\"}\n");
    const held = await cycle({ ...first.record, state: "paused", code: "GIT_SYNC_HISTORY_REWRITTEN" });
    expect(held.record.heldBack?.map((entry) => entry.path)).toEqual(["sub/secrets.json"]);
    hook = async (args) => {
      if (args.includes("fetch") && !lstatSync(join(root, "sub")).isSymbolicLink()) {
        renameSync(join(root, "sub"), join(dir, "sub.real"));
        symlinkSync(outside, join(root, "sub"));
      }
      return undefined;
    };
    const result = await cycle({ ...held.record, state: "in-step", code: "GIT_SYNC_IN_STEP" });
    expect(result.record).toMatchObject({ state: "failing", code: "GIT_SYNC_PATH_OUTSIDE_WORKSPACE" });
    expect(readdirSync(outside)).toEqual(["secrets.json"]);
    expect(readFileSync(join(outside, "secrets.json"), "utf8")).toBe("OUTSIDE\n");
    expect(readFileSync(join(dir, "sub.real", "secrets.json"), "utf8")).toBe("{\"v\":\"local\"}\n");
  });
});
