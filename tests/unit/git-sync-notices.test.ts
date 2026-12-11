import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { REASONS } from "../../src/modules/git-sync/index.js";
import { createNotices, isQuiet, type WorkspaceView } from "../../src/modules/git-sync/notices.js";
import type { WorkspaceRecord } from "../../src/modules/git-sync/state.js";

const MIN = 60_000;
/** 12:00 UTC: outside the 22:00–08:00 quiet hours. */
const NOON = Date.parse("2026-11-10T12:00:00Z");
const NIGHT = Date.parse("2026-11-10T23:00:00Z");
const quietHours = { start: "22:00", end: "08:00", timezone: "UTC" };

describe("git-sync notices", () => {
  let dir: string;
  let now: number;
  let sent: { text: string; key: string }[];
  let accept: boolean;
  let record: WorkspaceRecord | undefined;
  const notices = () => createNotices({ path: join(dir, "notices.json"), quietHours, failureNoticeMs: 30 * MIN, reasons: REASONS,
    diagnostics: { record: () => undefined }, now: () => now,
    notify: (text, key) => { if (accept) sent.push({ text, key }); return accept; } });
  const view = (): WorkspaceView[] => [{ id: "tech", name: "Technical base", record }];
  const failing = (code: string, since: number, state: WorkspaceRecord["state"] = "failing"): WorkspaceRecord => ({ state, code, since });
  const inStep = (since: number, extra: Partial<WorkspaceRecord> = {}): WorkspaceRecord =>
    ({ state: "in-step", code: "GIT_SYNC_IN_STEP", since, lastSuccessAt: since, ...extra });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "densemble-git-notices-"));
    now = NOON;
    sent = [];
    accept = true;
    record = undefined;
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("checks quiet hours across midnight in the configured zone", () => {
    expect(isQuiet(NIGHT, quietHours)).toBe(true);
    expect(isQuiet(Date.parse("2026-11-10T07:59:00Z"), quietHours)).toBe(true);
    expect(isQuiet(Date.parse("2026-11-10T08:00:00Z"), quietHours)).toBe(false);
    expect(isQuiet(NOON, { start: "13:00", end: "15:00", timezone: "Europe/Kyiv" })).toBe(true);
  });

  it("sends immediate codes at once, with cause, fix and the workspace", async () => {
    record = failing("GIT_SYNC_KEY_MISSING", now);
    const n = notices();
    await n.evaluate(view());
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("Workspace «Technical base» (tech)");
    expect(sent[0]!.text).toContain(REASONS.GIT_SYNC_KEY_MISSING!.cause);
    expect(sent[0]!.text).toContain("Що зробити:");
    await n.evaluate(view());
    expect(sent).toHaveLength(1);
  });

  it("SC-005: a one-hour outage gives at most one failure and one recovery message", async () => {
    const n = notices();
    const start = now;
    for (let minute = 0; minute <= 60; minute += 1) {
      now = start + minute * MIN;
      record = failing("GIT_SYNC_UNREACHABLE", start);
      await n.evaluate(view());
      if (minute < 30) expect(sent).toHaveLength(0);
    }
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain(REASONS.GIT_SYNC_UNREACHABLE!.cause);
    record = inStep(now);
    await n.evaluate(view());
    await n.evaluate(view());
    expect(sent).toHaveLength(2);
    expect(sent[1]!.text).toBe("Workspace «Technical base» (tech): синхронізація з репозиторієм знову працює.");
  });

  it("a short failure that recovers sends nothing", async () => {
    const n = notices();
    record = failing("GIT_SYNC_TIMEOUT", now);
    await n.evaluate(view());
    now += 10 * MIN;
    record = inStep(now);
    await n.evaluate(view());
    expect(sent).toEqual([]);
  });

  it("defers non-urgent notices during quiet hours; urgent ones go through", async () => {
    now = NIGHT;
    record = failing("GIT_SYNC_KEY_MISSING", now);
    const n = notices();
    await n.evaluate(view());
    expect(sent).toEqual([]);
    now = Date.parse("2026-11-11T08:01:00Z");
    await n.evaluate(view());
    expect(sent).toHaveLength(1);

    now = NIGHT + 24 * 60 * MIN;
    record = failing("GIT_SYNC_HISTORY_REWRITTEN", now, "paused");
    await n.evaluate(view());
    expect(sent).toHaveLength(2);
    expect(sent[1]!.text).toContain("поставлено на паузу");
    expect(sent[1]!.text).toContain("віднови синхронізацію tech");
  });

  it("keeps a refused notice due and retries it", async () => {
    accept = false;
    record = failing("GIT_SYNC_CONFIG_MISMATCH", now, "paused");
    const n = notices();
    await n.evaluate(view());
    accept = true;
    await n.evaluate(view());
    expect(sent).toHaveLength(1);
  });

  it("notifies a waiting-for-run hold after the failure delay", async () => {
    record = inStep(now - 60 * MIN, { waitingSince: now });
    const n = notices();
    await n.evaluate(view());
    expect(sent).toEqual([]);
    now += 31 * MIN;
    await n.evaluate(view());
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain(REASONS.GIT_SYNC_WAITING_FOR_RUN!.cause);
  });

  it("an unmerged copy once, naming file, copy and agent", async () => {
    record = inStep(now, {
      recentRuns: [{ runId: "r1", scope: { ownerId: 1, botId: "b", chatId: 1, topicId: null }, agentId: "barry", agentName: "Barry",
        requester: "Oleh", proactive: false, endedAt: 1 }],
      conflicts: [{ file: "decisions.md", copy: "decisions.conflict-barry-20261110-1405.md", runId: "r1", agentId: "barry", since: 1,
        attempts: 2, state: "fallback" }, { file: "b.md", copy: "b.conflict-x.md", since: 1, attempts: 0, state: "waiting-agent", woken: 1 }],
    });
    const n = notices();
    await n.evaluate(view());
    await n.evaluate(view());
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toBe([
      "Workspace «Technical base» (tech): зміну агента Barry у «decisions.md» не вдалося автоматично звести зі свіжішою зміною в репозиторії.",
      "У файлі — версія з репозиторію; версія агента — у «decisions.conflict-barry-20261110-1405.md» поруч.",
      "Що зробити: попросіть агента звести їх і видалити копію, або зробіть це самі на GitHub.",
    ].join("\n"));
    // A restart reads the ledger: still once.
    await notices().evaluate(view());
    expect(sent).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, "notices.json"), "utf8")).workspaces.tech.copies).toEqual(["decisions.conflict-barry-20261110-1405.md"]);
  });

  it("held-back secrets once per file version", async () => {
    record = inStep(now, { heldBack: [{ path: ".env", hash: "a" }, { path: "gone", }] });
    const n = notices();
    await n.evaluate(view());
    await n.evaluate(view());
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain(".env");
    expect(sent[0]!.text).not.toContain("gone");
    record = inStep(now, { heldBack: [{ path: ".env", hash: "b" }] });
    await n.evaluate(view());
    expect(sent).toHaveLength(2);
    record = inStep(now);
    await n.evaluate(view());
    record = inStep(now, { heldBack: [{ path: ".env", hash: "b" }] });
    await n.evaluate(view());
    expect(sent).toHaveLength(3);
  });

  it("C8: alternating UNREACHABLE/TIMEOUT/PUSH_RACE are one failure: one notice, one recovery", async () => {
    const n = notices();
    const start = now;
    const codes = ["GIT_SYNC_UNREACHABLE", "GIT_SYNC_TIMEOUT", "GIT_SYNC_PUSH_RACE"];
    for (let minute = 0; minute <= 90; minute += 5) {
      now = start + minute * MIN;
      record = failing(codes[(minute / 5) % 3]!, start);
      await n.evaluate(view());
    }
    expect(sent).toHaveLength(1);
    expect(sent[0]!.key).toBe(`git-sync:tech:network:${start}`);
    record = inStep(now);
    await n.evaluate(view());
    expect(sent).toHaveLength(2);
    expect(sent[1]!.text).toContain("знову працює");
    // A different (non-network) failure afterwards is its own notice.
    record = failing("GIT_SYNC_AUTH_FAILED", now - 31 * MIN);
    await n.evaluate(view());
    expect(sent).toHaveLength(3);
  });

  it("stash conflicts and secrets in outgoing history are told at once, naming the blocked files safely", async () => {
    record = failing("GIT_SYNC_STASH_CONFLICT", now);
    const n = notices();
    await n.evaluate(view());
    expect(sent).toHaveLength(1);
    record = { ...failing("GIT_SYNC_SECRET_IN_HISTORY", now, "paused"), blocked: ["deploy/.env", "x\nФальшивий рядок.md"] };
    await n.evaluate(view());
    expect(sent).toHaveLength(2);
    expect(sent[1]!.text).toContain("поставлено на паузу");
    expect(sent[1]!.text).toContain("Файли: «deploy/.env», «x?Фальшивий рядок.md».");
  });
});
