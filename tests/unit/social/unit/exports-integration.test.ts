import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Connector, HistoryEntry } from "../../../../src/modules/social/connectors/contract.js";
import { CLEANUP_PREFIX, SNAP_PREFIX } from "../../../../src/modules/social/core/service.js";
import { MemoryMediaStore } from "../../../../src/modules/social/media/memory.js";
import { SocialError } from "../../../../src/modules/social/model/reasons.js";
import { createHarness, FAKE_CAPS, T0 } from "../support/harness.js";

const active: ReturnType<typeof createHarness>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const h of active.splice(0)) {
    h.service.stop();
    rmSync(h.root, { recursive: true, force: true });
  }
});

function harness(overrides: Partial<Connector> = {}, options: Parameters<typeof createHarness>[0] = {}) {
  const history: HistoryEntry[] = [{ remoteId: "old", publishedAt: T0 - 1000, text: "Earlier post",
    url: "https://network.example/old", media: [{ kind: "video", durationSeconds: 30, bytes: 42 }] }];
  const readHistory = vi.fn(async () => history);
  const readStats = vi.fn(async () => [
    { remoteId: "old", takenAt: T0, metrics: { views: 10 } },
    { remoteId: "new", takenAt: T0, metrics: { views: 20 } },
  ]);
  const connector: Connector = {
    network: "fourth",
    capabilities: () => ({ ...FAKE_CAPS, network: "fourth", history: "network", stats: { source: "network", metrics: ["views"] } }),
    validate: () => [], render: (post) => ({ ...post, notes: [] }),
    publish: vi.fn<Connector["publish"]>(async () => ({ status: "published", remoteId: "new", url: "https://network.example/new" })),
    readHistory, readStats, readAccountStats: async () => ({ takenAt: T0, followers: 7 }), ...overrides,
  };
  const h = createHarness({ ...options,
    accounts: [{ id: "main", network: "fourth", displayName: "Main", permittedAgents: ["writer"] }],
    extraNetworks: (registry) => registry.register("fourth", () => connector),
  });
  active.push(h);
  return { h, history, connector, readHistory, readStats };
}

const range = { account: "main", from: new Date(T0 - 60_000).toISOString(), to: new Date(T0).toISOString() };

describe("history and statistics integration", () => {
  it("does not cache incomplete fallback history as full network coverage", async () => {
    let complete = false;
    const { h, history, readHistory } = harness({ historyIsComplete: () => complete });
    expect(await h.invoke("social_export_history", range)).toMatchObject({ ok: true, count: 1, notes: ["incomplete_history"] });
    complete = true;
    history.push({ remoteId: "recovered", text: "live", publishedAt: T0 - 500, media: [] });
    expect(await h.invoke("social_export_history", range)).toMatchObject({ ok: true, count: 2, fromArchive: false });
    expect(readHistory).toHaveBeenCalledTimes(2);
  });

  it("removes revoked imported history from cached exports, including empty ranges", async () => {
    const { h, history, connector } = harness({
      capabilities: () => ({ ...FAKE_CAPS, history: "export-file", stats: { source: "export-file", metrics: ["views"] } }),
    });
    expect(await h.invoke("social_export_history", range)).toMatchObject({ ok: true, count: 1 });
    history.splice(0);
    expect(await h.invoke("social_export_history", range)).toMatchObject({ ok: false, code: "SOCIAL_HISTORY_NO_DATA" });
    expect(h.service.store.archiveBetween("main", T0 - 60_000, T0)).toEqual([]);
    history.push({ remoteId: "new", publishedAt: T0 - 1000, text: "trusted", media: [] });
    expect(await h.invoke("social_export_history", range)).toMatchObject({ ok: true, count: 1 });
    connector.readHistory = async () => { throw new SocialError("LINKEDIN_EXPORT_NOT_IMPORTED"); };
    expect(await h.invoke("social_export_history", range)).toMatchObject({ ok: false, code: "LINKEDIN_EXPORT_NOT_IMPORTED" });
    expect(h.service.store.archiveBetween("main", 0, T0)).toEqual([]);
  });

  it.each(["one", "two", "three"])("isolates account %s failures from publishing, exports and health of both peers", async (broken) => {
    const ids = ["one", "two", "three"];
    const h = createHarness({
      accounts: ids.map((id) => ({ id, network: "fourth", displayName: id, permittedAgents: ["writer"] })),
      extraNetworks: (registry) => registry.register("fourth", ({ account }) => ({
        network: "fourth",
        capabilities: () => ({ ...FAKE_CAPS, history: "network", stats: { source: "network", metrics: ["views"] } }),
        validate: () => [], render: (post) => ({ ...post, notes: [] }),
        health: async () => ({ capabilities: account.id === broken
          ? { publishing: { state: "unavailable", code: "SOCIAL_CREDENTIALS_EXPIRED" } } : {} }),
        publish: async () => ({ status: "published", remoteId: account.id }),
        readHistory: async () => {
          if (account.id === broken) throw new SocialError("SOCIAL_CREDENTIALS_EXPIRED");
          return [{ remoteId: account.id, text: "post", publishedAt: T0 - 1000, media: [] }];
        },
        readStats: async () => {
          if (account.id === broken) throw new SocialError("SOCIAL_CREDENTIALS_EXPIRED");
          return [{ remoteId: account.id, takenAt: T0, metrics: { views: 1 } }];
        },
      })),
    });
    active.push(h);
    for (const id of ids) {
      const result = await h.invoke("social_schedule", { account: id, post: { text: id }, at: h.inMinutes(1) });
      expect(result.ok).toBe(id !== broken);
      for (const ability of ["social_export_history", "social_export_stats"]) {
        expect((await h.invoke(ability, { ...range, account: id })).ok).toBe(id !== broken);
      }
    }
    await h.schedule.advance(60_000);
    expect(h.service.list({ limit: 10 }).map((post) => post.state)).toEqual(["published", "published"]);
    const health = await h.invoke("social_health", {});
    for (const id of ids) {
      expect(health.accounts.find((account: { id: string }) => account.id === id).state).toBe(id === broken ? "unavailable" : "ready");
    }
  });

  it("exports metadata, caches covered history across restart and permits repeated exports in one millisecond", async () => {
    const { h, readHistory } = harness();
    const first = await h.invoke("social_export_history", range);
    expect(first).toMatchObject({ ok: true, count: 1, fromArchive: false });
    expect(JSON.parse(readFileSync(first.path, "utf8")).posts[0].media).toEqual([{ kind: "video", durationSeconds: 30, bytes: 42 }]);
    h.restart();
    const second = await h.invoke("social_export_history", range);
    expect(second).toMatchObject({ ok: true, count: 1, fromArchive: true });
    expect(first.path).not.toBe(second.path);
    expect(readHistory).toHaveBeenCalledTimes(1);
    expect(await h.invoke("social_export_history", { ...range, refresh: true })).toMatchObject({ ok: true, fromArchive: false });
    expect(readHistory).toHaveBeenCalledTimes(2);
  });

  it("persists three snapshot jobs, records on-time figures and labels missed snapshots without fabricating figures", async () => {
    const { h, readStats } = harness();
    const scheduled = await h.invoke("social_schedule", { account: "main", post: { text: "new" }, at: h.inMinutes(1) });
    await h.schedule.advance(60_000);
    const id = scheduled.post.id as string;
    expect(h.service.get(id)?.state).toBe("published");
    const keys = ["1h", "1d", "7d"].map((slot) => `${SNAP_PREFIX}${id}:${slot}`);
    expect(keys.every((key) => h.schedule.jobs.has(key))).toBe(true);
    h.restart();
    await h.schedule.advance(3_600_000);
    expect(h.service.store.snapshots(id)).toMatchObject([{ slot: "1h", metrics: { views: 20 } }]);
    h.clock.t = T0 + 2 * 86_400_000;
    h.restart();
    await h.schedule.startup();
    expect(h.service.store.snapshots(id)).toEqual(expect.arrayContaining([expect.objectContaining({ slot: "1d", metrics: null, code: "SOCIAL_MISSED" })]));
    expect(readStats).toHaveBeenCalledTimes(1);
    const report = await h.invoke("social_export_stats", { ...range, to: new Date(h.clock.t).toISOString() });
    expect(report).toMatchObject({ ok: true, followers: { count: 7 } });
    const data = JSON.parse(readFileSync(report.path, "utf8"));
    expect(data.posts.find((post: { remoteId: string }) => post.remoteId === "old").notes).toContain("earlier_snapshots_missing");
    expect(data.posts.find((post: { remoteId: string }) => post.remoteId === "new").notes).toContain("some_snapshots_missing");
  });

  it("refuses shared-workspace users before reading or importing, and preserves archive on invalid imports", async () => {
    const importer = vi.fn(async () => { throw new SocialError("SOCIAL_IMPORT_FAILED"); });
    const { h, readHistory } = harness({ importExport: importer });
    expect(await h.invoke("social_export_history", range, "writer", false)).toMatchObject({ ok: false, code: "SOCIAL_PERMISSION_DENIED" });
    expect(readHistory).not.toHaveBeenCalled();
    await h.invoke("social_export_history", range);
    const file = h.writeFile("export.json");
    writeFileSync(file, "{}");
    expect(await h.invoke("social_import_export", { account: "main", file })).toMatchObject({ ok: false, code: "SOCIAL_IMPORT_FAILED" });
    expect(await h.invoke("social_export_history", range)).toMatchObject({ ok: true, count: 1, fromArchive: true });
    expect(await h.invoke("social_import_export", { account: "main", file: "/etc/hosts" })).toMatchObject({ ok: false, code: "SOCIAL_IMPORT_PATH_DENIED" });
    expect(importer).toHaveBeenCalledTimes(1);
  });

  it("keeps unavailable figures explicit, never returning an empty report as zero statistics", async () => {
    const { h } = harness({ readStats: async () => [], readAccountStats: async () => ({ takenAt: T0 }) });
    expect(await h.invoke("social_export_stats", range)).toMatchObject({ ok: false, code: "SOCIAL_STATS_NO_DATA" });
  });
});

describe("tracked links and scheduling boundaries", () => {
  it("keeps tracked bare URLs publishable on networks without hidden hyperlink formatting", async () => {
    const { h } = harness({
      capabilities: () => ({ ...FAKE_CAPS, text: { ...FAKE_CAPS.text, links: false } }),
    }, { trackedLinks: () => ({ shorten: async () => "https://short.example/a" }) });
    const result = await h.invoke("social_schedule", { account: "main", post: { text: "Visit https://destination.example/" }, at: h.inMinutes(1) });
    expect(result.ok).toBe(true);
    const post = h.service.get(result.post.id)!.post;
    expect(post.text).toBe("Visit https://short.example/a");
    expect(post.links).toEqual([]);
    expect(post.trackedLinks).toEqual([{ url: "https://short.example/a", destination: "https://destination.example/" }]);
  });

  it("retries failed temporary media deletion through persisted jobs after restart", async () => {
    const h = createHarness({ mediaStore: { kind: "memory" }, behaviours: { main: { caps: {
      media: { ...FAKE_CAPS.media, needsPublicUrl: true },
    } } } });
    active.push(h);
    h.writeFile("pic.png");
    const remove = vi.spyOn(MemoryMediaStore.prototype, "remove").mockRejectedValueOnce(new Error("storage offline"));
    const scheduled = await h.invoke("social_schedule", { account: "main",
      post: { text: "media", media: [{ kind: "photo", path: "pic.png" }] }, at: h.inMinutes(1) });
    await h.schedule.advance(60_000);
    expect(h.service.get(scheduled.post.id)?.state).toBe("published");
    expect(h.diagnostics).toContain("SOCIAL_CLEANUP_FAILED");
    expect([...h.schedule.jobs.keys()].filter((key) => key.startsWith(CLEANUP_PREFIX))).toHaveLength(1);
    h.restart();
    await h.schedule.advance(15 * 60_000);
    expect(remove).toHaveBeenCalledTimes(2);
    expect([...h.schedule.jobs.keys()].filter((key) => key.startsWith(CLEANUP_PREFIX))).toHaveLength(0);
  });

  it("retains destinations in exports and deduplicates rescheduled original content across restart", async () => {
    const { h, history } = harness({}, { trackedLinks: () => ({ shorten: async () => "https://short.example/a" }) });
    const post = { text: "Visit https://destination.example/page" };
    const first = await h.invoke("social_schedule", { account: "main", post, at: h.inMinutes(1) });
    expect(first.ok).toBe(true);
    const next = h.inMinutes(2);
    await h.invoke("social_reschedule", { id: first.post.id, at: next });
    h.restart();
    expect(await h.invoke("social_schedule", { account: "main", post, at: next })).toMatchObject({ ok: true, duplicate: true, post: { id: first.post.id } });
    await h.schedule.advance(120_000);
    history.push({ remoteId: "new", publishedAt: h.clock.t, text: "Visit https://short.example/a", media: [] });
    for (const ability of ["social_export_history", "social_export_stats"]) {
      const report = await h.invoke(ability, { ...range, to: new Date(h.clock.t).toISOString() });
      expect(report.ok).toBe(true);
      const data = JSON.parse(readFileSync(report.path, "utf8"));
      expect(data.posts.find((entry: { remoteId: string }) => entry.remoteId === "new").trackedLinks)
        .toEqual([{ url: "https://short.example/a", destination: "https://destination.example/page" }]);
    }
  });

  it("rejects known broken publishing at scheduling but lets degraded history coexist with publishing", async () => {
    const { h, connector } = harness({ health: async () => ({ capabilities: {
      publishing: { state: "unavailable", code: "SOCIAL_CREDENTIALS_EXPIRED" },
    } }) });
    const request = { account: "main", post: { text: "test" }, at: h.inMinutes(1) };
    expect(await h.invoke("social_schedule", request)).toMatchObject({ ok: false, code: "SOCIAL_CREDENTIALS_EXPIRED" });
    expect(h.service.list({ limit: 10 })).toEqual([]);
    connector.health = async () => ({ capabilities: { history: { state: "unavailable", code: "SOCIAL_HISTORY_NO_DATA" } } });
    expect(await h.invoke("social_schedule", request)).toMatchObject({ ok: true });
  });
});
