import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkKey, gitSyncSchema, isValidBranch, isValidRepository, moduleSettings, repositoryIdentity, validateWorkspaces,
  type GitSyncConfig,
} from "../../src/modules/git-sync/settings.js";

const core = {
  workspaces: [
    { id: "tech", name: "Technical base", path: "/workspaces/tech", ownerUserId: 111 },
    { id: "ops", name: "Ops", path: "/workspaces/ops", ownerUserId: 111 },
  ],
  managedRoots: ["/srv/densemble/data", "/srv/densemble/code"],
  resolveFromConfig: (path: string) => resolve("/srv/config", path),
};
const entry = { repository: "git@github.com:MaxiTalk-School/kb-tech.git", keyPath: "/state/keys/kb-tech" };
const one = (settings: Partial<typeof entry> & Record<string, unknown>, id = "tech") =>
  validateWorkspaces({ workspaces: { [id]: { ...entry, ...settings } } } as GitSyncConfig, core)[0];

describe("gitSyncSchema", () => {
  it("accepts the contract example and applies no hidden fields", () => {
    const parsed = gitSyncSchema.parse({ failureNoticeMinutes: 30, workspaces: { tech: { ...entry, branch: "main",
      intervalMinutes: 5, holdBack: ["private/**"] } } });
    expect(parsed.workspaces.tech).toEqual({ ...entry, branch: "main", intervalMinutes: 5, holdBack: ["private/**"] });
  });

  it.each([
    { workspaces: { tech: { ...entry, extra: 1 } } },
    { workspaces: {}, other: true },
    { workspaces: { tech: { ...entry, intervalMinutes: 0 } } },
    { workspaces: { tech: { ...entry, intervalMinutes: 1441 } } },
    { workspaces: { tech: { ...entry, intervalMinutes: 1.5 } } },
    { failureNoticeMinutes: 4, workspaces: {} },
    { failureNoticeMinutes: 1441, workspaces: {} },
    { workspaces: { tech: { ...entry, holdBack: Array.from({ length: 51 }, (_, index) => `x${index}`) } } },
    { workspaces: { tech: { repository: entry.repository } } },
    {},
  ])("rejects %j", (settings) => {
    expect(gitSyncSchema.safeParse(settings).success).toBe(false);
  });
});

describe("validateWorkspaces", () => {
  it("resolves defaults and paths", () => {
    expect(one({})).toEqual({ ok: true, id: "tech", name: "Technical base", root: "/workspaces/tech", ownerUserId: 111,
      repository: entry.repository, url: "ssh://git@github.com/MaxiTalk-School/kb-tech", branch: "main",
      keyPath: "/state/keys/kb-tech", intervalMs: 300_000, holdBack: [] });
    expect(one({ keyPath: "keys/kb", branch: "release/2026", intervalMinutes: 1, holdBack: ["private/**"] })).toMatchObject({
      keyPath: "/srv/config/keys/kb", branch: "release/2026", intervalMs: 60_000, holdBack: ["private/**"] });
    expect(moduleSettings({ workspaces: {} }, core)).toEqual({ failureNoticeMs: 30 * 60_000 });
    expect(moduleSettings({ failureNoticeMinutes: 5, knownHostsPath: "hosts", workspaces: {} }, core))
      .toEqual({ failureNoticeMs: 5 * 60_000, knownHostsPath: "/srv/config/hosts" });
  });

  it("fails only the bad workspace", () => {
    const results = validateWorkspaces({ workspaces: { tech: entry, ops: { ...entry, repository: "https://github.com/o/r" },
      nope: entry } }, core);
    expect(results.map((result) => [result.id, result.ok ? "ok" : result.code])).toEqual([
      ["tech", "ok"], ["ops", "GIT_SYNC_REPOSITORY_INVALID"], ["nope", "GIT_SYNC_WORKSPACE_UNKNOWN"]]);
  });

  it.each(["/workspaces/tech/.keys/k", "/workspaces/ops/k", "/srv/densemble/data/k", "/srv/densemble/code"])(
    "refuses a key inside a workspace or managed root: %s", (keyPath) => {
      expect(one({ keyPath })).toEqual({ ok: false, id: "tech", code: "GIT_SYNC_KEY_INSIDE_WORKSPACE" });
    });

  it.each(["/keys/k%h", "/keys/${HOME}"])("refuses a key path ssh would expand: %s", (keyPath) => {
    expect(one({ keyPath })).toEqual({ ok: false, id: "tech", code: "GIT_SYNC_KEY_UNREADABLE" });
  });

  it("refuses a bad branch", () => {
    expect(one({ branch: "main..x" })).toEqual({ ok: false, id: "tech", code: "GIT_SYNC_BRANCH_INVALID" });
  });
});

describe("repository URLs", () => {
  it.each([
    "git@github.com:o/r", "git@github.com:o/r.git", "git@github.com:MaxiTalk-School/kb-tech.git", "ssh://git@github.com/o/r",
    "ssh://git@github.com/o/r.git", "ssh://git@github.com:2222/o/r.git", "ssh://git@gitlab.example.org/o/r/", "git@host:o.x/r_y-z",
  ])("accepts %s", (url) => { expect(isValidRepository(url)).toBe(true); });

  it.each([
    "", "https://github.com/o/r.git", "http://github.com/o/r", "file:///tmp/r.git", "/tmp/r.git", "git@github.com:o/r?x=1",
    "git@github.com:o/r#frag", "ssh://git:secret@github.com/o/r", "ssh://user@github.com/o/r", "root@github.com:o/r",
    " git@github.com:o/r", "git@github.com:o/r ", "git@github.com:o /r", "-oProxyCommand=x", "git@-host:o/r",
    "git@github.com:-o/r", "git@github.com:o/-r", "git@github.com:/o/r", "git@github.com:o/r/x", "ssh://git@github.com:0/o/r",
    "ssh://git@github.com:70000/o/r", "git@github.com:o/..", "git@github.com:o/.git", "ext::sh -c x", "git@github.com:o",
  ])("rejects %j", (url) => { expect(isValidRepository(url)).toBe(false); });

  it("normalises the identity for folder checks", () => {
    const identity = "ssh://git@github.com/o/r";
    for (const url of ["git@github.com:o/r.git", "git@GitHub.com:o/r", "ssh://git@github.com/o/r", "ssh://git@github.com:22/o/r.git/",
      "ssh://git@GITHUB.COM/o/r/"]) expect(repositoryIdentity(url)).toBe(identity);
    expect(repositoryIdentity("ssh://git@github.com:2222/o/r")).toBe("ssh://git@github.com:2222/o/r");
    expect(repositoryIdentity("git@github.com:o/other")).not.toBe(identity);
    expect(repositoryIdentity("/tmp/remote.git/")).toBe("/tmp/remote");
  });
});

describe("isValidBranch", () => {
  it.each(["main", "release/2026", "feature-x", "a.b", "user@x", "+plus"])("accepts %s", (branch) => {
    expect(isValidBranch(branch)).toBe(true);
  });
  it.each(["", "@", "HEAD", "a..b", "a b", "a~1", "a^", "a:b", "a?", "a*", "a[", "a\\b", "-x", "/x", "x/", "x.lock", "x.",
    "a@{1}", "a//b", ".hidden", "a/.b", "a/b.lock/c", "tab\tx", "del\u007f"])("rejects %j", (branch) => {
    expect(isValidBranch(branch)).toBe(false);
  });
});

describe("checkKey", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "densemble-git-key-")); });
  afterEach(() => {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  });

  it("accepts an owner-only regular file", async () => {
    const key = join(dir, "key");
    writeFileSync(key, "not read", { mode: 0o600 });
    expect(await checkKey(key)).toEqual({ ok: true });
    chmodSync(key, 0o400);
    expect(await checkKey(key)).toEqual({ ok: true });
  });

  it.each([0o640, 0o604, 0o644, 0o660])("refuses mode %o", async (mode) => {
    const key = join(dir, "key");
    writeFileSync(key, "");
    chmodSync(key, mode);
    expect(await checkKey(key)).toEqual({ ok: false, code: "GIT_SYNC_KEY_PERMISSIONS" });
  });

  it("refuses missing, symlinked, directory and unreadable keys", async () => {
    expect(await checkKey(join(dir, "missing"))).toEqual({ ok: false, code: "GIT_SYNC_KEY_MISSING" });
    const key = join(dir, "key");
    writeFileSync(key, "", { mode: 0o600 });
    symlinkSync(key, join(dir, "link"));
    expect(await checkKey(join(dir, "link"))).toEqual({ ok: false, code: "GIT_SYNC_KEY_PERMISSIONS" });
    mkdirSync(join(dir, "folder"), { mode: 0o700 });
    expect(await checkKey(join(dir, "folder"))).toEqual({ ok: false, code: "GIT_SYNC_KEY_UNREADABLE" });
    chmodSync(key, 0o000);
    // root can read anything; the check only matters for ordinary users.
    if (process.getuid?.() !== 0) expect(await checkKey(key)).toEqual({ ok: false, code: "GIT_SYNC_KEY_UNREADABLE" });
    chmodSync(dir, 0o000);
    if (process.getuid?.() !== 0) expect(await checkKey(key)).toEqual({ ok: false, code: "GIT_SYNC_KEY_UNREADABLE" });
  });
});
