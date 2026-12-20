import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ControlledSessionOptions } from "../../src/agents/contracts.js";
import { createWorkspaceGate, type EndedRun } from "../../src/application/workspace-gate.js";
import type { Scope } from "../../src/domain.js";
import { SpeechGate } from "../../src/media/speech-gate.js";
import type { CoreOffer } from "../../src/modules/contract.js";
import { createModuleHost } from "../../src/modules/host.js";
import { createCoreOffer } from "../../src/modules/offer.js";
import { entry, fakeLoader, fakeModule } from "../fixtures/modules/index.js";
import { fixture, scope, until } from "./session-runtime-fixtures.js";

const userScope: Scope = { ownerId: 202, botId: "synthetic-bot", chatId: 202, topicId: null };
const caller = { id: "git-sync" };

function gated() {
  const gate = createWorkspaceGate({ record: () => undefined });
  const f = fixture({ gate });
  const order: string[] = [];
  const enter = gate.enterRun.bind(gate);
  gate.enterRun = async (activity, signal) => { order.push("enter"); await enter(activity, signal); order.push("entered"); };
  const open = f.runtime.open.bind(f.runtime);
  f.runtime.open = async (options: ControlledSessionOptions) => { order.push("open"); return open(options); };
  const ended: EndedRun[] = [];
  gate.onRunEnded((run) => { ended.push(run); });
  const sends = () => f.commands.filter((command) => command.kind === "send");
  return { f, gate, order, ended, sends, workspace: f.config.config.workspacePath };
}
/** A user (202) with a session in `team`, which links `shared`; `other` is unrelated. */
function withWorkspaces(f: ReturnType<typeof fixture>) {
  const [team, shared, other] = ["team", "shared", "other"].map((name) => join(f.root, name));
  for (const path of [team!, shared!, other!]) mkdirSync(path, { recursive: true });
  f.config.config.users = [{ telegramUserId: 202, displayName: "Ira", allowedBotIds: ["synthetic-bot"] }];
  f.config.config.bindings.push({ botId: "synthetic-bot", chatId: 202, topicId: null, kind: "private" });
  f.config.config.workspaces = [
    { id: "team", name: "Team", access: "shared", ownerUserId: 101, memberUserIds: [202], path: team!,
      agentIds: ["synthetic-agent"], linkedWorkspaceIds: ["shared"] },
    { id: "shared", name: "Shared", access: "private", ownerUserId: 101, path: shared!, agentIds: ["synthetic-agent"] },
    { id: "other", name: "Other", access: "private", ownerUserId: 101, path: other!, agentIds: ["synthetic-agent"] },
  ];
  return { team: team!, shared: shared!, other: other! };
}

describe("application and workspace gate (spec 008)", () => {
  it("enters right before open and exits once after the run completes", async () => {
    const { f, gate, order, ended, sends, workspace } = gated();
    try {
      await f.app.start(f.store.recover());
      await f.app.handle(f.message("Привіт"));
      await until(() => sends().length === 1);
      expect(order).toEqual(["enter", "entered", "open"]);
      expect(gate.activeRuns(workspace)).toBe(1);
      const send = sends()[0]!;
      if (send.kind !== "send") throw new Error("EXPECTED_SEND");
      f.emit({ ...send.identity, kind: "completed", text: "Готово." });
      await f.app.drain();
      expect(gate.activeRuns(workspace)).toBe(0);
      expect(ended).toHaveLength(1);
      expect(ended[0]).toMatchObject({ runId: send.identity.runId, scope, agentId: "synthetic-agent", agentName: "synthetic-agent",
        requester: "the service owner", proactive: false, roots: [workspace], startedAt: expect.any(Number) });
    } finally { await f.close(); }
  });

  it("exits after a failed run and after /stop", async () => {
    const { f, gate, ended, sends, workspace } = gated();
    try {
      await f.app.start(f.store.recover());
      await f.app.handle(f.message("Один"));
      await until(() => sends().length === 1);
      const first = sends()[0]!;
      if (first.kind !== "send") throw new Error("EXPECTED_SEND");
      f.emit({ ...first.identity, kind: "failed", code: "RUNTIME_FAILED" });
      await until(() => ended.length === 1);
      await f.app.drain();
      await f.app.handle(f.message("Два"));
      await until(() => sends().length === 2);
      expect(gate.activeRuns(workspace)).toBe(1);
      await f.app.handle(f.command("stop"));
      await f.app.drain();
      expect(ended).toHaveLength(2);
      expect(gate.activeRuns(workspace)).toBe(0);
    } finally { await f.close(); }
  });

  it("holds the run before open while an exclusive holds its root; /stop while waiting leaves no hold", async () => {
    const { f, gate, order, ended, sends, workspace } = gated();
    try {
      await f.app.start(f.store.recover());
      let release = await gate.exclusive(workspace, new AbortController().signal);
      await f.app.handle(f.message("Чекаю"));
      await until(() => order.includes("enter"));
      await new Promise((done) => setTimeout(done, 50));
      expect(order).toEqual(["enter"]);
      release();
      await until(() => sends().length === 1);
      expect(order).toEqual(["enter", "entered", "open"]);
      const send = sends()[0]!;
      if (send.kind !== "send") throw new Error("EXPECTED_SEND");
      f.emit({ ...send.identity, kind: "completed", text: "Готово." });
      await f.app.drain();

      release = await gate.exclusive(workspace, new AbortController().signal);
      await f.app.handle(f.message("Скасую"));
      await until(() => order.length === 4);
      await f.app.handle(f.command("stop"));
      await f.app.drain();
      release();
      await new Promise((done) => setTimeout(done, 20));
      expect(order).toHaveLength(4);
      expect(ended).toHaveLength(1);
      expect(gate.activeRuns(workspace)).toBe(0);
      (await gate.exclusive(workspace, new AbortController().signal))();
    } finally { await f.close(); }
  });

  it("holds linked roots and names a configured user as the requester", async () => {
    const { f, gate, ended, sends } = gated();
    try {
      const { team, shared } = withWorkspaces(f);
      await f.app.start(f.store.recover());
      await f.app.handle(f.message("Привіт", userScope));
      await until(() => sends().length === 1);
      expect(gate.activeRuns(shared)).toBe(1);
      const send = sends()[0]!;
      if (send.kind !== "send") throw new Error("EXPECTED_SEND");
      f.emit({ ...send.identity, kind: "completed", text: "Готово." });
      await f.app.drain();
      expect(ended[0]).toMatchObject({ scope: userScope, requester: "Ira", roots: [team, shared] });
    } finally { await f.close(); }
  });

  it("works unchanged without a gate", async () => {
    const f = fixture();
    try {
      await f.app.start(f.store.recover());
      await f.app.handle(f.message("Привіт"));
      await until(() => f.commands.some((command) => command.kind === "send"));
    } finally { await f.close(); }
  });
});

describe("wakeRunChat (spec 008, R8)", () => {
  it("wakes only a configured chat whose session works in the root or links it, once per key", async () => {
    const { f, sends } = gated();
    try {
      const { team, shared, other } = withWorkspaces(f);
      // Not started yet: refused.
      expect(await f.app.wakeRunChat(caller, userScope, team, "x", "k0")).toBe(false);
      await f.app.start(f.store.recover());
      // No session in that chat yet: refused.
      expect(await f.app.wakeRunChat(caller, userScope, team, "x", "k0")).toBe(false);
      await f.app.handle(f.message("Привіт", userScope));
      await until(() => sends().length === 1);
      const first = sends()[0]!;
      if (first.kind !== "send") throw new Error("EXPECTED_SEND");
      f.emit({ ...first.identity, kind: "completed", text: "Готово." });
      await f.app.drain();

      expect(await f.app.wakeRunChat(caller, userScope, other, "x", "k1")).toBe(false);
      expect(await f.app.wakeRunChat(caller, { ...userScope, chatId: 999 }, team, "x", "k2")).toBe(false);
      expect(await f.app.wakeRunChat(caller, { ...userScope, ownerId: 101 }, team, "x", "k3")).toBe(false);
      expect(await f.app.wakeRunChat(caller, scope, team, "x", "k4")).toBe(false);
      expect(await f.app.wakeRunChat(caller, userScope, team, "x", " ")).toBe(false);
      expect(f.diagnostics.record).toHaveBeenCalledWith("MODULE_CHAT_REFUSED", { module: "git-sync" });

      expect(await f.app.wakeRunChat(caller, userScope, team, "Злий конфлікт.", "merge-1")).toBe(true);
      await until(() => sends().length === 2);
      const woken = sends()[1]!;
      if (woken.kind !== "send") throw new Error("EXPECTED_SEND");
      expect(woken.input.text).toBe("[Densemble module git-sync] Злий конфлікт.");
      // A linked root is allowed too; while the chat is busy it waits for its own turn.
      expect(await f.app.wakeRunChat(caller, userScope, shared, "Ще один.", "merge-2")).toBe(true);
      expect(await f.app.wakeRunChat(caller, userScope, shared, "Ще один.", "merge-2")).toBe(true);
      f.emit({ ...woken.identity, kind: "completed", text: "Злито." });
      await until(() => sends().length === 3, 3_000);
      const third = sends()[2]!;
      if (third.kind !== "send") throw new Error("EXPECTED_SEND");
      f.emit({ ...third.identity, kind: "completed", text: "Злито." });
      await f.app.drain();
      await new Promise((done) => setTimeout(done, 600));
      expect(sends()).toHaveLength(3);
      await f.app.shutdown();
      expect(await f.app.wakeRunChat(caller, userScope, team, "x", "k5")).toBe(false);
    } finally { await f.close(); }
  });
});

describe("CoreOffer workspace seam (spec 008)", () => {
  it("lists workspaces, late-binds owner notices and wakes, binds the module id and exposes only the module side of the gate", async () => {
    const f = fixture();
    try {
      const { team } = withWorkspaces(f);
      const gate = createWorkspaceGate({ record: () => undefined });
      let notify: ((text: string, key: string) => boolean) | undefined;
      const notifyAgent = vi.fn(() => true);
      const wake = vi.fn(async () => true);
      const protect = vi.fn();
      const core = createCoreOffer(f.config, new SpeechGate(), { gate, notifyOwner: () => notify,
        notifyAgent: () => notifyAgent, wakeRunChat: () => wake, protectPaths: protect });
      expect(core.workspaces.map((workspace) => workspace.id)).toEqual(["team", "shared", "other"]);
      expect(core.workspaces[0]).toEqual({ id: "team", name: "Team", path: team, ownerUserId: 101 });
      expect(core.notifyOwner("x", "k")).toBe(false);
      notify = () => true;
      expect(core.notifyOwner("x", "k")).toBe(true);
      // The shared offer has no module identity.
      expect(await core.wakeRunChat(userScope, team, "x", "k")).toBe(false);
      expect(core.notifyOwnerAs("synthetic-agent", "x", "k")).toBe(false);
      core.protectPaths({ gitRoots: [team], secretFiles: [] });
      expect(protect).toHaveBeenCalledWith({ gitRoots: [team], secretFiles: [] });
      expect(Object.keys(core.gate).sort()).toEqual(["activeRuns", "exclusive", "onRunEnded"]);
      await gate.enterRun({ runId: "r1", scope, agentId: "a", agentName: "a", requester: "x", proactive: false, roots: [team], startedAt: 1 },
        new AbortController().signal);
      expect(core.gate.activeRuns(team)).toBe(1);

      let seen: CoreOffer | undefined;
      const runtime = join(f.root, "modules-runtime");
      const host = createModuleHost({ entries: [entry("git-sync", { agents: ["synthetic-agent"] })],
        loader: fakeLoader([fakeModule("git-sync", { start: async (ctx) => { seen = ctx.core; return { stop: async () => undefined }; } })]),
        core, runtimeDataPath: runtime, diagnostics: { record: () => undefined } });
      await host.start();
      // Only roots the module registered itself (S9).
      expect(await seen!.wakeRunChat(userScope, team, "note", "key")).toBe(false);
      expect(wake).not.toHaveBeenCalled();
      seen!.protectPaths({ gitRoots: [team], secretFiles: [] });
      expect(await seen!.wakeRunChat(userScope, team, "note", "key")).toBe(true);
      expect(wake).toHaveBeenCalledWith({ id: "git-sync" }, userScope, team, "note", "key");
      expect(await seen!.wakeRunChat(userScope, join(team, ".."), "note", "key2")).toBe(false);
      // Only the module's own agents (spec 014).
      expect(seen!.notifyOwnerAs("other-agent", "text", "key")).toBe(false);
      expect(notifyAgent).not.toHaveBeenCalled();
      expect(seen!.notifyOwnerAs("synthetic-agent", "text", "key")).toBe(true);
      expect(notifyAgent).toHaveBeenCalledWith("synthetic-agent", "text", "key");
      await host.stop();

      const defaults = createCoreOffer(f.config, new SpeechGate());
      expect(defaults.notifyOwner("x", "k")).toBe(false);
      expect(defaults.gate.activeRuns(team)).toBe(0);
      defaults.protectPaths({ gitRoots: [], secretFiles: [] });
    } finally { await f.close(); }
  });
});
