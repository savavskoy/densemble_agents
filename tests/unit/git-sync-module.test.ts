import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWorkspaceGate, type RunActivity } from "../../src/application/workspace-gate.js";
import { ModuleError, type AbilityCall, type CoreOffer, type ModuleContext, type ModuleInstance } from "../../src/modules/contract.js";
import { gitSyncDoctor, module, REASONS, startGitSync, statusLine, type GitSyncSeam } from "../../src/modules/git-sync/index.js";
import { repositoryIdentity, type GitSyncConfig } from "../../src/modules/git-sync/settings.js";
import type { Timers } from "../../src/modules/git-sync/worker.js";
import { fakeCore } from "../fixtures/modules/index.js";

const humanEnv = {
  PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Person", GIT_AUTHOR_EMAIL: "person@example.invalid", GIT_COMMITTER_NAME: "Person", GIT_COMMITTER_EMAIL: "person@example.invalid",
};
const human = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "protocol.file.allow=always", ...args], { cwd, env: humanEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(10);
  }
}

/** Fake timers on the real clock: `fire` runs every pending timer whose delay is ≤ `ms`. */
function manualTimers() {
  let seq = 0;
  const pending = new Map<number, { ms: number; callback: () => void }>();
  const timers: Timers = {
    setTimeout: (callback, ms) => { seq += 1; pending.set(seq, { ms, callback }); return seq; },
    clearTimeout: (handle) => { pending.delete(handle as number); },
  };
  return {
    timers,
    fire(ms: number) {
      for (const [id, timer] of [...pending]) if (timer.ms <= ms) { pending.delete(id); timer.callback(); }
    },
  };
}

describe("git-sync module", () => {
  let dir: string;
  let remote: string;
  let person: string;
  let root: string;
  let key: string;
  let dataPath: string;
  let notices: string[];
  let protectedPaths: Parameters<CoreOffer["protectPaths"]>[0][];
  let core: CoreOffer;
  let controller: AbortController;
  let tasks: Promise<unknown>[];
  let instance: ModuleInstance | undefined;
  let clock: ReturnType<typeof manualTimers>;
  const gate = () => core.gate as ReturnType<typeof createWorkspaceGate>;
  const settings = (): GitSyncConfig => ({ workspaces: {
    tech: { repository: "git@github.com:o/r.git", keyPath: key },
    bad: { repository: "https://example.com/r.git", keyPath: join(dir, "other-key") },
  } });
  const seam = (): GitSyncSeam => ({
    mapWorkspace: (ws) => ({ ...ws, repository: remote, url: repositoryIdentity(remote) }),
    allowFileProtocol: true, timers: clock.timers,
  });
  const context = (): ModuleContext<GitSyncConfig> => ({
    settings: settings(), dataPath, diagnostics: { record: () => undefined }, core, signal: controller.signal,
    require: () => { throw new Error("none"); }, run: (task) => { tasks.push(task()); }, fail: () => undefined, recovered: () => undefined,
    chat: { send: () => false, sendFile: async () => false, wake: async () => false },
    agents: { converse: async () => ({ ok: false, code: "MODULE_CONVERSATION_UNAVAILABLE" }),
      models: async () => ({ ok: false, code: "MODULE_CONVERSATION_UNAVAILABLE" }),
      setModel: async () => ({ ok: false, code: "MODULE_CONVERSATION_UNAVAILABLE" }) },
    optional: () => undefined,
    schedule: { at: () => undefined, cancel: () => false, list: () => [], onDue: () => undefined, onMissed: () => undefined },
  });
  const call = (owner = true): AbilityCall => ({ scope: { ownerId: 1, botId: "barry", chatId: 1, topicId: null }, agentId: "barry", userId: 1,
    owner, workspace: root, signal: new AbortController().signal });
  const state = () => JSON.parse(readFileSync(join(dataPath, "state.json"), "utf8")) as { workspaces: Record<string, { state: string; code: string }> };
  const run = (runId: string): RunActivity => ({ runId, scope: { ownerId: 1, botId: "barry", chatId: 7, topicId: null }, agentId: "barry",
    agentName: "Barry", requester: "Oleh", proactive: false, roots: [root], startedAt: Date.now() });
  async function agentRun(runId: string, edit: () => void): Promise<void> {
    await gate().enterRun(run(runId), new AbortController().signal);
    edit();
    gate().exitRun(runId);
    await sleep(20);
    clock.fire(10_000);
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "densemble-git-module-"));
    remote = join(dir, "remote.git");
    human(dir, "init", "-q", "--bare", "-b", "main", remote);
    person = join(dir, "person");
    human(dir, "clone", "-q", remote, person);
    human(person, "symbolic-ref", "HEAD", "refs/heads/main");
    writeFileSync(join(person, "decisions.md"), "one\n");
    human(person, "add", "-A");
    human(person, "commit", "-q", "-m", "init");
    human(person, "push", "-q", "origin", "main");
    root = join(dir, "tech");
    mkdirSync(root);
    mkdirSync(join(dir, "bad"));
    key = join(dir, "key");
    writeFileSync(key, "not a real key\n", { mode: 0o600 });
    dataPath = join(dir, "data");
    mkdirSync(dataPath, { mode: 0o700 });
    notices = [];
    protectedPaths = [];
    controller = new AbortController();
    tasks = [];
    instance = undefined;
    clock = manualTimers();
    core = fakeCore({
      workspaces: [{ id: "tech", name: "Technical base", path: root, ownerUserId: 1 }, { id: "bad", name: "Bad", path: join(dir, "bad"), ownerUserId: 1 }],
      gate: createWorkspaceGate({ record: () => undefined }),
      notifyOwner: (text) => { notices.push(text); return true; },
      protectPaths: (paths) => { protectedPaths.push(paths); },
      quietHours: { start: "00:00", end: "00:00", timezone: "UTC" },
    });
  });
  afterEach(async () => {
    controller.abort();
    await instance?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it("defines the module: abilities, reasons for every code the module uses", () => {
    expect(module).toMatchObject({ id: "git-sync", version: "1.0.0" });
    expect(module.abilities?.map((ability) => [ability.name, ability.readOnly ?? false])).toEqual([["git-sync_status", true], ["git-sync_resume", false]]);
    const folder = join(import.meta.dirname, "../../src/modules/git-sync");
    const codes = new Set(readdirSync(folder).filter((name) => name.endsWith(".ts"))
      .flatMap((name) => [...readFileSync(join(folder, name), "utf8").matchAll(/GIT_SYNC_[A-Z_]*[A-Z](?![A-Z_])/g)].map((match) => match[0])));
    codes.delete("GIT_SYNC_DEFAULTS");
    expect([...codes].filter((code) => !(code in REASONS))).toEqual([]);
    for (const reason of Object.values(REASONS)) expect(reason.cause && reason.fix).toBeTruthy();
    for (const code of ["GIT_SYNC_HISTORY_REWRITTEN", "GIT_SYNC_CONFIG_MISMATCH", "GIT_SYNC_GIT_MISSING"]) expect(REASONS[code]?.urgent).toBe(true);
    expect(module.prepare!(settings(), fakeCore())).toEqual({ ok: true, settings: settings() });
  });

  it("is unavailable without a usable git", async () => {
    const error = await startGitSync(context(), { checkGitVersion: async () => ({ ok: false, code: "GIT_SYNC_GIT_TOO_OLD" }) })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModuleError);
    expect(error).toMatchObject({ code: "GIT_SYNC_GIT_TOO_OLD", unavailable: true });
  });

  it("clones, syncs agent runs, fails only the bad workspace, answers abilities, resumes a rewrite", async () => {
    instance = await startGitSync(context(), seam());
    await Promise.all(tasks);
    await until(() => instance!.status!()?.startsWith("tech: синхронізовано") === true && state().workspaces.tech?.state === "in-step");
    expect(readFileSync(join(root, "decisions.md"), "utf8")).toBe("one\n");
    expect(instance.status!()).toMatch(/^tech: синхронізовано \d\d:\d\d · bad: збій \(GIT_SYNC_REPOSITORY_INVALID\)$/);
    expect(protectedPaths).toEqual([{ gitRoots: [root], secretFiles: [key, join(dir, "other-key")] }]);
    expect(state().workspaces.bad).toMatchObject({ state: "failing", code: "GIT_SYNC_REPOSITORY_INVALID" });
    expect(notices).toEqual([expect.stringContaining("Workspace «Bad» (bad): синхронізацію з репозиторієм порушено.")]);

    // An agent run's change is committed in its name and pushed.
    await agentRun("r1", () => writeFileSync(join(root, "decisions.md"), "two\n"));
    await until(() => human(remote, "log", "-1", "--format=%an|%s", "main") === "Barry|Barry: update from Telegram request");
    await until(() => instance!.status!()?.startsWith("tech: синхронізовано") === true && state().workspaces.tech?.state === "in-step");

    // Abilities.
    const status = await instance.invoke!("git-sync_status", { workspace: "tech" }, call());
    expect(status).toMatchObject({ ok: true, workspaces: [{ workspace: "tech", name: "Technical base", repository: remote, branch: "main",
      state: "in-step", code: "GIT_SYNC_IN_STEP", cause: REASONS.GIT_SYNC_IN_STEP!.cause }] });
    expect(await instance.invoke!("git-sync_status", { workspace: "nope" }, call())).toMatchObject({ ok: false, code: "GIT_SYNC_WORKSPACE_UNKNOWN" });
    expect(await instance.invoke!("git-sync_status", {}, call(false))).toMatchObject({ ok: false, code: "GIT_SYNC_OWNER_ONLY" });
    expect(await instance.invoke!("git-sync_resume", { workspace: "tech" }, call())).toMatchObject({ ok: false, code: "GIT_SYNC_NOT_PAUSED" });
    expect(await instance.invoke!("git-sync_resume", { workspace: "bad" }, call())).toMatchObject({ ok: false, code: "GIT_SYNC_NOT_PAUSED" });

    // Doctor reads state.json.
    const checks = await gitSyncDoctor(settings(), core, dataPath, { checkGitVersion: async () => ({ ok: true, version: "2.50.0" }) });
    expect(checks).toEqual(expect.arrayContaining([
      { component: "git-sync-git", ready: true, code: "GIT_SYNC_GIT_READY", detail: "2.50.0" },
      { component: "git-sync-key:tech", ready: true, code: "GIT_SYNC_KEY_READY" },
      { component: "git-sync:bad", ready: false, code: "GIT_SYNC_REPOSITORY_INVALID" },
    ]));
    // The doctor resolves the real (SSH) settings; state is fresh and in step.
    expect(checks.find((check) => check.component === "git-sync:tech")).toMatchObject({ ready: true, code: "GIT_SYNC_IN_STEP" });
    const stale = await gitSyncDoctor(settings(), core, dataPath, { now: () => Date.now() + 60 * 60_000 });
    expect(stale.find((check) => check.component === "git-sync:tech")).toMatchObject({ ready: false, code: "GIT_SYNC_SERVICE_NOT_RUNNING" });

    // Someone rewrites the repository history: paused, local work still committed.
    human(person, "pull", "-q", "--rebase");
    writeFileSync(join(person, "decisions.md"), "rewritten\n");
    human(person, "add", "-A");
    human(person, "commit", "-q", "--amend", "-m", "rewritten");
    human(person, "push", "-q", "--force", "origin", "HEAD:main");
    await agentRun("r2", () => writeFileSync(join(root, "local.md"), "mine\n"));
    await until(() => state().workspaces.tech?.code === "GIT_SYNC_HISTORY_REWRITTEN");
    expect(instance.status!()).toContain("tech: пауза (переписана історія)");
    await until(() => notices.some((text) => text.includes("віднови синхронізацію tech")));

    const resumed = await instance.invoke!("git-sync_resume", { workspace: "tech" }, call());
    expect(resumed).toMatchObject({ ok: true, state: "in-step", code: "GIT_SYNC_IN_STEP" });
    expect(human(remote, "show", "main:local.md")).toBe("mine");
    expect(human(remote, "show", "main:decisions.md")).toBe("rewritten");
    await until(() => notices.some((text) => text.includes("знову працює")));
    expect(existsSync(join(dataPath, "notices.json"))).toBe(true);
  }, 30_000);

  it("S7: refuses a knownHostsPath inside a workspace and protects one outside", async () => {
    const inside = join(root, "known_hosts");
    writeFileSync(inside, "github.com ssh-ed25519 AAAA\n");
    const error = await startGitSync({ ...context(), settings: { ...settings(), knownHostsPath: inside } }, seam()).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "GIT_SYNC_KNOWN_HOSTS_INSIDE_WORKSPACE", unavailable: true });
    const doctor = await gitSyncDoctor({ ...settings(), knownHostsPath: inside }, core, dataPath, { checkGitVersion: async () => ({ ok: true, version: "2.50.0" }) });
    expect(doctor).toContainEqual({ component: "git-sync-known-hosts", ready: false, code: "GIT_SYNC_KNOWN_HOSTS_INSIDE_WORKSPACE" });
    rmSync(inside);
    const outside = join(dir, "known_hosts");
    writeFileSync(outside, "github.com ssh-ed25519 AAAA\n");
    instance = await startGitSync({ ...context(), settings: { ...settings(), knownHostsPath: outside } }, seam());
    expect(protectedPaths.at(-1)!.secretFiles).toContain(outside);
  });

  it("formats status lines", () => {
    expect(statusLine("tech", { state: "in-step", code: "GIT_SYNC_IN_STEP", since: 0, lastSuccessAt: Date.parse("2026-11-10T12:05:00Z"),
      conflicts: [{ file: "a", copy: "b", since: 0, attempts: 0, state: "fallback" }] }, "UTC")).toBe("tech: синхронізовано 12:05, 1 копія конфлікту");
    expect(statusLine("ops", { state: "paused", code: "GIT_SYNC_HISTORY_REWRITTEN", since: 0 }, "UTC")).toBe("ops: пауза (переписана історія)");
    expect(statusLine("x", { state: "failing", code: "GIT_SYNC_KEY_MISSING", since: 0 }, "UTC")).toBe("x: збій (проблема з ключем)");
    expect(statusLine("x", undefined, "UTC")).toBe("x: запуск");
  });
});
