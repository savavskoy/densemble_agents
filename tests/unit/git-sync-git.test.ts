import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertSafePush, backupRefName, checkGitVersion, classifyGitError, createGit, gitConfigArgs, gitEnv, GitError,
  githubKnownHosts, parseGitVersion, parseStatus, sshCommand, spawnGit, toolCandidates, unsafeConfigKeys, writeKnownHosts,
  type GitProcess, type GitRunResult,
} from "../../src/modules/git-sync/git.js";

const codeOf = async (promise: Promise<unknown>) => promise.then(() => "OK", (error: unknown) => (error as GitError).code);

describe("assertSafePush", () => {
  it.each([
    [["push", "--", "url", "HEAD:refs/heads/main"], true],
    [["push", "--force", "--", "url", "HEAD:refs/heads/main"], false],
    [["push", "--force-with-lease", "url", "HEAD:refs/heads/main"], false],
    [["push", "--force-if-includes", "url", "HEAD:refs/heads/main"], false],
    [["push", "-f", "url", "HEAD:refs/heads/main"], false],
    [["push", "-uf", "url", "HEAD:refs/heads/main"], false],
    [["push", "-d", "url", "main"], false],
    [["push", "--mirror", "url"], false],
    [["push", "--delete", "url", "main"], false],
    [["push", "--prune", "url", "HEAD:refs/heads/main"], false],
    [["push", "--all", "url"], false],
    [["push", "--tags", "url"], false],
    [["push", "--", "url", "+HEAD:refs/heads/main"], false],
    [["push", "--", "url", ":refs/heads/main"], false],
  ])("%j → allowed %s", (argv, allowed) => {
    if (allowed) expect(() => assertSafePush(argv)).not.toThrow();
    else expect(() => assertSafePush(argv)).toThrow(expect.objectContaining({ code: "GIT_SYNC_FORBIDDEN_ARGS" }));
  });
});

describe("classifyGitError", () => {
  it.each([
    ["ssh: Could not resolve hostname github.com: nodename nor servname provided\nfatal: Could not read from remote repository.", "fetch", "GIT_SYNC_UNREACHABLE"],
    ["ssh: connect to host github.com port 22: Connection refused", "fetch", "GIT_SYNC_UNREACHABLE"],
    ["ssh: connect to host github.com port 22: Operation timed out", "push", "GIT_SYNC_UNREACHABLE"],
    ["git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.", "fetch", "GIT_SYNC_AUTH_FAILED"],
    ["ERROR: Repository not found.\nfatal: Could not read from remote repository.", "clone", "GIT_SYNC_AUTH_FAILED"],
    ["Host key verification failed.\nfatal: Could not read from remote repository.", "fetch", "GIT_SYNC_HOST_KEY_MISMATCH"],
    ["@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@", "push", "GIT_SYNC_HOST_KEY_MISMATCH"],
    [" ! [rejected]        HEAD -> main (non-fast-forward)\nerror: failed to push some refs", "push", "GIT_SYNC_NON_FAST_FORWARD"],
    [" ! [rejected]        HEAD -> main (fetch first)\nerror: failed to push some refs", "push", "GIT_SYNC_NON_FAST_FORWARD"],
    ["ERROR: The key you are authenticating with has been marked as read only.\nfatal: Could not read from remote repository.", "push", "GIT_SYNC_KEY_READ_ONLY"],
    ["ERROR: Permission to o/r.git denied to deploy key\nfatal: Could not read from remote repository.", "push", "GIT_SYNC_KEY_READ_ONLY"],
    ["fatal: Remote branch main not found in upstream origin", "clone", "GIT_SYNC_CLONE_FAILED"],
    ["error: something else", "local", "GIT_SYNC_GIT_FAILED"],
  ] as const)("%s (%s) → %s", (stderr, op, code) => {
    expect(classifyGitError(stderr, op)).toBe(code);
  });
});

describe("sshCommand", () => {
  it("passes only the key and pinned host keys, quoting paths for the shell", () => {
    expect(sshCommand("/keys/kb", "/data/known_hosts")).toBe("ssh -i '/keys/kb' -o IdentitiesOnly=yes -o IdentityAgent=none " +
      "-o BatchMode=yes -o StrictHostKeyChecking=yes -o 'UserKnownHostsFile=\"/data/known_hosts\"' " +
      "-o GlobalKnownHostsFile=/dev/null -F /dev/null");
  });

  it("survives spaces and quotes, as ssh itself reads them", () => {
    const dir = mkdtempSync(join(tmpdir(), "densemble-git-ssh-"));
    try {
      const key = join(dir, "my key's file");
      writeFileSync(key, "");
      const known = join(dir, "Application Support", "known hosts");
      const resolved = execFileSync("sh", ["-c", `${sshCommand(key, known)} -G github.com`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      expect(resolved).toContain(`identityfile ${key}\n`);
      expect(resolved).toContain(`userknownhostsfile ${known}\n`);
      expect(resolved).toContain("stricthostkeychecking true\n");
      expect(resolved).toContain("identitiesonly yes\n");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.each(["/keys/k%h", "/keys/${HOME}", "/keys/a\"b", "/keys/a\nb", "relative/key"])("refuses %j", (path) => {
    expect(() => sshCommand(path, "/data/known_hosts")).toThrow(expect.objectContaining({ code: "GIT_SYNC_KEY_UNREADABLE" }));
  });
});

describe("pure helpers", () => {
  it("builds an isolated environment and command-line overrides (research R3)", () => {
    const env = gitEnv({ root: "/w/tech", dataPath: "/data", keyPath: "/k/key", knownHostsPath: "/data/known_hosts", path: "/bin" });
    expect(env).toMatchObject({ PATH: "/bin", HOME: "/data", LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "false", SSH_ASKPASS: "false", GIT_CEILING_DIRECTORIES: "/w" });
    expect(env.GIT_SSH_COMMAND).toBe(sshCommand("/k/key", "/data/known_hosts"));
    expect(Object.keys(env)).not.toContain("SSH_AUTH_SOCK");
    const args = gitConfigArgs();
    for (const setting of ["core.hooksPath=/dev/null", "core.fsmonitor=false", "core.sshCommand=", "credential.helper=",
      "commit.gpgSign=false", "rebase.autoStash=false", "pull.rebase=false", "core.autocrlf=false", "submodule.recurse=false",
      "protocol.allow=never", "protocol.ssh.allow=always"]) expect(args).toContain(setting);
    expect(args).not.toContain("protocol.file.allow=always");
    expect(gitConfigArgs(true)).toContain("protocol.file.allow=always");
  });

  it("parses versions, status, backup names and unsafe config", () => {
    expect(parseGitVersion("git version 2.39.5 (Apple Git-154)")).toEqual([2, 39, 5]);
    expect(parseGitVersion("git version 2.34")).toEqual([2, 34, 0]);
    expect(parseStatus(" M a.md\0?? new file.md\0R  b.md\0old b.md\0UU c.md\0")).toEqual([
      { x: " ", y: "M", path: "a.md" }, { x: "?", y: "?", path: "new file.md" }, { x: "R", y: " ", path: "b.md", from: "old b.md" },
      { x: "U", y: "U", path: "c.md" },
    ]);
    expect(backupRefName(new Date("2026-11-10T14:05:01.123Z"))).toBe("refs/densemble/backup/20261110T140501Z");
    expect(backupRefName(new Date("2026-11-10T14:05:01Z"), 2)).toBe("refs/densemble/backup/20261110T140501Z-2");
    expect(unsafeConfigKeys(["core.bare", "remote.origin.url", "filter.x.clean", "core.hooksPath", "include.path",
      "url.ssh://evil/.insteadof", "merge.ours.driver", "branch.main.remote"]))
      .toEqual(["filter.x.clean", "core.hooksPath", "include.path", "url.ssh://evil/.insteadof", "merge.ours.driver"]);
  });

  it("pins GitHub's three host keys", () => {
    const lines = githubKnownHosts().trim().split("\n");
    expect(lines.map((line) => line.split(" ").slice(0, 2).join(" "))).toEqual(
      ["github.com ssh-ed25519", "github.com ecdsa-sha2-nistp256", "github.com ssh-rsa"]);
  });

  it("gates the Git version", async () => {
    const fake = (stdout: string, code = 0): GitProcess => async () => ({ code, stdout: Buffer.from(stdout), stderr: "", timedOut: false });
    expect(await checkGitVersion({ runner: fake("git version 2.34.1\n") })).toEqual({ ok: true, version: "2.34.1" });
    expect(await checkGitVersion({ runner: fake("git version 2.33.8\n") })).toEqual({ ok: false, code: "GIT_SYNC_GIT_TOO_OLD" });
    expect(await checkGitVersion({ runner: fake("", 127) })).toEqual({ ok: false, code: "GIT_SYNC_GIT_MISSING" });
    expect(await checkGitVersion({ gitPath: "/nonexistent/git" })).toEqual({ ok: false, code: "GIT_SYNC_GIT_MISSING" });
    expect((await checkGitVersion()).ok).toBe(true);
  });
});

/** "People" editing the repository directly, with their own config isolated from the user's. */
const humanEnv = {
  PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Person", GIT_AUTHOR_EMAIL: "person@example.invalid", GIT_COMMITTER_NAME: "Person",
  GIT_COMMITTER_EMAIL: "person@example.invalid",
};
const human = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "protocol.file.allow=always", ...args], { cwd, env: humanEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

describe("git runner against real repositories", () => {
  let dir: string;
  let remote: string;
  let person: string;
  let root: string;
  let calls: string[][];

  const recording: GitProcess = async (executable, args, options): Promise<GitRunResult> => {
    calls.push([...args]);
    return spawnGit(executable, args, options);
  };
  const make = (overrides: { root?: string; branch?: string } = {}) => createGit({
    root: overrides.root ?? root, url: remote, branch: overrides.branch ?? "main", keyPath: join(dir, "key"), dataPath: join(dir, "data"),
    knownHostsPath: join(dir, "data", "known_hosts"), runner: recording, allowFileProtocol: true,
  });
  const personCommit = (file: string, content: string) => {
    human(person, "pull", "-q", "--rebase");
    writeFileSync(join(person, file), content);
    human(person, "add", "-A");
    human(person, "commit", "-q", "-m", `person: ${file}`);
    human(person, "push", "-q", "origin", "HEAD:main");
  };
  const agentCommit = async (git: ReturnType<typeof make>, file: string, content: string) => {
    writeFileSync(join(root, file), content);
    await git.addAllExcept([]);
    return git.commit({ authorName: "Barry", authorEmail: "barry@agents.densemble.invalid", message: "Barry: update\n\nRequested-by: Oleh\n" });
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "densemble-git-sync-"));
    calls = [];
    remote = join(dir, "remote.git");
    human(dir, "init", "-q", "--bare", "-b", "main", remote);
    person = join(dir, "person");
    human(dir, "clone", "-q", remote, person);
    human(person, "symbolic-ref", "HEAD", "refs/heads/main");
    writeFileSync(join(person, "decisions.md"), "one\n");
    human(person, "add", "-A");
    human(person, "commit", "-q", "-m", "init");
    human(person, "push", "-q", "origin", "main");
    root = join(dir, "workspace");
    mkdirSync(root);
    mkdirSync(join(dir, "data"));
  });
  afterEach(() => {
    // FR-018: no argument list the runner produced may force, delete or rewrite a remote.
    for (const argv of calls) {
      const push = argv.indexOf("push");
      if (push >= 0) expect(() => assertSafePush(argv.slice(push))).not.toThrow();
      expect(argv.some((arg) => arg.startsWith("--force"))).toBe(false);
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("clones into an empty folder and reports repository facts", async () => {
    const git = make();
    expect(await git.isRepository()).toBe(false);
    await git.clone();
    expect(await git.isRepository()).toBe(true);
    expect(await git.originUrl()).toBe(remote);
    expect(await git.currentBranch()).toBe("main");
    expect(readFileSync(join(root, "decisions.md"), "utf8")).toBe("one\n");
    expect(await git.headSha()).toMatch(/^[0-9a-f]{40}$/);
    expect(unsafeConfigKeys(await git.localConfigKeys())).toEqual([]);
    expect(await git.version()).toMatch(/^\d+\.\d+\.\d+$/);
    expect(await codeOf(git.clone())).toBe("GIT_SYNC_FOLDER_NOT_REPOSITORY");
  });

  it("does not treat a subfolder of another repository as a repository", async () => {
    await make().clone();
    const inner = join(root, "sub");
    mkdirSync(inner);
    expect(await make({ root: inner }).isRepository()).toBe(false);
  });

  it("refuses the file protocol unless the test option allows it", async () => {
    const git = createGit({ root, url: remote, branch: "main", keyPath: join(dir, "key"), dataPath: join(dir, "data"),
      knownHostsPath: join(dir, "data", "known_hosts") });
    expect(await codeOf(git.clone())).toBe("GIT_SYNC_CLONE_FAILED");
  });

  it("ignores the user's and the repository's hooks and identity", async () => {
    const git = make();
    await git.clone();
    mkdirSync(join(root, ".git", "hooks"), { recursive: true });
    writeFileSync(join(root, ".git", "hooks", "pre-commit"), "#!/bin/sh\ntouch \"$(dirname \"$0\")/../../HOOK_RAN\"\nexit 1\n", { mode: 0o755 });
    human(root, "config", "core.hooksPath", ".git/hooks");
    expect(unsafeConfigKeys(await git.localConfigKeys())).toEqual(["core.hookspath"]);
    const sha = await agentCommit(git, "decisions.md", "two\n");
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(() => statSync(join(root, "HOOK_RAN"))).toThrow();
    expect(human(root, "log", "-1", "--format=%an <%ae>|%cn <%ce>|%B")).toBe(
      "Barry <barry@agents.densemble.invalid>|Densemble <densemble@densemble.invalid>|Barry: update\n\nRequested-by: Oleh");
    expect(await git.commit({ authorName: "Barry", authorEmail: "b@x.invalid", message: "nothing" })).toBeNull();
  });

  it("stages with exclusions and lists status with renames", async () => {
    const git = make();
    await git.clone();
    writeFileSync(join(root, "new.md"), "n\n");
    writeFileSync(join(root, ".env"), "TOKEN=x\n");
    human(root, "mv", "decisions.md", "renamed.md");
    const status = await git.statusPorcelain();
    expect(status).toEqual(expect.arrayContaining([
      { x: "R", y: " ", path: "renamed.md", from: "decisions.md" }, { x: "?", y: "?", path: "new.md" }, { x: "?", y: "?", path: ".env" },
    ]));
    await git.addAllExcept([".env"]);
    expect(await git.hasStagedChanges()).toBe(true);
    await git.commit({ authorName: "Barry", authorEmail: "b@x.invalid", message: "m" });
    expect(await git.statusPorcelain()).toEqual([{ x: "?", y: "?", path: ".env" }]);
    writeFileSync(join(root, "*.md"), "literal\n");
    await git.add(["*.md"]);
    expect(await git.statusPorcelain()).toEqual([{ x: "A", y: " ", path: "*.md" }, { x: "?", y: "?", path: ".env" }]);
  });

  it("fetches, counts ahead/behind, fast-forwards and pushes", async () => {
    const git = make();
    await git.clone();
    const seen = await git.headSha();
    personCommit("people.md", "p\n");
    await agentCommit(git, "agent.md", "a\n");
    const remoteHead = await git.fetch();
    expect(remoteHead).toBe(await git.remoteSha());
    expect(await git.aheadBehind()).toEqual({ ahead: 1, behind: 1 });
    expect(await git.isAncestor(seen!, remoteHead!)).toBe(true);
    expect(await git.rebaseOnto(git.remoteRef)).toEqual({ ok: true });
    expect(await git.aheadBehind()).toEqual({ ahead: 1, behind: 0 });
    await git.push();
    expect(human(remote, "rev-parse", "refs/heads/main")).toBe(await git.headSha());
    expect(readFileSync(join(root, "people.md"), "utf8")).toBe("p\n");
    expect(calls.filter((argv) => argv.includes("push")).map((argv) => argv.slice(argv.indexOf("push"))))
      .toEqual([["push", "--", remote, "HEAD:refs/heads/main"]]);
  });

  it("reports a non-fast-forward push without forcing", async () => {
    const git = make();
    await git.clone();
    personCommit("people.md", "p\n");
    await agentCommit(git, "agent.md", "a\n");
    expect(await codeOf(git.push())).toBe("GIT_SYNC_NON_FAST_FORWARD");
    expect(human(person, "log", "-1", "--format=%s")).toBe("person: people.md");
    expect(human(remote, "rev-parse", "refs/heads/main")).toBe(human(person, "rev-parse", "HEAD"));
  });

  it("stops a rebase on conflicts, keeps the repository side and the agent's version, continues", async () => {
    const git = make();
    await git.clone();
    const local = await agentCommit(git, "decisions.md", "agent\n");
    writeFileSync(join(root, "gone.md"), "agent only\n");
    await git.addAllExcept([]);
    await git.commit({ authorName: "Barry", authorEmail: "b@x.invalid", message: "add gone" });
    personCommit("decisions.md", "person\n");
    await git.fetch();
    await git.updateRef(backupRefName(new Date("2026-11-10T14:05:00Z")), (await git.headSha())!);
    const result = await git.rebaseOnto(git.remoteRef);
    expect(result).toEqual({ conflict: true, paths: ["decisions.md"] });
    expect(await git.rebaseInProgress()).toBe(true);
    expect(await git.conflictPaths()).toEqual(["decisions.md"]);
    expect((await git.showRebaseHead("decisions.md"))?.toString()).toBe("agent\n");
    expect(await git.showRebaseHead("missing.md")).toBeNull();
    expect(await git.checkoutOurs("decisions.md")).toBe(true);
    writeFileSync(join(root, "decisions.conflict-barry-20261110-1405.md"), "agent\n");
    await git.add(["decisions.conflict-barry-20261110-1405.md"]);
    expect(await git.rebaseContinue()).toEqual({ ok: true });
    expect(await git.rebaseInProgress()).toBe(false);
    expect(readFileSync(join(root, "decisions.md"), "utf8")).toBe("person\n");
    expect(readFileSync(join(root, "gone.md"), "utf8")).toBe("agent only\n");
    await git.push();
    expect(await git.listBackups()).toEqual(["refs/densemble/backup/20261110T140500Z"]);
    expect(human(root, "rev-parse", "refs/densemble/backup/20261110T140500Z~1")).toBe(local);
    expect(await codeOf(git.updateRef(backupRefName(new Date("2026-11-10T14:05:00Z")), (await git.headSha())!)))
      .toBe("GIT_SYNC_GIT_FAILED");
  });

  it("resolves a modify/delete conflict by removing the file and rebases onto a rewritten history with `from`", async () => {
    const git = make();
    await git.clone();
    await agentCommit(git, "decisions.md", "agent\n");
    human(person, "rm", "-q", "decisions.md");
    human(person, "commit", "-q", "-m", "delete");
    human(person, "push", "-q", "origin", "HEAD:main");
    await git.fetch();
    const result = await git.rebaseOnto(git.remoteRef);
    expect(result).toEqual({ conflict: true, paths: ["decisions.md"] });
    expect(await git.checkoutOurs("decisions.md")).toBe(false);
    await git.rm("decisions.md");
    writeFileSync(join(root, "decisions.conflict-barry.md"), (await git.showRebaseHead("decisions.md"))!);
    await git.add(["decisions.conflict-barry.md"]);
    expect(await git.rebaseContinue()).toEqual({ ok: true });
    expect(await git.statusPorcelain()).toEqual([]);

    // Rewritten history: only local work after the last seen remote tip is replayed.
    const lastSeen = (await git.remoteSha())!;
    await agentCommit(git, "after.md", "x\n");
    human(person, "pull", "-q", "--rebase");
    human(person, "commit", "-q", "--amend", "-m", "rewritten");
    human(person, "push", "-q", "--force", "origin", "HEAD:main");
    const rewritten = (await git.fetch())!;
    expect(await git.isAncestor(lastSeen, rewritten)).toBe(false);
    expect(await git.rebaseOnto(git.remoteRef, { from: lastSeen })).toEqual({ ok: true });
    // The unpushed conflict-copy commit and the new one; the rewritten commit is not duplicated.
    expect(await git.aheadBehind()).toEqual({ ahead: 2, behind: 0 });
    expect(human(root, "log", "--format=%s", "-3")).toBe("Barry: update\nBarry: update\nrewritten");
  });

  it("aborts a stopped rebase back to the local state", async () => {
    const git = make();
    await git.clone();
    const local = await agentCommit(git, "decisions.md", "agent\n");
    personCommit("decisions.md", "person\n");
    await git.fetch();
    expect(await git.rebaseOnto(git.remoteRef)).toMatchObject({ conflict: true });
    await git.rebaseAbort();
    expect(await git.rebaseInProgress()).toBe(false);
    expect(await git.headSha()).toBe(local);
    expect(await git.mergeInProgress()).toBe(false);
    expect(await codeOf(git.mergeAbort())).toBe("GIT_SYNC_GIT_FAILED");
  });

  it("stashes held-back paths around a rebase and restores them", async () => {
    const git = make();
    await git.clone();
    writeFileSync(join(root, ".env"), "TOKEN=x\n");
    writeFileSync(join(root, "decisions.md"), "local secret edit\n");
    expect(await git.stashPush([".env", "decisions.md"], "densemble-holdback")).toBe(true);
    expect(await git.statusPorcelain()).toEqual([]);
    expect(await git.stashPush(["nothing.md"], "densemble-holdback")).toBe(false);
    personCommit("people.md", "p\n");
    await git.fetch();
    expect(await git.rebaseOnto(git.remoteRef)).toEqual({ ok: true });
    expect(await git.stashPop("other")).toBe(false);
    expect(await git.stashPop("densemble-holdback")).toBe(true);
    expect(readFileSync(join(root, ".env"), "utf8")).toBe("TOKEN=x\n");
    expect(readFileSync(join(root, "decisions.md"), "utf8")).toBe("local secret edit\n");
    expect(await git.stashPop("densemble-holdback")).toBe(false);
  });

  it("unstages, restores, names blobs and reads the replayed commit", async () => {
    const git = make();
    await git.clone();
    writeFileSync(join(root, ".env"), "TOKEN=x\n");
    writeFileSync(join(root, "decisions.md"), "changed\n");
    await git.add([".env", "decisions.md"]);
    await git.unstage([".env", "decisions.md"]);
    expect(await git.hasStagedChanges()).toBe(false);
    expect(readFileSync(join(root, "decisions.md"), "utf8")).toBe("changed\n");
    await git.restore(["decisions.md"]);
    expect(readFileSync(join(root, "decisions.md"), "utf8")).toBe("one\n");
    expect(await git.statusPorcelain()).toEqual([{ x: "?", y: "?", path: ".env" }]);
    expect(await git.blobId("HEAD", "decisions.md")).toBe(human(root, "rev-parse", "HEAD:decisions.md"));
    expect(await git.blobId("HEAD", ".env")).toBeNull();
    expect(await git.rebaseHeadCommit()).toBeNull();
    await agentCommit(git, "decisions.md", "agent\n");
    personCommit("decisions.md", "person\n");
    await git.fetch();
    expect(await git.blobId(git.remoteRef, "decisions.md")).toBe(human(root, "rev-parse", `${git.remoteRef}:decisions.md`));
    expect(await git.rebaseOnto(git.remoteRef)).toMatchObject({ conflict: true });
    expect(await git.rebaseHeadCommit()).toEqual({ authorEmail: "barry@agents.densemble.invalid", message: "Barry: update\n\nRequested-by: Oleh\n\n" });
    await git.rebaseAbort();
  });

  it("refuses refs outside the backup namespace and unsafe branch names", async () => {
    const git = make();
    await git.clone();
    const head = (await git.headSha())!;
    for (const name of ["refs/heads/main", "refs/densemble/backup/../heads/main", "refs/densemble/other/x"]) {
      expect(await codeOf(git.updateRef(name, head))).toBe("GIT_SYNC_FORBIDDEN_ARGS");
    }
    expect(await codeOf(git.updateRef("refs/densemble/backup/x", "HEAD"))).toBe("GIT_SYNC_FORBIDDEN_ARGS");
    expect(() => make({ branch: "-main" })).toThrow(expect.objectContaining({ code: "GIT_SYNC_BRANCH_INVALID" }));
    expect(() => make({ branch: "a:b" })).toThrow(expect.objectContaining({ code: "GIT_SYNC_BRANCH_INVALID" }));
  });

  it("maps a missing remote branch at clone and a slow call to fixed codes", async () => {
    expect(await codeOf(make({ branch: "nope" }).clone())).toBe("GIT_SYNC_CLONE_FAILED");
    const slow = createGit({ root, url: remote, branch: "main", keyPath: join(dir, "key"), dataPath: join(dir, "data"),
      knownHostsPath: join(dir, "data", "known_hosts"), allowFileProtocol: true,
      runner: async () => ({ code: null, stdout: Buffer.alloc(0), stderr: "", timedOut: true }) });
    expect(await codeOf(slow.fetch())).toBe("GIT_SYNC_TIMEOUT");
  });

  it("writes pinned known_hosts (0600) or uses the configured file", async () => {
    const data = join(dir, "data2");
    const path = await writeKnownHosts(data);
    expect(path).toBe(join(data, "known_hosts"));
    expect(readFileSync(path, "utf8")).toBe(githubKnownHosts());
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const custom = join(dir, "custom_hosts");
    writeFileSync(custom, "example.com ssh-ed25519 AAAA\n");
    expect(await writeKnownHosts(data, custom)).toBe(custom);
    expect(await codeOf(writeKnownHosts(data, join(dir, "missing")))).toBe("GIT_SYNC_KNOWN_HOSTS_INVALID");
  });

  it("S2: what git clone writes passes the allowlist; anything else (with values) does not", async () => {
    const git = make();
    await git.clone();
    const entries = await git.localConfig();
    expect(entries.map((entry) => entry.key)).toEqual(expect.arrayContaining(["core.bare", "remote.origin.url", "remote.origin.fetch",
      "remote.origin.tagopt", "branch.main.remote", "branch.main.merge"]));
    expect(unsafeConfigKeys(entries)).toEqual([]);
    expect(unsafeConfigKeys([{ key: "core.bare", value: "true" }, { key: "core.bare", value: null }, { key: "core.repositoryformatversion", value: "2" },
      { key: "extensions.objectformat", value: "sha1" }, { key: "extensions.refstorage", value: "reftable" }, { key: "remote.origin.pushurl", value: "x" },
      { key: "remote.origin.tagopt", value: "--upload-pack=x" }, { key: "user.name", value: "Oleh" }, { key: "log.showsignature", value: "true" }]))
      .toEqual(["core.bare", "core.bare", "core.repositoryformatversion", "extensions.refstorage", "remote.origin.pushurl",
        "remote.origin.tagopt", "log.showsignature"]);
    human(root, "config", "user.name", "Owner");
    expect(unsafeConfigKeys(await git.localConfig())).toEqual([]);
    expect(await git.dotGitIsDirectory()).toBe(true);
  });

  it("C3: the stop signal ends network calls only; local Git work is never killed", async () => {
    const controller = new AbortController();
    const git = createGit({ root, url: remote, branch: "main", keyPath: join(dir, "key"), dataPath: join(dir, "data"),
      knownHostsPath: join(dir, "data", "known_hosts"), runner: recording, allowFileProtocol: true, signal: controller.signal });
    await git.clone();
    controller.abort();
    expect(await git.headSha()).toMatch(/^[0-9a-f]{40}$/);
    writeFileSync(join(root, "decisions.md"), "local\n");
    await git.addAllExcept([]);
    expect(await git.commit({ authorName: "A", authorEmail: "a@x.invalid", message: "m" })).toMatch(/^[0-9a-f]{40}$/);
    expect(await codeOf(git.fetch())).toBe("GIT_SYNC_ABORTED");
    expect(await codeOf(git.push())).toBe("GIT_SYNC_ABORTED");
  });

  it("S4: reads staged and outgoing blobs, stage 3 of a conflict and a rebase's own record", async () => {
    const git = make();
    await git.clone();
    writeFileSync(join(root, "a.md"), "A\n");
    await git.addAllExcept([]);
    const staged = await git.stagedBlobs();
    expect(staged.map((entry) => entry.path)).toEqual(["a.md"]);
    const blobs = await git.readBlobs([...staged.map((entry) => entry.id), "0".repeat(40)], 1024);
    expect(blobs.get(staged[0]!.id)).toEqual(Buffer.from("A\n"));
    expect((await git.readBlobs(staged.map((entry) => entry.id), 1)).get(staged[0]!.id)).toBe("large");
    await git.commit({ authorName: "A", authorEmail: "a@x.invalid", message: "m" });
    await git.fetch();
    expect((await git.outgoingObjects()).filter((object) => object.path === "a.md")).toHaveLength(1);
    await agentCommit(git, "decisions.md", "agent\n");
    personCommit("decisions.md", "person\n");
    const remoteHead = (await git.fetch())!;
    const head = (await git.headSha())!;
    expect(await git.rebaseOnto(git.remoteRef)).toMatchObject({ conflict: true });
    expect(await git.showStage("decisions.md", 3)).toEqual(Buffer.from("agent\n"));
    expect(await git.showStage("decisions.md", 2)).toEqual(Buffer.from("person\n"));
    expect(await git.rebaseState()).toEqual({ onto: remoteHead, origHead: head, picksOnly: true });
    await git.rebaseAbort();
    expect(await git.rebaseState()).toBeNull();
  });

  it("S7: known_hosts is rewritten when changed or replaced by a symlink, never written through one", async () => {
    const data = join(dir, "data3");
    const path = await writeKnownHosts(data);
    writeFileSync(path, "github.com ssh-ed25519 ATTACKER\n");
    await writeKnownHosts(data);
    expect(readFileSync(path, "utf8")).toBe(githubKnownHosts());
    const target = join(dir, "target");
    writeFileSync(target, "untouched\n");
    rmSync(path);
    symlinkSync(target, path);
    await writeKnownHosts(data);
    expect(lstatSync(path).isSymbolicLink()).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(githubKnownHosts());
    expect(readFileSync(target, "utf8")).toBe("untouched\n");
    chmodSync(path, 0o644);
    await writeKnownHosts(data);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(await codeOf(writeKnownHosts(data, dir))).toBe("GIT_SYNC_KNOWN_HOSTS_INVALID");
  });
});

describe("S10: tool resolution", () => {
  it("prefers /usr/bin, then PATH order, only executable files; ssh runs by absolute path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "densemble-git-tools-"));
    try {
      const first = join(dir, "first");
      const second = join(dir, "second");
      mkdirSync(first);
      mkdirSync(second);
      writeFileSync(join(first, "fake-tool"), "", { mode: 0o644 });
      writeFileSync(join(second, "fake-tool"), "#!/bin/sh\n", { mode: 0o755 });
      expect(await toolCandidates("fake-tool", `${first}:relative:${second}`)).toEqual([join(second, "fake-tool")]);
      const git = await toolCandidates("git", "");
      if (statSync("/usr/bin/git", { throwIfNoEntry: false })) expect(git[0]).toBe("/usr/bin/git");
      expect(sshCommand("/k", "/kh", "/usr/bin/ssh").startsWith("/usr/bin/ssh -i ")).toBe(true);
      expect(() => sshCommand("/k", "/kh", "ssh x")).toThrow();
      expect(() => sshCommand("/k", "/kh", "relative/ssh")).toThrow();
      expect(gitEnv({ root: "/w", dataPath: "/d", keyPath: "/k", knownHostsPath: "/kh", sshPath: "/opt/ssh" }).GIT_SSH_COMMAND)
        .toBe(sshCommand("/k", "/kh", "/opt/ssh"));
      const resolved = await checkGitVersion();
      expect(resolved).toMatchObject({ ok: true, path: expect.stringMatching(/^\/.*git$/) });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
