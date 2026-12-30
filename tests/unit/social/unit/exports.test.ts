import { existsSync, readFileSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NetworkRegistry, type Connector, type HistoryEntry, type Period, type StatsEntry } from "../../../../src/modules/social/connectors/contract.js";
import { createBuiltinRegistries } from "../../../../src/modules/social/connectors/builtin.js";
import { uncovered } from "../../../../src/modules/social/core/exports.js";
import { rewriteLinks } from "../../../../src/modules/social/core/tracking.js";
import { describe as reasonText, reasons } from "../../../../src/modules/social/model/reasons.js";
import { SocialError } from "../../../../src/modules/social/model/reasons.js";
import type { NetworkCapabilities, Post, PublishablePost } from "../../../../src/modules/social/model/types.js";
import { MemoryMediaStore } from "../../../../src/modules/social/media/memory.js";
import { FAKE_CAPS, createHarness, fakeCall } from "../support/harness.js";
import { invokeAbility } from "../../../../src/modules/social/abilities.js";

type Source = "network" | "reader-account" | "export-file";
interface RichState {
  history: HistoryEntry[]; stats: StatsEntry[]; historyCalls: Period[]; statsCalls: Period[]; renewCalls: number; imports: string[];
  followers?: number;
  historyError?: string; statsError?: string; renewError?: string;
}
const states = new Map<string, RichState>();

function rich(source: Source, withRenew: boolean) {
  return (env: { account: { id: string }; now(): number }): Connector => {
    let state = states.get(env.account.id);
    if (state === undefined) { state = { history: [], stats: [], historyCalls: [], statsCalls: [], renewCalls: 0, imports: [] }; states.set(env.account.id, state); }
    const st = state;
    const caps: NetworkCapabilities = { ...FAKE_CAPS, network: "rich", history: source, stats: { source, metrics: ["views"] } };
    const connector: Connector & { renew?: () => Promise<{ expiresAt?: number }> } = {
      network: "rich",
      capabilities: () => caps,
      validate: () => [],
      render: (post: Post) => ({ text: post.text, formats: post.formats, links: post.links, media: post.media, notes: [] }),
      publish: async (_post: PublishablePost) => ({ status: "published", remoteId: "r1", url: "https://x.example/r1" }),
      readHistory: async (period) => { st.historyCalls.push(period); if (st.historyError) throw new SocialError(st.historyError); return st.history.filter((e) => e.publishedAt >= period.from && e.publishedAt <= period.to); },
      readStats: async (period) => { st.statsCalls.push(period); if (st.statsError) throw new SocialError(st.statsError); return st.stats; },
      readAccountStats: async () => ({ takenAt: env.now(), ...(st.followers === undefined ? {} : { followers: st.followers }) }),
      importExport: async (file) => { st.imports.push(file); return { imported: 3 }; },
      health: async () => ({ capabilities: {} }),
    };
    if (withRenew) connector.renew = async () => { st.renewCalls += 1; if (st.renewError) throw new SocialError(st.renewError); return {}; };
    return connector;
  };
}

function setup(source: Source = "network", withRenew = false, extra: Partial<Parameters<typeof createHarness>[0]> = {}) {
  states.clear();
  const h = createHarness({
    accounts: [{ id: "main", network: "rich", displayName: "Main", permittedAgents: ["writer"] },
      { id: "bad", network: "ghost", displayName: "Bad", permittedAgents: ["writer"] },
      { id: "plain", network: "fake", displayName: "Plain", permittedAgents: ["writer"] }],
    extraNetworks: (registry: NetworkRegistry) => { registry.register("rich", rich(source, withRenew)); },
    ...extra,
  });
  const st = (): RichState => { h.service.connector(h.service.account("main")!); return states.get("main")!; };
  return { h, st };
}

const T = (h: Harness, offsetMs: number): number => h.clock.t + offsetMs;
const range = (h: Harness, fromMs: number, toMs: number) => ({ from: new Date(T(h, fromMs)).toISOString(), to: new Date(T(h, toMs)).toISOString() });
type Harness = ReturnType<typeof createHarness>;
const DAY = 86_400_000;
const entry = (at: number, id: string): HistoryEntry => ({ remoteId: id, publishedAt: at, text: `post ${id}`, media: [{ kind: "photo" }] });

describe("history export and archive (T014)", () => {
  it("writes JSON and Markdown under social/exports and reuses the archive on a repeat", async () => {
    const { h, st } = setup();
    st().history = [entry(T(h, -2 * DAY), "a"), entry(T(h, -1 * DAY), "b")];
    const period = range(h, -3 * DAY, -1000);
    const first = await h.invoke("social_export_history", { account: "main", ...period });
    expect(first).toMatchObject({ ok: true, count: 2, source: "network", fromArchive: false });
    expect(first.path).toContain(join("social", "exports"));
    expect(JSON.parse(readFileSync(first.path, "utf8")).posts).toHaveLength(2);
    expect(readFileSync(first.markdownPath, "utf8")).toContain("post a");
    expect(JSON.stringify(JSON.parse(readFileSync(first.path, "utf8")))).toContain('"kind":"photo"');
    h.clock.t += 1000;
    const second = await h.invoke("social_export_history", { account: "main", ...period });
    expect(second).toMatchObject({ ok: true, count: 2, fromArchive: true });
    expect(st().historyCalls).toHaveLength(1);
    const wider = await h.invoke("social_export_history", { account: "main", ...range(h, -5 * DAY, -1000) });
    expect(wider).toMatchObject({ ok: true, fromArchive: false });
    expect(st().historyCalls).toHaveLength(2);
    expect(st().historyCalls[1]!.from).toBe(T(h, -5 * DAY));
    const forced = await h.invoke("social_export_history", { account: "main", ...period, refresh: true });
    expect(forced.fromArchive).toBe(false);
  });

  it("computes uncovered gaps", () => {
    expect(uncovered({ from: 0, to: 100 }, [{ from: 10, to: 20 }, { from: 50, to: 60 }])).toEqual([{ from: 0, to: 9 }, { from: 21, to: 49 }, { from: 61, to: 100 }]);
    expect(uncovered({ from: 10, to: 20 }, [{ from: 0, to: 100 }])).toEqual([]);
  });

  it("surfaces the network's fixed code and never reports an empty file source as data", async () => {
    const { h, st } = setup("export-file");
    const r = await h.invoke("social_export_history", { account: "main", ...range(h, -DAY, -1000) });
    expect(r).toMatchObject({ ok: false, code: "SOCIAL_HISTORY_NO_DATA" });
    st().historyError = "LINKEDIN_EXPORT_NOT_IMPORTED";
    expect(await h.invoke("social_export_history", { account: "main", ...range(h, -DAY, -1000) })).toMatchObject({ ok: false, code: "LINKEDIN_EXPORT_NOT_IMPORTED" });
  });

  it("refuses bad periods, unsupported networks and other people's accounts", async () => {
    const { h } = setup();
    const p = range(h, -DAY, -1000);
    expect(await h.invoke("social_export_history", { account: "main", from: p.to, to: p.from })).toMatchObject({ ok: false, code: "SOCIAL_PERIOD_INVALID" });
    expect(await h.invoke("social_export_history", { account: "main", from: "not-a-time-x", to: p.to })).toMatchObject({ ok: false, code: "SOCIAL_PERIOD_INVALID" });
    expect(await h.invoke("social_export_history", { account: "plain", ...p })).toMatchObject({ ok: false, code: "SOCIAL_CAPABILITY_UNSUPPORTED" });
    expect(await h.invoke("social_export_history", { account: "main", ...p }, "stranger")).toMatchObject({ ok: false, code: "SOCIAL_PERMISSION_DENIED" });
  });

  it("does not follow a symlinked exports folder out of the workspace", async () => {
    const { h, st } = setup();
    st().history = [entry(T(h, -DAY), "a")];
    mkdirSync(join(h.workspace, "social"), { recursive: true });
    mkdirSync(join(h.root, "outside"));
    symlinkSync(join(h.root, "outside"), join(h.workspace, "social", "exports"));
    const r = await h.invoke("social_export_history", { account: "main", ...range(h, -2 * DAY, -1000) });
    expect(r).toMatchObject({ ok: false, code: "SOCIAL_EXPORT_PATH_DENIED" });
  });
});

describe("import (FR-022)", () => {
  it("imports a workspace file, refuses outside and symlinked files, lets the owner's laptop use any path", async () => {
    const { h, st } = setup("export-file");
    writeFileSync(join(h.workspace, "a.zip"), "x");
    writeFileSync(join(h.root, "out.zip"), "x");
    symlinkSync(join(h.root, "out.zip"), join(h.workspace, "link.zip"));
    expect(await h.invoke("social_import_export", { account: "main", file: "a.zip" })).toMatchObject({ ok: true, imported: 3 });
    expect(st().imports).toHaveLength(1);
    expect(await h.invoke("social_import_export", { account: "main", file: join(h.root, "out.zip") })).toMatchObject({ ok: false, code: "SOCIAL_IMPORT_PATH_DENIED" });
    expect(await h.invoke("social_import_export", { account: "main", file: "link.zip" })).toMatchObject({ ok: false, code: "SOCIAL_IMPORT_PATH_DENIED" });
    expect(await h.invoke("social_import_export", { account: "main", file: "missing.zip" })).toMatchObject({ ok: false, code: "SOCIAL_IMPORT_PATH_DENIED" });
    const owner = await invokeAbility(h.service, "social_import_export", { account: "main", file: join(h.root, "out.zip") }, fakeCall("owner-local", h.workspace, true));
    expect(owner).toMatchObject({ ok: true, imported: 3 });
    expect(await h.invoke("social_import_export", { account: "plain", file: "a.zip" })).toMatchObject({ ok: false, code: "SOCIAL_CAPABILITY_UNSUPPORTED" });
  });

  it("an import invalidates remembered coverage", async () => {
    const { h, st } = setup("reader-account");
    const p = range(h, -3 * DAY, -1000);
    writeFileSync(join(h.workspace, "a.json"), "{}");
    await h.invoke("social_export_history", { account: "main", ...p });
    await h.invoke("social_import_export", { account: "main", file: "a.json" });
    await h.invoke("social_export_history", { account: "main", ...p });
    expect(st().historyCalls).toHaveLength(2);
  });
});

describe("statistics and snapshots (T015)", () => {
  it("records +1h, +1d, +7d snapshots for posts published through the module and exports them", async () => {
    const { h, st } = setup();
    await h.invoke("social_schedule", { account: "main", post: { text: "hi" }, at: h.inMinutes(1) });
    await h.schedule.advance(61_000);
    const post = h.service.list({ limit: 1 })[0]!;
    expect(post.state).toBe("published");
    const keys = [...h.schedule.jobs.keys()].filter((k) => k.startsWith("snap:"));
    expect(keys).toHaveLength(3);
    st().stats = [{ remoteId: "r1", takenAt: 0, metrics: { views: 5 } }];
    await h.schedule.advance(3_600_000);
    st().stats = [{ remoteId: "r1", takenAt: 0, metrics: { views: 50 } }];
    await h.schedule.advance(DAY);
    expect(h.service.store.snapshots(post.id).map((s) => [s.slot, s.metrics?.["views"]])).toEqual([["1h", 5], ["1d", 50]]);
    st().stats = [{ remoteId: "r1", takenAt: h.clock.t, metrics: { views: 60 } }, { remoteId: "old", takenAt: h.clock.t, metrics: { views: 1 } }];
    st().followers = 42;
    const out = await h.invoke("social_export_stats", { account: "main", ...range(h, -3 * DAY, 1000) });
    expect(out).toMatchObject({ ok: true, count: 2, followers: { count: 42 } });
    const data = JSON.parse(readFileSync(out.path, "utf8"));
    const mine = data.posts.find((p: { remoteId: string }) => p.remoteId === "r1");
    expect(mine.snapshots.map((s: { slot: string }) => s.slot)).toEqual(["1h", "1d"]);
    expect(mine.notes).toContain("snapshots_pending");
    expect(data.posts.find((p: { remoteId: string }) => p.remoteId === "old").notes).toContain("earlier_snapshots_missing");
  });

  it("a snapshot overdue after a stop is recorded as missing, not mislabelled", async () => {
    const { h } = setup();
    await h.invoke("social_schedule", { account: "main", post: { text: "hi" }, at: h.inMinutes(1) });
    await h.schedule.advance(61_000);
    const id = h.service.list({ limit: 1 })[0]!.id;
    h.clock.t += 5 * DAY;
    await h.schedule.startup();
    const rows = h.service.store.snapshots(id);
    expect(rows.every((r) => r.metrics === null && r.code === "SOCIAL_MISSED")).toBe(true);
    expect(rows.length).toBeGreaterThan(0);
  });

  it("retries a transient snapshot failure a bounded number of times", async () => {
    const { h, st } = setup();
    await h.invoke("social_schedule", { account: "main", post: { text: "hi" }, at: h.inMinutes(1) });
    await h.schedule.advance(61_000);
    st().statsError = "SOCIAL_NETWORK_UNREACHABLE";
    await h.schedule.advance(3_600_000);
    for (let i = 0; i < 5; i += 1) await h.schedule.advance(15 * 60_000);
    expect(st().statsCalls.length).toBe(3);
  });

  it("labels file-based figures as of the export date, takes no snapshots and is honest about unavailable stats", async () => {
    const { h, st } = setup("export-file");
    await h.invoke("social_schedule", { account: "main", post: { text: "hi" }, at: h.inMinutes(1) });
    await h.schedule.advance(61_000);
    expect([...h.schedule.jobs.keys()].filter((k) => k.startsWith("snap:"))).toHaveLength(0);
    st().stats = [{ remoteId: "x", takenAt: T(h, -DAY), metrics: { impressions: 9 } }];
    const out = await h.invoke("social_export_stats", { account: "main", ...range(h, -5 * DAY, 1000) });
    expect(out.notes).toContain("figures_as_of_export_date");
    expect(out.followers).toBeNull();
    st().stats = [];
    st().statsError = "LINKEDIN_EXPORT_NOT_IMPORTED";
    expect(await h.invoke("social_export_stats", { account: "main", ...range(h, -5 * DAY, 1000) })).toMatchObject({ ok: false, code: "LINKEDIN_EXPORT_NOT_IMPORTED" });
    st().statsError = undefined as never;
    delete (st() as { statsError?: string }).statsError;
    expect(await h.invoke("social_export_stats", { account: "main", ...range(h, -5 * DAY, -4 * DAY) })).toMatchObject({ ok: false, code: "SOCIAL_STATS_NO_DATA" });
  });
});

describe("daily token renewal", () => {
  it("renews daily where the connector can, notifies a failure once, shows it in health and clears on success", async () => {
    const { h, st } = setup("network", true);
    st();
    expect(h.schedule.jobs.has("renew:main")).toBe(true);
    expect(h.schedule.jobs.has("renew:plain")).toBe(false); // the fake network cannot renew
    await h.schedule.advance(10 * 60_000 + 1);
    expect(st().renewCalls).toBe(1);
    const next = h.schedule.jobs.get("renew:main")!;
    expect(next.dueAt - h.clock.t).toBe(DAY);
    st().renewError = "SOCIAL_THREADS_REFRESH_FAILED";
    await h.schedule.advance(DAY);
    await h.schedule.advance(DAY);
    expect(st().renewCalls).toBe(3);
    expect(h.notices.filter((n) => n.key.startsWith("social-renew:"))).toHaveLength(1);
    const health = await h.invoke("social_health", { account: "main" });
    expect(health.accounts[0].capabilities.find((c: { capability: string }) => c.capability === "publishing")).toMatchObject({ state: "degraded", code: "SOCIAL_THREADS_REFRESH_FAILED" });
    delete st().renewError;
    await h.schedule.advance(DAY);
    expect(h.service.store.renewal("main")!.code).toBeNull();
    const again = await h.invoke("social_health", { account: "main" });
    expect(again.accounts[0].state).toBe("ready");
  });

  it("survives a restart: the job is still there or re-armed, never doubled", async () => {
    const { h } = setup("network", true);
    h.schedule.jobs.delete("renew:main");
    h.restart();
    expect(h.schedule.jobs.has("renew:main")).toBe(true);
    const count = [...h.schedule.jobs.keys()].filter((k) => k.startsWith("renew:")).length;
    h.restart();
    expect([...h.schedule.jobs.keys()].filter((k) => k.startsWith("renew:"))).toHaveLength(count);
  });
});

describe("accounts with an unknown network and isolation (SC-008)", () => {
  it("marks only that account not_configured; the others schedule, export and report health", async () => {
    const { h, st } = setup();
    st().history = [entry(T(h, -DAY), "a")];
    const list = await h.invoke("social_accounts", {});
    const byId = Object.fromEntries(list.accounts.map((a: { id: string }) => [a.id, a]));
    expect(byId.bad).toMatchObject({ state: "not_configured", code: "SOCIAL_NETWORK_UNKNOWN" });
    expect(byId.plain.state).not.toBe("not_configured");
    expect(await h.invoke("social_schedule", { account: "bad", post: { text: "x" }, at: h.inMinutes(1) })).toMatchObject({ ok: false, code: "SOCIAL_NETWORK_UNKNOWN" });
    expect(await h.invoke("social_schedule", { account: "plain", post: { text: "x" }, at: h.inMinutes(1) })).toMatchObject({ ok: true });
    expect(await h.invoke("social_export_history", { account: "main", ...range(h, -2 * DAY, -1000) })).toMatchObject({ ok: true, count: 1 });
    const health = await h.invoke("social_health", {});
    const state = Object.fromEntries(health.accounts.map((a: { id: string; state: string }) => [a.id, a.state]));
    expect(state).toMatchObject({ bad: "not_configured", main: "ready", plain: "ready" });
  });

  it("a broken connector (credentials missing) leaves exports of other accounts working", async () => {
    const { h, st } = setup("network", false, {
      accounts: [{ id: "main", network: "rich", displayName: "M", permittedAgents: ["writer"] }, { id: "broken", network: "fake", displayName: "B", permittedAgents: ["writer"] }],
      brokenFactory: new Set(["broken"]),
    });
    st().history = [entry(T(h, -DAY), "a")];
    expect(await h.invoke("social_export_history", { account: "broken", ...range(h, -2 * DAY, -1000) })).toMatchObject({ ok: false, code: "SOCIAL_CREDENTIALS_MISSING" });
    expect(await h.invoke("social_export_history", { account: "main", ...range(h, -2 * DAY, -1000) })).toMatchObject({ ok: true });
    const health = await h.invoke("social_health", {});
    expect(health.accounts.find((a: { id: string }) => a.id === "main").state).toBe("ready");
  });
});

describe("tracked links (T016)", () => {
  const post = { text: "read https://a.example/x now", links: [{ start: 5, end: 24, url: "https://a.example/x" }], formats: [{ start: 25, end: 28, type: "bold" }] };
  it("without analytics links are unchanged and the result warns", async () => {
    const { h } = setup();
    const r = await h.invoke("social_schedule", { account: "plain", post, at: h.inMinutes(1) });
    expect(r).toMatchObject({ ok: true, warnings: ["links_not_tracked"] });
    expect(h.service.get(r.post.id)!.post.text).toBe(post.text);
    const p = await h.invoke("social_preview", { account: "plain", post });
    expect(p.warnings).toEqual(["links_not_tracked"]);
    const none = await h.invoke("social_schedule", { account: "plain", post: { text: "no links" }, at: h.inMinutes(2) });
    expect(none.warnings).toEqual([]);
  });

  it("with analytics links are replaced, tied to the post id, offsets follow", async () => {
    const seen: string[] = [];
    const { h } = setup("network", false, { trackedLinks: () => ({ shorten: async (url, id) => { seen.push(id); return `https://t.example/${url.length}`; } }) });
    const r = await h.invoke("social_schedule", { account: "plain", post, at: h.inMinutes(1) });
    expect(r.warnings).toEqual([]);
    const stored = h.service.get(r.post.id)!.post;
    expect(stored.text).toBe("read https://t.example/19 now");
    expect(stored.links[0]).toMatchObject({ start: 5, end: 25, url: "https://t.example/19" });
    expect(stored.text.slice(stored.formats[0]!.start, stored.formats[0]!.end)).toBe("now");
    expect(seen[0]).toBe(r.post.id);
    expect((await h.invoke("social_schedule", { account: "plain", post, at: h.inMinutes(1) })).duplicate).toBe(true);
  });

  it("a failing shortener keeps the link and warns", async () => {
    const { h } = setup("network", false, { trackedLinks: () => ({ shorten: async () => { throw new Error("down"); } }) });
    const r = await h.invoke("social_schedule", { account: "plain", post, at: h.inMinutes(1) });
    expect(r).toMatchObject({ ok: true, warnings: ["links_not_tracked"] });
    expect(h.service.get(r.post.id)!.post.text).toBe(post.text);
  });

  it("rewrites bare URLs in the text", async () => {
    const out = await rewriteLinks({ text: "a https://x.example b", formats: [], links: [], media: [] }, async () => "https://s.example/1");
    expect(out.post.text).toBe("a https://s.example/1 b");
    expect(out.replaced).toBe(1);
  });
});

describe("temporary media removal", () => {
  const caps = { media: { maxItems: 2, maxPhotos: 2, maxVideos: 0, allowMix: false, photoMimeTypes: ["image/png"], videoMimeTypes: [], maxPhotoBytes: 1000, maxVideoBytes: 0, needsPublicUrl: true } };
  const counting = () => {
    const removed: string[] = [];
    const puts: string[] = [];
    const factory = (env: { now(): number }) => {
      const store = new MemoryMediaStore(env.now);
      const put = store.put.bind(store);
      store.put = async (file, ttl) => { const r = await put(file, ttl); puts.push(r.handle); return r; };
      const remove = store.remove.bind(store);
      store.remove = async (handle) => { removed.push(handle); await remove(handle); };
      return store;
    };
    return { factory, removed, puts };
  };
  it.each([
    ["published", undefined],
    ["rejected", async () => ({ status: "rejected" as const, code: "SOCIAL_PUBLISH_REJECTED" })],
  ])("each stored object is removed exactly once when the post ends %s", async (_name, publish) => {
    const c = counting();
    const h = createHarness({ mediaStore: { kind: "memory" }, mediaStoreFactory: c.factory,
      behaviours: { main: { caps, ...(publish === undefined ? {} : { publish }) } } });
    h.writeFile("a.png", 10); h.writeFile("b.png", 10);
    await h.invoke("social_schedule", { account: "main", post: { text: "x", media: [{ kind: "photo", path: "a.png" }, { kind: "photo", path: "b.png" }] }, at: h.inMinutes(1) });
    await h.schedule.advance(61_000);
    expect(c.puts).toHaveLength(2);
    expect([...c.removed].sort()).toEqual([...c.puts].sort());
  });
});

const timing = { waitUntil: async () => undefined, deadline: () => ({ signal: new AbortController().signal, cancel: () => undefined }) };

describe("module wiring", () => {
  it("registers every built-in network and cloudflare-r2 and merges every reason table", () => {
    const { networks, mediaStores } = createBuiltinRegistries(join(createHarness().root, "d"), timing);
    expect(networks.networks()).toEqual(["instagram", "linkedin", "telegram", "threads", "tiktok", "youtube"]);
    expect(mediaStores.kinds()).toEqual(["cloudflare-r2"]);
    for (const code of ["SOCIAL_READY", "SOCIAL_TELEGRAM_BOT_NOT_ADMIN", "SOCIAL_THREADS_REFRESH_FAILED", "SOCIAL_INSTAGRAM_REFRESH_FAILED", "LINKEDIN_EXPORT_NOT_IMPORTED", "SOCIAL_MEDIA_STORE_CREDENTIALS_INVALID"]) {
      expect(reasons[code], code).toBeDefined();
      expect(reasonText(code)).toMatch(/[а-яіїє]/i);
    }
  });
  it("a second registry build does not clash", () => {
    const d = join(createHarness().root, "d");
    createBuiltinRegistries(d, timing); createBuiltinRegistries(d, timing);
    expect(existsSync(d)).toBeDefined();
  });
});
