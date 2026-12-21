import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Connector, ConnectorEnv } from "../../../../src/modules/social/connectors/contract.js";
import { NetworkRegistry } from "../../../../src/modules/social/connectors/contract.js";
import { FileTokenVault, MemoryTokenVault, THREADS_REASONS, createThreadsFactory, register, type ThreadsOptions } from "../../../../src/modules/social/connectors/threads/index.js";
import { MemoryMediaStore } from "../../../../src/modules/social/media/memory.js";
import type { PublishablePost } from "../../../../src/modules/social/model/types.js";
import { connectorContract } from "../support/connector-contract.js";
import { FakeThreads, json } from "./fake.js";
import { hashToken } from "../../../../src/modules/social/connectors/threads/vault.js";
import { ThreadsApi } from "../../../../src/modules/social/connectors/threads/api.js";
import { createBuiltinRegistries } from "../../../../src/modules/social/connectors/builtin.js";

const TOKEN = "SECRET-TOKEN-VALUE";
const APP = "SECRET-APP-VALUE";
const DAY = 86_400_000;
let clock = 1_800_000_000_000;
const scratch: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(scratch.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function scratchDir(): Promise<string> {
  const dir = join(import.meta.dirname, `.scratch-${randomUUID()}`);
  scratch.push(dir);
  await mkdir(dir, { mode: 0o700 });
  return dir;
}

function setup(extra: Partial<ThreadsOptions> = {}, secrets: Record<string, string | undefined> = {}, withStore = true) {
  const api = new FakeThreads();
  const store = new MemoryMediaStore(() => clock);
  const vault = new MemoryTokenVault();
  const values: Record<string, string | undefined> = { access_token: TOKEN, app_secret: APP, user_id: "u1",
    token_expires_at: String(clock + 50 * DAY), token_issued_at: String(clock - 10 * DAY), ...secrets };
  const env: ConnectorEnv = {
    account: { id: "th", network: "threads", displayName: "Th", permittedAgents: [] },
    secrets: { get: (name) => values[name] }, now: () => clock, ...(withStore ? { mediaStore: store } : {}),
  };
  const connector = createThreadsFactory({ fetch: api.fetch, sleep: async () => undefined, pollIntervalMs: 1000, vault, ...extra })(env);
  return { api, store, vault, connector, values };
}

const text = (t: string, media: PublishablePost["media"] = []): PublishablePost => ({ text: t, formats: [], links: [], media });
const photo = (n: number, url?: string) => ({ kind: "photo" as const, path: `/p${n}.jpg`, mimeType: "image/jpeg", bytes: 1, ...(url === undefined ? {} : { url }) });
const video = { kind: "video" as const, path: "/v.mp4", mimeType: "video/mp4", bytes: 1 };

connectorContract("threads", () => setup().connector, { secretValues: [TOKEN, APP], idempotentRepeat: true });

describe("threads publishing", () => {
  it("publishes text and reports the link", async () => {
    const { api, connector } = setup();
    expect(await connector.publish(text("hi"), "k")).toEqual({ status: "published", remoteId: "post1", url: "https://threads.example/post1" });
    expect(api.calls.find((c) => c.path === "/u1/threads")!.params.get("media_type")).toBe("TEXT");
  });

  it("publishes a photo through the media store and removes the object afterwards", async () => {
    const { api, store, connector } = setup();
    const outcome = await connector.publish(text("pic", [photo(1)]), "k");
    expect(outcome.status).toBe("published");
    const create = api.calls.find((c) => c.path === "/u1/threads")!;
    expect(create.params.get("media_type")).toBe("IMAGE");
    expect(create.params.get("image_url")).toMatch(/^memory:\/\/store\//);
    expect(store.size).toBe(0);
  });

  it("uses an already supplied temporary URL and leaves it to its owner", async () => {
    const { api, store, connector } = setup();
    await connector.publish(text("pic", [photo(1, "https://tmp.example/a")]), "k");
    expect(api.calls.find((c) => c.path === "/u1/threads")!.params.get("image_url")).toBe("https://tmp.example/a");
    expect(store.size).toBe(0);
  });

  it("waits for a video to finish processing before publishing", async () => {
    const { api, connector } = setup();
    api.statusSequence["c1"] = ["IN_PROGRESS", "IN_PROGRESS", "FINISHED"];
    expect((await connector.publish(text("v", [video]), "k")).status).toBe("published");
    const statuses = api.calls.filter((c) => c.path === "/c1").length;
    expect(statuses).toBe(3);
    const order = api.calls.map((c) => c.path);
    expect(order.lastIndexOf("/c1")).toBeLessThan(order.indexOf("/u1/threads_publish"));
  });

  it("builds a carousel from finished children and removes every temporary object", async () => {
    const { api, store, connector } = setup();
    const outcome = await connector.publish(text("album", [photo(1), photo(2), video]), "k");
    expect(outcome.status).toBe("published");
    const creates = api.calls.filter((c) => c.method === "POST" && c.path === "/u1/threads");
    expect(creates.map((c) => c.params.get("is_carousel_item"))).toEqual(["true", "true", "true", null]);
    expect(creates[3]!.params.get("media_type")).toBe("CAROUSEL");
    expect(creates[3]!.params.get("children")).toBe("c1,c2,c3");
    expect(store.size).toBe(0);
  });

  it("refuses media without a media store, with a fixed code and no network call", async () => {
    const { api, connector } = setup({}, {}, false);
    expect(await connector.publish(text("x", [photo(1)]), "k")).toEqual({ status: "rejected", code: "SOCIAL_MEDIA_STORE_MISSING" });
    expect(api.calls).toHaveLength(0);
  });

  it("rejects, never publishes, and cleans up when a container fails", async () => {
    const { api, store, connector } = setup();
    api.statusSequence["c2"] = ["ERROR"];
    const outcome = await connector.publish(text("x", [photo(1), photo(2)]), "k");
    expect(outcome).toEqual({ status: "rejected", code: "SOCIAL_THREADS_CONTAINER_FAILED" });
    expect(api.calls.some((c) => c.path.endsWith("/threads_publish"))).toBe(false);
    expect(store.size).toBe(0);
  });

  it("rejects when processing never finishes", async () => {
    const { api, store, connector } = setup();
    api.handlers.push((c) => c.path === "/c1" ? json({ status: "IN_PROGRESS" }) : undefined);
    expect(await connector.publish(text("v", [video]), "k")).toEqual({ status: "rejected", code: "SOCIAL_THREADS_PROCESSING_TIMEOUT" });
    expect(store.size).toBe(0);
  });

  it("a network failure before publishing is rejected, not unknown", async () => {
    const { api, connector } = setup();
    api.handlers.push((c) => { if (c.method === "POST") throw new Error("down"); return undefined; });
    expect(await connector.publish(text("x"), "k")).toEqual({ status: "rejected", code: "SOCIAL_NETWORK_UNREACHABLE" });
  });

  it("an unanswered publish call is unknown, cleaned up and never retried", async () => {
    const { api, store, connector } = setup();
    api.handlers.push((c) => { if (c.path.endsWith("/threads_publish")) throw new Error("timeout"); return undefined; });
    const first = await connector.publish(text("x", [photo(1)]), "k");
    expect(first).toEqual({ status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" });
    expect(await connector.publish(text("x", [photo(1)]), "k")).toEqual(first);
    expect(api.calls.filter((c) => c.path.endsWith("/threads_publish"))).toHaveLength(1);
    expect(store.size).toBe(0);
  });

  it("a server error on publish is unknown; a 4xx answer is rejected", async () => {
    const a = setup();
    a.api.handlers.push((c) => c.path.endsWith("/threads_publish") ? json({}, 503) : undefined);
    expect((await a.connector.publish(text("x"), "k")).status).toBe("unknown");
    const b = setup();
    b.api.handlers.push((c) => c.path.endsWith("/threads_publish") ? json({ error: { code: 100 } }, 400) : undefined);
    expect(await b.connector.publish(text("x"), "k")).toEqual({ status: "rejected", code: "SOCIAL_PUBLISH_REJECTED" });
  });

  it("maps token, permission and rate errors to fixed codes", async () => {
    for (const [status, body, code] of [[400, { error: { code: 190 } }, "SOCIAL_CREDENTIALS_EXPIRED"], [403, {}, "SOCIAL_THREADS_PERMISSION_MISSING"],
      [429, {}, "SOCIAL_THREADS_RATE_LIMITED"]] as const) {
      const { api, connector } = setup();
      api.handlers.push((c) => c.method === "POST" ? json(body, status) : undefined);
      expect(await connector.publish(text("x"), "k")).toEqual({ status: "rejected", code });
    }
  });

  it("does not publish with a known expired token", async () => {
    const { api, connector } = setup({}, { token_expires_at: String(clock - 1) });
    expect(await connector.publish(text("x"), "k")).toEqual({ status: "rejected", code: "SOCIAL_CREDENTIALS_EXPIRED" });
    expect(api.calls).toHaveLength(0);
  });

  it("a failed permalink lookup does not undo a successful publish", async () => {
    const { api, connector } = setup();
    api.handlers.push((c) => /^\/post\d+$/.test(c.path) ? json({}, 500) : undefined);
    expect(await connector.publish(text("x"), "k")).toEqual({ status: "published", remoteId: "post1" });
  });

  it("flags too many links and long emoji text; credentials never leak", async () => {
    const { connector } = setup();
    const many = Array.from({ length: 6 }, (_, i) => `https://a.example/${i}`).join(" ");
    expect(connector.validate({ text: many, formats: [], links: [], media: [] }).map((v) => v.code)).toContain("SOCIAL_THREADS_TOO_MANY_LINKS");
    expect(connector.validate({ text: "😀".repeat(200), formats: [], links: [], media: [] }).map((v) => v.code)).toContain("SOCIAL_TEXT_TOO_LONG");
    expect(Object.values(THREADS_REASONS).length).toBeGreaterThan(5);
  });

  it("coalesces concurrent publishes and never retries ambiguous HTTP 408 or malformed success", async () => {
    for (const response of [json({}, 408), json({}), json({ error: { code: 100 } })]) {
      const { api, connector } = setup();
      api.handlers.push((c) => c.path.endsWith("/threads_publish") ? response : undefined);
      const results = await Promise.all([connector.publish(text("x"), "same"), connector.publish(text("x"), "same")]);
      expect(results).toEqual([{ status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" }, { status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" }]);
      expect(await connector.publish(text("x"), "same")).toEqual(results[0]);
      expect(api.calls.filter((c) => c.path.endsWith("/threads_publish"))).toHaveLength(1);
    }
  });

  it("never republishes a container unexpectedly marked PUBLISHED", async () => {
    const { api, connector } = setup();
    api.statusSequence["c1"] = ["PUBLISHED"];
    expect(await connector.publish(text("x"), "k")).toEqual({ status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" });
    expect(await connector.publish(text("x"), "k")).toEqual({ status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" });
    expect(api.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("fails closed without a shared processing scheduler", async () => {
    const api = new FakeThreads();
    const connector = createThreadsFactory({ fetch: api.fetch })({
      account: { id: "th", network: "threads", displayName: "T", permittedAgents: [] },
      secrets: { get: (name) => ({ access_token: TOKEN, user_id: "u1" })[name as "access_token" | "user_id"] },
      now: () => clock,
    });
    api.statusSequence["c1"] = ["IN_PROGRESS"];
    expect(await connector.publish(text("v", [photo(1, "https://media.example/1")]), "k"))
      .toEqual({ status: "rejected", code: "SOCIAL_THREADS_SCHEDULER_MISSING" });
    expect(api.published).toBe(0);
  });

  it("uses the host scheduler and never publishes after a delayed wake exceeds its deadline", async () => {
    const original = clock;
    try {
      const waits: number[] = [];
      const { api, connector, store } = setup({ waitUntil: async (at) => { waits.push(at); clock += 700_000; } });
      api.statusSequence["c1"] = ["IN_PROGRESS", "FINISHED"];
      expect(await connector.publish(text("v", [video]), "k")).toEqual({ status: "rejected", code: "SOCIAL_THREADS_PROCESSING_TIMEOUT" });
      expect(waits).toHaveLength(1);
      expect(api.published).toBe(0);
      expect(store.size).toBe(0);
    } finally { clock = original; }
  });

  it("creates every carousel child before polling, preserves order and sends accessibility text", async () => {
    const { api, connector } = setup();
    const media = Array.from({ length: 20 }, (_, n) => ({ ...photo(n), alt: `Image ${n}` }));
    await connector.publish(text("album", media), "k");
    const firstStatus = api.calls.findIndex((c) => c.path === "/c1");
    expect(api.calls.slice(0, firstStatus).filter((c) => c.method === "POST")).toHaveLength(20);
    const creates = api.calls.filter((c) => c.method === "POST" && c.path === "/u1/threads");
    expect(creates[0]!.params.get("alt_text")).toBe("Image 0");
    expect(creates[20]!.params.get("children")).toBe(Array.from({ length: 20 }, (_, n) => `c${n + 1}`).join(","));
  });

  it("counts BMP and composed emoji bytes, and rejects invalid media before side effects", async () => {
    const { api, connector } = setup();
    expect(connector.validate(text("♥️".repeat(100))).map((v) => v.code)).toContain("SOCIAL_TEXT_TOO_LONG");
    expect(connector.validate(text("ї".repeat(500)))).toEqual([]);
    expect(await connector.publish(text("x", [{ ...photo(1), alt: "x".repeat(1001) }]), "k"))
      .toEqual({ status: "rejected", code: "SOCIAL_POST_INVALID" });
    expect(api.calls).toHaveLength(0);
  });

  it("counts scheme-less links and refuses hidden targets rather than losing approved links", () => {
    const { connector } = setup();
    expect(connector.validate(text(Array.from({ length: 6 }, (_, n) => `www.example${n}.com`).join(" ")))
      .map((item) => item.code)).toContain("SOCIAL_THREADS_TOO_MANY_LINKS");
    const post = { ...text("click"), links: [{ start: 0, end: 5, url: "https://example.com" }] };
    expect(connector.validate(post).map((item) => item.code)).toContain("SOCIAL_THREADS_LINK_NOT_VISIBLE");
  });
});

describe("threads history, statistics and health", () => {
  const period = { from: Date.parse("2026-11-01T00:00:00Z"), to: Date.parse("2026-11-30T23:59:59Z") };
  const listing = (c: { path: string }) => c.path === "/u1/threads" ? json({ data: [
    { id: "a", media_type: "IMAGE", text: "one", timestamp: "2026-11-10T10:00:00+0000", permalink: "https://t/a" },
    { id: "b", media_type: "CAROUSEL_ALBUM", text: "two", timestamp: "2026-11-11T10:00:00+0000", children: { data: [{ media_type: "IMAGE" }, { media_type: "VIDEO" }] } },
    { id: "old", media_type: "TEXT_POST", text: "old", timestamp: "2026-09-01T10:00:00+0000" },
    { id: "r", media_type: "REPOST_FACADE", timestamp: "2026-11-12T10:00:00+0000" },
  ] }) : undefined;

  it("maps posts of the period without downloading media", async () => {
    const { api, connector } = setup();
    api.handlers.push(listing);
    const history = await connector.readHistory!(period);
    expect(history.map((h) => h.remoteId)).toEqual(["a", "b"]);
    expect(history[0]).toMatchObject({ text: "one", url: "https://t/a", media: [{ kind: "photo" }] });
    expect(history[1]!.media).toEqual([{ kind: "photo" }, { kind: "video" }]);
  });

  it("keeps per-post insights separate from authenticated account follower statistics", async () => {
    const { api, connector } = setup();
    api.handlers.push(listing);
    const stats = await connector.readStats!(period);
    expect(stats.map((s) => s.remoteId)).toEqual(["a", "b"]);
    expect(stats[0]!.metrics).toMatchObject({ views: 1, likes: 2 });
    expect(api.calls.some((c) => c.path.endsWith("/threads_insights"))).toBe(false);
    expect(await connector.readAccountStats!()).toEqual({ takenAt: clock, followers: 42 });
    const accountRead = api.calls.find((c) => c.path.endsWith("/threads_insights"))!;
    expect(accountRead.path).toBe("/u1/threads_insights");
    expect(accountRead.params.get("metric")).toBe("followers_count");
    expect(accountRead.params.has("since")).toBe(false);
    expect(accountRead.params.has("until")).toBe(false);
    expect(api.calls.filter((c) => c.path === "/me")).toHaveLength(2);
  });

  it("falls back to single metrics when the full set is refused, and ignores a missing follower count", async () => {
    const { api, connector } = setup();
    api.handlers.push(listing, (c) => c.path.endsWith("/threads_insights") ? json({}, 400) : c.path.endsWith("/insights") && c.params.get("metric")!.includes(",") ? json({}, 400) : undefined);
    const stats = await connector.readStats!(period);
    expect(stats.map((s) => s.remoteId)).toEqual(["a", "b"]);
    expect(Object.keys(stats[0]!.metrics)).toHaveLength(6);
    expect(await connector.readAccountStats!()).toEqual({ takenAt: clock });
  });

  it("health reports expiry, permissions and per-capability problems", async () => {
    const { api, connector } = setup();
    api.handlers.push((c) => c.path.endsWith("/threads_insights") ? json({ error: { code: 10 } }, 403) : undefined);
    const report = await connector.health!() as Awaited<ReturnType<NonNullable<Connector["health"]>>> & { permissions: string[] };
    expect(report.expiresAt).toBe(clock + 50 * DAY);
    expect(report.permissions).toEqual(["threads_basic", "threads_content_publish"]);
    expect(report.capabilities.statistics).toEqual({ state: "unavailable", code: "SOCIAL_THREADS_PERMISSION_MISSING" });
    expect(JSON.stringify(report)).not.toContain(TOKEN);
  });

  it("rejects account mismatches across publish/history/stats/health without creating media", async () => {
    const { api, connector } = setup();
    api.handlers.push((c) => c.path === "/me" ? json({ id: "someone-else" }) : undefined);
    expect(await connector.publish(text("x"), "k")).toEqual({ status: "rejected", code: "SOCIAL_THREADS_ACCOUNT_MISMATCH" });
    await expect(connector.readHistory!(period)).rejects.toMatchObject({ code: "SOCIAL_THREADS_ACCOUNT_MISMATCH" });
    await expect(connector.readStats!(period)).rejects.toMatchObject({ code: "SOCIAL_THREADS_ACCOUNT_MISMATCH" });
    await expect(connector.readAccountStats!()).rejects.toMatchObject({ code: "SOCIAL_THREADS_ACCOUNT_MISMATCH" });
    expect((await connector.health!()).capabilities.publishing).toEqual({ state: "unavailable", code: "SOCIAL_THREADS_ACCOUNT_MISMATCH" });
    expect(api.calls.every((c) => c.path === "/me")).toBe(true);
  });

  it("paginates by cursor, deduplicates boundaries and resolves child types without fetching media", async () => {
    const { api, connector } = setup();
    const a = { id: "a", media_type: "TEXT_POST", timestamp: "2026-11-10T10:00:00Z", text: "a" };
    api.handlers.push((c) => {
      if (c.path === "/u1/threads") return c.params.has("after")
        ? json({ data: [a, { ...a, id: "b", media_type: "CAROUSEL_ALBUM", children: { data: [{ id: "child1" }, { id: "child2" }] } }] })
        : json({ data: [a], paging: { cursors: { after: "page2" }, next: "https://untrusted.example/?access_token=secret" } });
      if (c.path.startsWith("/child")) return json({ media_type: c.path === "/child1" ? "IMAGE" : "VIDEO" });
      return undefined;
    });
    const entries = await connector.readHistory!(period);
    expect(entries.map((entry) => entry.remoteId)).toEqual(["a", "b"]);
    expect(entries[1]!.media).toEqual([{ kind: "photo" }, { kind: "video" }]);
    expect(api.calls.filter((c) => c.path === "/u1/threads")).toHaveLength(2);
    expect(api.calls.some((c) => c.path.startsWith("/child"))).toBe(true);
  });

  it("rejects repeated pagination and malformed history instead of caching partial data", async () => {
    const repeated = setup();
    repeated.api.handlers.push((c) => c.path === "/u1/threads" ? json({
      data: [{ id: "a", timestamp: "2026-11-10T10:00:00Z" }], paging: { cursors: { after: "same" } },
    }) : undefined);
    await expect(repeated.connector.readHistory!(period)).rejects.toMatchObject({ code: "SOCIAL_THREADS_HISTORY_INCOMPLETE" });
    const malformed = setup();
    malformed.api.handlers.push((c) => c.path === "/u1/threads" ? json({ unexpected: [] }) : undefined);
    await expect(malformed.connector.readHistory!(period)).rejects.toMatchObject({ code: "SOCIAL_THREADS_HISTORY_INCOMPLETE" });
  });

  it("explicitly rejects history exceeding its page budget", async () => {
    const { api, connector } = setup();
    let page = 0;
    api.handlers.push((c) => c.path === "/u1/threads" ? json({
      data: [{ id: String(++page), timestamp: "2026-11-10T10:00:00Z" }], paging: { cursors: { after: String(page) } },
    }) : undefined);
    await expect(connector.readHistory!(period)).rejects.toMatchObject({ code: "SOCIAL_THREADS_HISTORY_INCOMPLETE" });
    expect(page).toBe(200);
  });

  it("uses second-granularity history bounds clamped to now, not a future day", async () => {
    const { api, connector } = setup();
    await connector.readHistory!({ from: clock - DAY, to: clock });
    const request = api.calls.find((c) => c.path === "/u1/threads")!;
    expect(Number(request.params.get("until"))).toBe(Math.floor(clock / 1000));
    expect(Number(request.params.get("since"))).toBe(Math.floor((clock - DAY) / 1000) - 1);
  });

  it("does not suppress auth failures during metric fallback or follower queries", async () => {
    for (const follower of [false, true]) {
      const { api, connector } = setup();
      api.handlers.push(listing, (c) => {
        if (follower && c.path.endsWith("/threads_insights")) return json({ error: { code: 190 } }, 400);
        if (!follower && c.path.endsWith("/insights")) return c.params.get("metric")!.includes(",") ? json({}, 400) : json({ error: { code: 190 } }, 400);
        return undefined;
      });
      await expect(follower ? connector.readAccountStats!() : connector.readStats!(period)).rejects.toMatchObject({ code: "SOCIAL_CREDENTIALS_EXPIRED" });
    }
  });

  it("reports missing metrics rather than fabricated zeros or missing posts", async () => {
    const { api, connector } = setup();
    api.handlers.push(listing, (c) => c.path.endsWith("/insights") ? json({ data: [] }) : undefined);
    await expect(connector.readStats!(period)).rejects.toMatchObject({ code: "SOCIAL_STATS_NO_DATA" });
  });

  it("isolates exhausted publishing quota from reading capabilities", async () => {
    const { api, connector } = setup();
    api.handlers.push((c) => c.path.endsWith("/threads_publishing_limit") ? json({ data: [{ quota_usage: 250, config: { quota_total: 250 } }] }) : undefined);
    const report = await connector.health!();
    expect(report.capabilities.publishing).toEqual({ state: "unavailable", code: "SOCIAL_THREADS_RATE_LIMITED" });
    expect(report.capabilities.history?.state).toBe("ready");
    expect(report.capabilities.statistics?.state).toBe("ready");
  });

  it("omits unavailable or invalid followers but preserves a real zero", async () => {
    for (const value of [undefined, null, -1, 0.5, "12", 0]) {
      const { api, connector } = setup();
      api.handlers.push((c) => c.path.endsWith("/threads_insights") ? json({
        data: [{ name: "followers_count", total_value: { value } }],
      }) : undefined);
      expect(await connector.readAccountStats!()).toEqual(value === 0 ? { takenAt: clock, followers: 0 } : { takenAt: clock });
      expect(api.calls.some((c) => c.path === "/u1/threads")).toBe(false);
    }
  });

  it("propagates missing insights permission for account statistics without leaking API details", async () => {
    const { api, connector } = setup();
    api.handlers.push((c) => c.path.endsWith("/threads_insights") ? json({ error: { code: 10, message: TOKEN } }, 403) : undefined);
    await expect(connector.readAccountStats!()).rejects.toMatchObject({ message: "SOCIAL_THREADS_PERMISSION_MISSING" });
  });
});

describe("threads token refresh", () => {
  it("refreshes close to expiry, keeps the result in the vault and uses it afterwards", async () => {
    const { api, vault, connector, values } = setup({}, { token_expires_at: String(clock + 5 * DAY) });
    const renewed = await connector.renew!();
    expect(renewed.expiresAt).toBe(clock + 5_184_000_000);
    expect(vault.records.get("th")!.accessToken).toBe("NEWTOKEN");
    expect(api.calls.find((c) => c.path === "/refresh_access_token")!.params.get("grant_type")).toBe("th_refresh_token");
    await connector.publish(text("x"), "k");
    expect(api.calls.find((c) => c.path === "/u1/threads")!.params.get("access_token")).toBe("NEWTOKEN");
    expect((await connector.health!()).expiresAt).toBe(clock + 5_184_000_000);
    // re-onboarding (a different secret) wins over the stored record
    values["access_token"] = "FRESH";
    await connector.publish(text("y"), "k2");
    expect(api.calls.filter((c) => c.path === "/u1/threads").at(-1)!.params.get("access_token")).toBe("FRESH");
  });

  it("does not refresh when far from expiry or when the token is younger than 24 hours", async () => {
    const far = setup();
    expect((await far.connector.renew!()).expiresAt).toBe(clock + 50 * DAY);
    const young = setup({}, { token_expires_at: String(clock + 5 * DAY), token_issued_at: String(clock - 1000) });
    await young.connector.renew!();
    expect(far.api.calls).toHaveLength(0);
    expect(young.api.calls).toHaveLength(0);
  });

  it("maps refresh failures and refuses without a token store", async () => {
    const failing = setup({}, { token_expires_at: String(clock + DAY) });
    failing.api.handlers.push((c) => c.path === "/refresh_access_token" ? json({ error: { code: 100 } }, 400) : undefined);
    await expect(failing.connector.renew!()).rejects.toMatchObject({ code: "SOCIAL_THREADS_REFRESH_FAILED" });
    const noStore = setup({}, { token_expires_at: String(clock + DAY) });
    const bare = createThreadsFactory({ fetch: noStore.api.fetch })({
      account: { id: "th", network: "threads", displayName: "T", permittedAgents: [] }, secrets: { get: (n) => n === "access_token" ? TOKEN : n === "token_expires_at" ? String(clock + DAY) : undefined }, now: () => clock });
    await expect(bare.renew!()).rejects.toMatchObject({ code: "SOCIAL_THREADS_TOKEN_STORE_FAILED" });
    expect(noStore.api.calls).toHaveLength(0);
  });

  it("file vault writes mode 0600 and refuses a directory inside the workspace", async () => {
    const dir = await scratchDir();
    const vault = new FileTokenVault(join(dir, "data"));
    await vault.write("th", { accessToken: "T", expiresAt: 2, refreshedAt: 1, baseHash: hashToken("T") });
    expect(((await stat(join(dir, "data", "threads-th.token.json"))).mode & 0o777)).toBe(0o600);
    expect(((await stat(join(dir, "data"))).mode & 0o777)).toBe(0o700);
    expect(await vault.read("th")).toMatchObject({ accessToken: "T" });
    expect(await vault.read("other")).toBeUndefined();
    expect(JSON.parse(await readFile(join(dir, "data", "threads-th.token.json"), "utf8")).baseHash).toBe(hashToken("T"));
    expect(() => new FileTokenVault(join(dir, "data"), dir)).toThrow();
  });

  it("uses the refreshed memory token after a write failure and retries persistence without another refresh", async () => {
    const vault = new MemoryTokenVault();
    const prior = { accessToken: "OLD-REFRESH", expiresAt: clock + DAY, refreshedAt: clock - 2 * DAY, baseHash: hashToken(TOKEN) };
    await vault.write("th", prior);
    let writes = 0;
    const { api, connector } = setup({ vault: {
      read: (id) => vault.read(id),
      write: async (id, record) => { if (++writes === 1) throw new Error(TOKEN); await vault.write(id, record); },
    } });
    await expect(connector.renew!()).rejects.toMatchObject({ message: "SOCIAL_THREADS_TOKEN_STORE_FAILED" });
    await connector.publish(text("x"), "k");
    expect(api.calls.find((c) => c.path === "/u1/threads")!.params.get("access_token")).toBe("NEWTOKEN");
    expect((await connector.health!()).capabilities.publishing?.code).toBe("SOCIAL_THREADS_TOKEN_STORE_FAILED");
    await connector.renew!();
    expect(api.calls.filter((c) => c.path === "/refresh_access_token")).toHaveLength(1);
    expect(vault.records.get("th")!.accessToken).toBe("NEWTOKEN");
    const restarted = setup({ vault });
    await restarted.connector.publish(text("after restart"), "next");
    expect(restarted.api.calls.find((c) => c.path === "/u1/threads")!.params.get("access_token")).toBe("NEWTOKEN");
  });

  it("coalesces renewal and never associates an in-flight refresh with a replacement setup token", async () => {
    const { api, vault, connector, values } = setup({}, { token_expires_at: String(clock + DAY) });
    api.handlers.push((c) => {
      if (c.path === "/refresh_access_token") values["access_token"] = "REONBOARDED";
      return undefined;
    });
    await Promise.all([connector.renew!(), connector.renew!()]);
    expect(api.calls.filter((c) => c.path === "/refresh_access_token")).toHaveLength(1);
    expect(vault.records.get("th")!.baseHash).toBe(hashToken(TOKEN));
    await connector.publish(text("x"), "k");
    expect(api.calls.find((c) => c.path === "/u1/threads")!.params.get("access_token")).toBe("REONBOARDED");
  });

  it("fails closed on unreadable persisted credentials and rejects invalid refresh lifetimes", async () => {
    const broken = setup({ vault: { read: async () => { throw new Error(TOKEN); }, write: async () => undefined } });
    expect(await broken.connector.publish(text("x"), "k")).toEqual({ status: "rejected", code: "SOCIAL_THREADS_TOKEN_STORE_FAILED" });
    expect(broken.api.calls).toHaveLength(0);
    for (const expires_in of [-1, 0, 60 * 86400 + 1]) {
      const { api, connector, vault } = setup({}, { token_expires_at: String(clock + DAY) });
      api.handlers.push((c) => c.path === "/refresh_access_token" ? json({ access_token: "NEW", expires_in }) : undefined);
      await expect(connector.renew!()).rejects.toMatchObject({ code: "SOCIAL_THREADS_REFRESH_FAILED" });
      expect(vault.records.size).toBe(0);
    }
  });

  it("refuses corrupt and symlinked vaults without touching their targets", async () => {
    const dir = await scratchDir();
    const actual = join(dir, "actual");
    await mkdir(actual);
    await symlink(actual, join(dir, "linked"));
    const record = { accessToken: "T", expiresAt: 2, refreshedAt: 1, baseHash: hashToken("T") };
    await expect(new FileTokenVault(join(dir, "linked")).write("th", record)).rejects.toMatchObject({ code: "SOCIAL_THREADS_TOKEN_STORE_FAILED" });
    const vault = new FileTokenVault(actual);
    await vault.write("th", record);
    const target = join(actual, "threads-th.token.json");
    await writeFile(target, "{broken");
    await expect(vault.read("th")).rejects.toMatchObject({ code: "SOCIAL_THREADS_TOKEN_STORE_FAILED" });
    await rm(target);
    const outside = join(dir, "untouched");
    await writeFile(outside, "UNCHANGED");
    await symlink(outside, target);
    await expect(vault.write("th", record)).rejects.toMatchObject({ code: "SOCIAL_THREADS_TOKEN_STORE_FAILED" });
    expect(await readFile(outside, "utf8")).toBe("UNCHANGED");
  });
});

describe("Threads transport", () => {
  it("uses and cancels host deadlines, forbids redirects and never reflects transport errors", async () => {
    const controller = new AbortController();
    let cancelled = 0;
    const api = new ThreadsApi({
      fetch: async (_url, init) => {
        expect(init?.signal).toBe(controller.signal);
        expect(init?.redirect).toBe("error");
        throw new Error(`access_token=${TOKEN}`);
      },
      requestTimeoutMs: 30000,
      deadline: (ms) => { expect(ms).toBe(30000); return { signal: controller.signal, cancel: () => { cancelled++; } }; },
    });
    await expect(api.get("/me", {}, TOKEN)).rejects.toMatchObject({ message: "SOCIAL_NETWORK_UNREACHABLE", sent: true });
    expect(cancelled).toBe(1);
  });
});

describe("threads factory", () => {
  it("receives host processing waits and transport deadlines through builtin registration", async () => {
    const api = new FakeThreads();
    vi.stubGlobal("fetch", api.fetch);
    const waits: number[] = [];
    let deadlines = 0;
    let cancelled = 0;
    const { networks } = createBuiltinRegistries(await scratchDir(), {
      waitUntil: async (at) => { waits.push(at); },
      deadline: () => { deadlines++; return { signal: new AbortController().signal, cancel: () => { cancelled++; } }; },
    });
    const values: Record<string, string> = { access_token: TOKEN, user_id: "u1",
      token_expires_at: String(clock + 50 * DAY), token_issued_at: String(clock - 10 * DAY) };
    const connector = networks.get("threads")!({
      account: { id: "th", network: "threads", displayName: "T", permittedAgents: [] },
      secrets: { get: (name) => values[name] }, now: () => clock,
    });
    api.statusSequence["c1"] = ["IN_PROGRESS", "FINISHED"];
    expect((await connector.publish(text("v", [photo(1, "https://media.example/1")]), "k")).status).toBe("published");
    expect(waits).toEqual([clock + 60_000]);
    expect(deadlines).toBe(api.calls.length);
    expect(cancelled).toBe(deadlines);
  });

  it("throws SOCIAL_CREDENTIALS_MISSING without a token and registers as threads", () => {
    const registry = new NetworkRegistry();
    register(registry);
    expect(registry.networks()).toEqual(["threads"]);
    const make = registry.get("threads")!;
    expect(() => make({ account: { id: "th", network: "threads", displayName: "T", permittedAgents: [] }, secrets: { get: () => undefined }, now: () => 0 }))
      .toThrowError("SOCIAL_CREDENTIALS_MISSING");
  });
});
