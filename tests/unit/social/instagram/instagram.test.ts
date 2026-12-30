import { randomUUID } from "node:crypto";
import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Connector, ConnectorEnv } from "../../../../src/modules/social/connectors/contract.js";
import { NetworkRegistry } from "../../../../src/modules/social/connectors/contract.js";
import {
  INSTAGRAM_CAPABILITIES, INSTAGRAM_REASONS, InstagramFileTokenVault, MemoryTokenVault, createInstagramFactory, register, type InstagramOptions,
} from "../../../../src/modules/social/connectors/instagram/index.js";
import { hashToken } from "../../../../src/modules/social/connectors/instagram/vault.js";
import { createBuiltinRegistries } from "../../../../src/modules/social/connectors/builtin.js";
import { checkAgainst } from "../../../../src/modules/social/core/check.js";
import { MemoryMediaStore } from "../../../../src/modules/social/media/memory.js";
import { reasons } from "../../../../src/modules/social/model/reasons.js";
import type { MediaItem, Post, PublishablePost } from "../../../../src/modules/social/model/types.js";
import { connectorContract } from "../support/connector-contract.js";
import { FakeInstagram, json } from "./fake.js";

const TOKEN = "SECRET-IG-TOKEN-VALUE";
const APP = "SECRET-IG-APP-VALUE";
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

function setup(extra: Partial<InstagramOptions> = {}, secrets: Record<string, string | undefined> = {}, withStore = true) {
  const api = new FakeInstagram();
  const store = new MemoryMediaStore(() => clock);
  const vault = new MemoryTokenVault();
  const values: Record<string, string | undefined> = { access_token: TOKEN, app_secret: APP, user_id: "u1",
    token_expires_at: String(clock + 50 * DAY), token_issued_at: String(clock - 10 * DAY), ...secrets };
  const env: ConnectorEnv = {
    account: { id: "ig", network: "instagram", displayName: "Ig", permittedAgents: [] },
    secrets: { get: (name) => values[name] }, now: () => clock, ...(withStore ? { mediaStore: store } : {}),
  };
  const connector = createInstagramFactory({ fetch: api.fetch, sleep: async () => undefined, pollIntervalMs: 1000, vault, ...extra })(env);
  return { api, store, vault, connector, values };
}

const post = (t: string, media: PublishablePost["media"] = []): PublishablePost => ({ text: t, formats: [], links: [], media });
const photo = (n: number, extra: Partial<MediaItem> & { url?: string } = {}) => ({ kind: "photo" as const, path: `/p${n}.jpg`, mimeType: "image/jpeg", bytes: 1, ...extra });
const video = (extra: Partial<MediaItem> = {}) => ({ kind: "video" as const, path: "/v.mp4", mimeType: "video/mp4", bytes: 1, ...extra });
const codes = (connector: Connector, p: Post): string[] => connector.validate(p).map((v) => v.code);
const creates = (api: FakeInstagram) => api.calls.filter((c) => c.method === "POST" && c.path === "/u1/media");

connectorContract("instagram", () => setup().connector, { secretValues: [TOKEN, APP], idempotentRepeat: true, textOnlyViolations: ["SOCIAL_INSTAGRAM_MEDIA_REQUIRED"] });

describe("instagram capabilities and checks", () => {
  it("declares feed limits, JPEG conversion and the first comment", () => {
    expect(INSTAGRAM_CAPABILITIES.text).toEqual({ maxChars: 2200, formats: [], links: true });
    expect(INSTAGRAM_CAPABILITIES.media.convertPhotos).toEqual({ from: ["image/png", "image/webp"], to: "image/jpeg" });
    expect(INSTAGRAM_CAPABILITIES.firstComment).toEqual({ maxChars: 2200 });
    expect(INSTAGRAM_CAPABILITIES.stats.metrics).toContain("followers_count");
    // the generic check lets a PNG through for conversion, but not a GIF
    const png = { ...post("x", [photo(1, { mimeType: "image/png", path: "/a.png" })]) };
    expect(checkAgainst(png, INSTAGRAM_CAPABILITIES)).toEqual([]);
    expect(checkAgainst(post("x", [photo(1, { mimeType: "image/gif" })]), INSTAGRAM_CAPABILITIES).map((v) => v.code)).toEqual(["SOCIAL_MEDIA_TYPE_UNSUPPORTED"]);
  });

  it("refuses text only, accepts a photo, a Reel and a carousel with a short video", () => {
    const { connector } = setup();
    expect(codes(connector, post("hi"))).toEqual(["SOCIAL_INSTAGRAM_MEDIA_REQUIRED"]);
    expect(codes(connector, post("v", [video({ durationSeconds: 180 })]))).toEqual([]);
    expect(checkAgainst(post("v", [video({ durationSeconds: 901 })]), INSTAGRAM_CAPABILITIES).map((v) => v.code)).toEqual(["SOCIAL_MEDIA_TOO_LONG"]);
    expect(codes(connector, post("c", [photo(1), video({ durationSeconds: 61 })]))).toEqual(["SOCIAL_INSTAGRAM_CAROUSEL_VIDEO_TOO_LONG"]);
    expect(codes(connector, post("p", [photo(1)]))).toEqual([]);
    expect(codes(connector, post("c", [photo(1), video({ durationSeconds: 10 })]))).toEqual([]);
  });

  it("counts hashtags and mentions, ignoring emails and link fragments", () => {
    const { connector } = setup();
    const tags = (n: number) => Array.from({ length: n }, (_, i) => `#тег${i}`).join(" ");
    const names = (n: number) => Array.from({ length: n }, (_, i) => `@user.${i}`).join(" ");
    expect(codes(connector, post(tags(30), [photo(1)]))).toEqual([]);
    expect(connector.validate(post(tags(31), [photo(1)]))).toMatchObject([{ code: "SOCIAL_INSTAGRAM_TOO_MANY_HASHTAGS", detail: "31/30" }]);
    expect(codes(connector, post(names(20), [photo(1)]))).toEqual([]);
    expect(connector.validate(post(names(21), [photo(1)]))).toMatchObject([{ code: "SOCIAL_INSTAGRAM_TOO_MANY_MENTIONS", detail: "21/20" }]);
    const noise = Array.from({ length: 40 }, (_, i) => `me${i}@example.com https://a.example/#part${i}`).join(" ");
    expect(codes(connector, post(noise, [photo(1)]))).toEqual([]);
  });

  it("refuses photos outside 4:5 … 1.91:1 when their size is known, with the item and size", () => {
    const { connector } = setup();
    const sized = (width: number, height: number) => photo(1, { width, height });
    for (const [w, h] of [[1080, 1350], [1080, 1080], [1080, 566], [1080, 1351]]) expect(codes(connector, post("x", [sized(w!, h!)]))).toEqual([]);
    expect(connector.validate(post("x", [photo(1), sized(1080, 1920)]))).toMatchObject([{ code: "SOCIAL_INSTAGRAM_ASPECT_RATIO", detail: "#2 1080x1920" }]);
    expect(codes(connector, post("x", [sized(2000, 1000)]))).toEqual(["SOCIAL_INSTAGRAM_ASPECT_RATIO"]);
    expect(codes(connector, post("x", [photo(1)]))).toEqual([]); // unknown size: left to Instagram
  });

  it("refuses long alt text and a video shorter than 3 seconds", () => {
    const { connector } = setup();
    expect(codes(connector, post("x", [photo(1, { alt: "a".repeat(1001) })]))).toEqual(["SOCIAL_INSTAGRAM_ALT_TOO_LONG"]);
    expect(codes(connector, post("x", [photo(1), video({ durationSeconds: 2 })]))).toEqual(["SOCIAL_INSTAGRAM_VIDEO_TOO_SHORT"]);
  });

  it("notes unclickable links, carousel cropping, JPEG conversion and dropped formatting", () => {
    const { connector } = setup();
    const rendered = connector.render({ text: "see https://a.example", formats: [{ start: 0, end: 3, type: "bold" }], links: [],
      media: [photo(1, { mimeType: "image/png", path: "/a.png" }), photo(2)] });
    expect(rendered.formats).toEqual([]);
    expect(rendered.notes.join("\n")).toMatch(/не клікабельні/);
    expect(rendered.notes.join("\n")).toMatch(/першого елемента/);
    expect(rendered.notes.join("\n")).toMatch(/JPEG/);
    expect(rendered.notes.join("\n")).toMatch(/форматування/);
    expect(connector.render(post("plain", [photo(1)])).notes).toEqual([]);
  });

  it("every Instagram code has a Ukrainian cause and fix in the shared table", () => {
    for (const code of Object.keys(INSTAGRAM_REASONS)) expect(reasons[code]).toEqual(INSTAGRAM_REASONS[code]);
    expect(INSTAGRAM_REASONS["SOCIAL_INSTAGRAM_NOT_PROFESSIONAL"]!.fix).toMatch(/професійний/);
  });
});

describe("instagram publishing", () => {
  it("publishes one photo with caption and alt text, a Bearer token and the permalink", async () => {
    const { api, store, connector } = setup();
    const outcome = await connector.publish(post("pic", [photo(1, { alt: "Опис" })]), "k");
    expect(outcome).toEqual({ status: "published", remoteId: "post1", url: "https://www.instagram.com/p/post1/" });
    const [create] = creates(api);
    expect(create!.params.get("image_url")).toMatch(/^memory:\/\/store\//);
    expect(create!.params.get("caption")).toBe("pic");
    expect(create!.params.get("alt_text")).toBe("Опис");
    expect(create!.params.has("media_type")).toBe(false);
    expect(api.calls.find((c) => c.path === "/u1/media_publish")!.params.get("creation_id")).toBe("c1");
    expect(api.calls.every((c) => c.authorization === `Bearer ${TOKEN}` && !c.url.includes(TOKEN))).toBe(true);
    const order = api.calls.map((c) => c.path);
    expect(order.indexOf("/u1/content_publishing_limit")).toBeLessThan(order.indexOf("/u1/media"));
    expect(store.size).toBe(0);
  });

  it("publishes a single video as a Reel shown in the feed too, once it is processed", async () => {
    const { api, connector } = setup();
    api.statusSequence["c1"] = ["IN_PROGRESS", "FINISHED"];
    expect(await connector.publish(post("reel", [video({ durationSeconds: 44 })]), "k")).toMatchObject({ status: "published", remoteId: "post1" });
    const [create] = creates(api);
    expect(Object.fromEntries(create!.params)).toMatchObject({ media_type: "REELS", caption: "reel", share_to_feed: "true" });
    expect(create!.params.has("image_url")).toBe(false);
    expect(create!.params.get("video_url")).toMatch(/^memory:/);
    expect(api.calls.filter((c) => c.path === "/c1")).toHaveLength(2);
  });

  it("builds a carousel: children first (video waits), caption only on the carousel, then publishes", async () => {
    const { api, store, connector } = setup();
    api.statusSequence["c2"] = ["IN_PROGRESS", "IN_PROGRESS", "FINISHED"];
    const outcome = await connector.publish(post("album", [photo(1, { alt: "A" }), video({ durationSeconds: 10 }), photo(2)]), "k");
    expect(outcome.status).toBe("published");
    const made = creates(api);
    expect(made.map((c) => c.params.get("is_carousel_item"))).toEqual(["true", "true", "true", null]);
    expect(made[0]!.params.get("alt_text")).toBe("A");
    expect(made[1]!.params.get("media_type")).toBe("VIDEO");
    expect(made[1]!.params.get("video_url")).toMatch(/^memory:/);
    expect(made.slice(0, 3).every((c) => !c.params.has("caption"))).toBe(true);
    expect(made[3]!.params.get("media_type")).toBe("CAROUSEL");
    expect(made[3]!.params.get("children")).toBe("c1,c2,c3");
    expect(made[3]!.params.get("caption")).toBe("album");
    expect(api.calls.filter((c) => c.path === "/c2")).toHaveLength(3);
    const order = api.calls.map((c) => c.path);
    expect(order.lastIndexOf("/c2")).toBeLessThan(order.indexOf("/u1/media", order.indexOf("/c1")));
    expect(order.lastIndexOf("/c4")).toBeLessThan(order.indexOf("/u1/media_publish"));
    expect(store.size).toBe(0);
  });

  it("an ERROR or EXPIRED container is rejected and never published", async () => {
    for (const status of ["ERROR", "EXPIRED"]) {
      const { api, store, connector } = setup();
      api.statusSequence["c2"] = [status];
      expect(await connector.publish(post("x", [photo(1), photo(2)]), "k")).toEqual({ status: "rejected", code: "SOCIAL_INSTAGRAM_CONTAINER_FAILED" });
      expect(api.published).toBe(0);
      expect(store.size).toBe(0);
    }
  });

  it("rejects when processing never finishes within five minutes", async () => {
    const waits: number[] = [];
    const original = clock;
    try {
      const { api, connector } = setup({ waitUntil: async (at) => { waits.push(at); clock = at; }, pollIntervalMs: 60_000 });
      api.handlers.push((c) => c.path === "/c2" ? json({ status_code: "IN_PROGRESS" }) : undefined);
      expect(await connector.publish(post("v", [photo(1), video()]), "k")).toEqual({ status: "rejected", code: "SOCIAL_INSTAGRAM_PROCESSING_TIMEOUT" });
      expect(waits.length).toBe(5);
      expect(waits[0]).toBe(original + 60_000);
      expect(api.published).toBe(0);
    } finally { clock = original; }
  });

  it("PUBLISHED seen while polling is unknown and never sent again", async () => {
    const { api, connector } = setup();
    api.statusSequence["c1"] = ["PUBLISHED"];
    expect(await connector.publish(post("x", [photo(1)]), "k")).toEqual({ status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" });
    expect(await connector.publish(post("x", [photo(1)]), "k")).toEqual({ status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" });
    expect(api.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("a reached publishing limit is rejected before any container is made", async () => {
    const { api, connector } = setup();
    api.handlers.push((c) => c.path.endsWith("/content_publishing_limit") ? json({ data: [{ quota_usage: 50, config: { quota_total: 50 } }] }) : undefined);
    expect(await connector.publish(post("x", [photo(1)]), "k")).toEqual({ status: "rejected", code: "SOCIAL_INSTAGRAM_RATE_LIMITED" });
    expect(api.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("maps a refused publish to its code: rate limit, expired token, plain refusal", async () => {
    for (const [status, body, code] of [[400, { error: { code: 9, error_subcode: 2207042 } }, "SOCIAL_INSTAGRAM_RATE_LIMITED"],
      [400, { error: { code: 190 } }, "SOCIAL_CREDENTIALS_EXPIRED"], [403, {}, "SOCIAL_INSTAGRAM_PERMISSION_MISSING"],
      [400, { error: { code: 100 } }, "SOCIAL_PUBLISH_REJECTED"]] as const) {
      const { api, connector } = setup();
      api.handlers.push((c) => c.path.endsWith("/media_publish") ? json(body, status) : undefined);
      expect(await connector.publish(post("x", [photo(1)]), "k")).toEqual({ status: "rejected", code });
    }
  });

  it("an unanswered, server-failed or transient publish is unknown, cleaned up and never retried", async () => {
    for (const fail of [() => { throw new Error("timeout"); }, () => json({}, 503), () => json({}, 408), () => json({}),
      () => json({ error: { code: 2 } }, 400), () => json({ error: { code: 1 } }, 400), () => json({ error: { code: 100, is_transient: true } }, 400)]) {
      const { api, store, connector } = setup();
      api.handlers.push((c) => c.path.endsWith("/media_publish") ? fail() : undefined);
      const results = await Promise.all([connector.publish(post("x", [photo(1)]), "k"), connector.publish(post("x", [photo(1)]), "k")]);
      expect(results).toEqual([{ status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" }, { status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" }]);
      expect(await connector.publish(post("x", [photo(1)]), "k")).toEqual(results[0]);
      expect(api.calls.filter((c) => c.path.endsWith("/media_publish"))).toHaveLength(1);
      expect(store.size).toBe(0);
    }
  });

  it("a failed permalink lookup does not undo a successful publish", async () => {
    const { api, connector } = setup();
    api.handlers.push((c) => /^\/post\d+$/.test(c.path) ? json({}, 500) : undefined);
    expect(await connector.publish(post("x", [photo(1)]), "k")).toEqual({ status: "published", remoteId: "post1" });
  });

  it("refuses invalid or unconverted posts before any request", async () => {
    const { api, connector } = setup();
    expect(await connector.publish(post("x"), "a")).toEqual({ status: "rejected", code: "SOCIAL_POST_INVALID" });
    expect(await connector.publish(post("x", [video({ durationSeconds: 2 })]), "b")).toEqual({ status: "rejected", code: "SOCIAL_POST_INVALID" });
    expect(await connector.publish(post("x", [photo(1, { mimeType: "image/png" })]), "c")).toEqual({ status: "rejected", code: "SOCIAL_POST_INVALID" });
    expect(api.calls).toHaveLength(0);
  });

  it("refuses media without a store, an expired token, and a personal account", async () => {
    const noStore = setup({}, {}, false);
    expect(await noStore.connector.publish(post("x", [photo(1)]), "k")).toEqual({ status: "rejected", code: "SOCIAL_MEDIA_STORE_MISSING" });
    const expired = setup({}, { token_expires_at: String(clock - 1) });
    expect(await expired.connector.publish(post("x", [photo(1)]), "k")).toEqual({ status: "rejected", code: "SOCIAL_CREDENTIALS_EXPIRED" });
    expect([...noStore.api.calls, ...expired.api.calls]).toHaveLength(0);
    const personal = setup();
    personal.api.me = { user_id: "u1", account_type: "PERSONAL" };
    expect(await personal.connector.publish(post("x", [photo(1)]), "k")).toEqual({ status: "rejected", code: "SOCIAL_INSTAGRAM_NOT_PROFESSIONAL" });
    const other = setup();
    other.api.me = { user_id: "someone-else", account_type: "BUSINESS" };
    expect(await other.connector.publish(post("x", [photo(1)]), "k")).toEqual({ status: "rejected", code: "SOCIAL_INSTAGRAM_ACCOUNT_MISMATCH" });
    expect([...personal.api.calls, ...other.api.calls].every((c) => c.path === "/me")).toBe(true);
  });

  it("fails closed without a shared processing scheduler", async () => {
    const api = new FakeInstagram();
    const connector = createInstagramFactory({ fetch: api.fetch })({
      account: { id: "ig", network: "instagram", displayName: "I", permittedAgents: [] },
      secrets: { get: (name) => ({ access_token: TOKEN, user_id: "u1" })[name as "access_token" | "user_id"] }, now: () => clock,
    });
    api.statusSequence["c1"] = ["IN_PROGRESS"];
    expect(await connector.publish(post("x", [photo(1, { url: "https://media.example/1" })]), "k"))
      .toEqual({ status: "rejected", code: "SOCIAL_INSTAGRAM_SCHEDULER_MISSING" });
    expect(api.published).toBe(0);
  });
});

describe("instagram first comment", () => {
  it("adds the comment under the post and returns its id", async () => {
    const { api, connector } = setup();
    expect(await connector.comment!("post1", "Посилання: https://a.example", "c-k")).toEqual({ status: "published", remoteId: "cm1" });
    const call = api.calls.find((c) => c.path === "/post1/comments")!;
    expect(call.method).toBe("POST");
    expect(call.params.get("message")).toBe("Посилання: https://a.example");
    expect(call.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("a 4xx answer is rejected with its code", async () => {
    for (const [status, body, code] of [[400, { error: { code: 100 } }, "SOCIAL_PUBLISH_REJECTED"], [403, { error: { code: 10 } }, "SOCIAL_INSTAGRAM_PERMISSION_MISSING"]] as const) {
      const { api, connector } = setup();
      api.handlers.push((c) => c.path.endsWith("/comments") ? json(body, status) : undefined);
      expect(await connector.comment!("post1", "hi", "c-k")).toEqual({ status: "rejected", code });
    }
  });

  it("an unanswered comment is unknown and sent once per key", async () => {
    const { api, connector } = setup();
    api.handlers.push((c) => { if (c.path.endsWith("/comments")) throw new Error("timeout"); return undefined; });
    const results = await Promise.all([connector.comment!("post1", "hi", "c-k"), connector.comment!("post1", "hi", "c-k")]);
    expect(results).toEqual([{ status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" }, { status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" }]);
    expect(await connector.comment!("post1", "hi", "c-k")).toEqual(results[0]);
    expect(api.calls.filter((c) => c.path.endsWith("/comments"))).toHaveLength(1);
  });

  it("an added comment is returned again for the same key without a second request", async () => {
    const { api, connector } = setup();
    const first = await connector.comment!("post1", "hi", "c-k");
    expect(await connector.comment!("post1", "hi", "c-k")).toEqual(first);
    expect(api.comments).toBe(1);
    expect(await connector.comment!("post1", "  ", "blank")).toEqual({ status: "rejected", code: "SOCIAL_POST_INVALID" });
  });
});

describe("instagram history, statistics and health", () => {
  const period = { from: Date.parse("2026-11-01T00:00:00Z"), to: Date.parse("2026-11-30T23:59:59Z") };
  const listing = (c: { path: string; method: string }) => c.method === "GET" && c.path === "/u1/media" ? json({ data: [
    { id: "a", media_type: "IMAGE", caption: "one", timestamp: "2026-11-10T10:00:00+0000", permalink: "https://ig/a" },
    { id: "b", media_type: "CAROUSEL_ALBUM", timestamp: "2026-11-11T10:00:00+0000", children: { data: [{ id: "k1", media_type: "IMAGE" }, { id: "k2", media_type: "VIDEO" }] } },
    { id: "old", media_type: "IMAGE", caption: "old", timestamp: "2026-09-01T10:00:00+0000" },
  ] }) : undefined;

  it("maps posts of the period; a missing caption is empty text", async () => {
    const { api, connector } = setup();
    api.handlers.push(listing);
    const history = await connector.readHistory!(period);
    expect(history.map((h) => h.remoteId)).toEqual(["a", "b"]);
    expect(history[0]).toMatchObject({ text: "one", url: "https://ig/a", media: [{ kind: "photo" }] });
    expect(history[1]).toMatchObject({ text: "", media: [{ kind: "photo" }, { kind: "video" }] });
    const request = api.calls.find((c) => c.path === "/u1/media")!;
    expect(request.params.get("fields")).toBe("id,media_type,permalink,timestamp,caption,children{media_type}");
  });

  it("paginates by cursor and stops at the last page", async () => {
    const { api, connector } = setup();
    const a = { id: "a", media_type: "IMAGE", timestamp: "2026-11-10T10:00:00Z" };
    api.handlers.push((c) => c.path !== "/u1/media" ? undefined : c.params.has("after")
      ? json({ data: [a, { ...a, id: "b" }], paging: { cursors: { after: "end" } } })
      : json({ data: [a], paging: { cursors: { after: "page2" }, next: "https://untrusted.example/?access_token=secret" } }));
    expect((await connector.readHistory!(period)).map((e) => e.remoteId)).toEqual(["a", "b"]);
    expect(api.calls.filter((c) => c.path === "/u1/media")).toHaveLength(2);
    expect(api.calls.some((c) => c.url.includes("untrusted"))).toBe(false);
  });

  it("rejects repeated, unfollowable or malformed pages instead of partial data", async () => {
    for (const body of [
      { data: [{ id: "a", timestamp: "2026-11-10T10:00:00Z" }], paging: { cursors: { after: "same" }, next: "x" } },
      { data: [{ id: "a", timestamp: "2026-11-10T10:00:00Z" }], paging: { next: "x" } },
      { unexpected: [] },
      { data: [{ id: "b", media_type: "CAROUSEL_ALBUM", timestamp: "2026-11-10T10:00:00Z" }] },
    ]) {
      const { api, connector } = setup();
      api.handlers.push((c) => c.path === "/u1/media" ? json(body) : undefined);
      await expect(connector.readHistory!(period)).rejects.toMatchObject({ code: "SOCIAL_INSTAGRAM_HISTORY_INCOMPLETE" });
    }
  });

  it("reads per-post insights, falling back to one metric at a time, and followers", async () => {
    const { api, connector } = setup();
    api.handlers.push(listing);
    const stats = await connector.readStats!(period);
    expect(stats.map((s) => s.remoteId)).toEqual(["a", "b"]);
    expect(stats[0]!.metrics).toMatchObject({ views: 1, reach: 2, total_interactions: 7 });
    expect(await connector.readAccountStats!()).toEqual({ takenAt: clock, followers: 42 });

    const fallback = setup();
    fallback.api.handlers.push(listing, (c) => c.path.endsWith("/insights") && c.params.get("metric")!.includes(",") ? json({ error: { code: 100 } }, 400)
      : c.path.endsWith("/insights") && c.params.get("metric") === "views" ? json({ error: { code: 100 } }, 400) : undefined);
    const partial = await fallback.connector.readStats!(period);
    expect(Object.keys(partial[0]!.metrics).sort()).toEqual(["comments", "likes", "reach", "saved", "shares", "total_interactions"]);
  });

  it("does not suppress auth failures in the fallback, and leaves out absent followers", async () => {
    const { api, connector } = setup();
    api.handlers.push(listing, (c) => c.path.endsWith("/insights") ? (c.params.get("metric")!.includes(",") ? json({}, 400) : json({ error: { code: 190 } }, 400)) : undefined);
    await expect(connector.readStats!(period)).rejects.toMatchObject({ code: "SOCIAL_CREDENTIALS_EXPIRED" });
    const bare = setup();
    bare.api.me = { user_id: "u1", account_type: "MEDIA_CREATOR" };
    expect(await bare.connector.readAccountStats!()).toEqual({ takenAt: clock });
  });

  it("health reports expiry, inferred permissions and per-capability problems", async () => {
    const { api, connector } = setup();
    api.handlers.push((c) => c.path === "/u1/insights" ? json({ error: { code: 10 } }, 403) : undefined);
    const report = await connector.health!() as Awaited<ReturnType<NonNullable<Connector["health"]>>> & { permissions: string[] };
    expect(report.expiresAt).toBe(clock + 50 * DAY);
    expect(report.permissions).toEqual(["instagram_business_basic", "instagram_business_content_publish"]);
    expect(report.capabilities.statistics).toEqual({ state: "unavailable", code: "SOCIAL_INSTAGRAM_PERMISSION_MISSING" });
    expect(JSON.stringify(report)).not.toContain(TOKEN);
  });

  it("health: a personal account is unavailable everywhere; a full quota only affects publishing", async () => {
    const personal = setup();
    personal.api.me = { user_id: "u1", account_type: "PERSONAL" };
    const report = await personal.connector.health!();
    for (const capability of ["publishing", "history", "statistics"] as const) {
      expect(report.capabilities[capability]).toEqual({ state: "unavailable", code: "SOCIAL_INSTAGRAM_NOT_PROFESSIONAL" });
    }
    const full = setup();
    full.api.handlers.push((c) => c.path.endsWith("/content_publishing_limit") ? json({ data: [{ quota_usage: 50, config: { quota_total: 50 } }] }) : undefined);
    const quota = await full.connector.health!();
    expect(quota.capabilities.publishing).toEqual({ state: "unavailable", code: "SOCIAL_INSTAGRAM_RATE_LIMITED" });
    expect(quota.capabilities.history?.state).toBe("ready");
  });

  it("health degrades without token metadata or a token store", async () => {
    const noMeta = setup({}, { token_issued_at: undefined });
    expect((await noMeta.connector.health!()).capabilities.publishing).toEqual({ state: "degraded", code: "SOCIAL_INSTAGRAM_TOKEN_METADATA_MISSING" });
    const api = new FakeInstagram();
    const bare = createInstagramFactory({ fetch: api.fetch })({
      account: { id: "ig", network: "instagram", displayName: "I", permittedAgents: [] },
      secrets: { get: (n) => ({ access_token: TOKEN, user_id: "u1", token_expires_at: String(clock + 5 * DAY), token_issued_at: String(clock - DAY * 2) } as Record<string, string>)[n] },
      now: () => clock,
    });
    expect((await bare.health!()).capabilities.history).toEqual({ state: "degraded", code: "SOCIAL_INSTAGRAM_TOKEN_STORE_FAILED" });
  });
});

describe("instagram token refresh", () => {
  it("refreshes close to expiry with ig_refresh_token, keeps the result and uses it afterwards", async () => {
    const { api, vault, connector, values } = setup({}, { token_expires_at: String(clock + 5 * DAY) });
    expect((await connector.renew!()).expiresAt).toBe(clock + 5_184_000_000);
    expect(vault.records.get("ig")!.accessToken).toBe("NEWTOKEN");
    const refresh = api.calls.find((c) => c.path === "/refresh_access_token")!;
    expect(refresh.params.get("grant_type")).toBe("ig_refresh_token");
    expect(refresh.url.startsWith("https://graph.instagram.com/refresh_access_token?")).toBe(true);
    await connector.publish(post("x", [photo(1)]), "k");
    expect(creates(api)[0]!.authorization).toBe("Bearer NEWTOKEN");
    values["access_token"] = "FRESH"; // re-onboarding wins over the stored record
    await connector.publish(post("y", [photo(1)]), "k2");
    expect(creates(api).at(-1)!.authorization).toBe("Bearer FRESH");
  });

  it("does not refresh when far from expiry or younger than 24 hours, and refuses without a store", async () => {
    const far = setup();
    expect((await far.connector.renew!()).expiresAt).toBe(clock + 50 * DAY);
    const young = setup({}, { token_expires_at: String(clock + 5 * DAY), token_issued_at: String(clock - 1000) });
    await young.connector.renew!();
    expect([...far.api.calls, ...young.api.calls]).toHaveLength(0);
    const api = new FakeInstagram();
    const bare = createInstagramFactory({ fetch: api.fetch })({
      account: { id: "ig", network: "instagram", displayName: "I", permittedAgents: [] },
      secrets: { get: (n) => n === "access_token" ? TOKEN : n === "token_expires_at" ? String(clock + DAY) : undefined }, now: () => clock });
    await expect(bare.renew!()).rejects.toMatchObject({ code: "SOCIAL_INSTAGRAM_TOKEN_STORE_FAILED" });
    expect(api.calls).toHaveLength(0);
  });

  it("maps refresh failures and invalid lifetimes", async () => {
    for (const answer of [json({ error: { code: 100 } }, 400), json({ access_token: "NEW", expires_in: 61 * 86400 }), json({ access_token: "", expires_in: 100 })]) {
      const { api, vault, connector } = setup({}, { token_expires_at: String(clock + DAY) });
      api.handlers.push((c) => c.path === "/refresh_access_token" ? answer : undefined);
      await expect(connector.renew!()).rejects.toMatchObject({ code: "SOCIAL_INSTAGRAM_REFRESH_FAILED" });
      expect(vault.records.size).toBe(0);
    }
  });

  it("file vault keeps its own instagram file, mode 0600, and refuses a directory inside the workspace", async () => {
    const dir = await scratchDir();
    const vault = new InstagramFileTokenVault(join(dir, "data"));
    await vault.write("ig", { accessToken: "T", expiresAt: 2, refreshedAt: 1, baseHash: hashToken("T") });
    expect(((await stat(join(dir, "data", "instagram-ig.token.json"))).mode & 0o777)).toBe(0o600);
    expect(await vault.read("ig")).toMatchObject({ accessToken: "T" });
    await expect(stat(join(dir, "data", "threads-ig.token.json"))).rejects.toThrow();
    expect(() => new InstagramFileTokenVault(join(dir, "data"), dir)).toThrowError("SOCIAL_INSTAGRAM_TOKEN_STORE_FAILED");
    await expect(vault.read("Bad Id")).rejects.toMatchObject({ code: "SOCIAL_INSTAGRAM_TOKEN_STORE_FAILED" });
  });

  it("fails closed on an unreadable vault", async () => {
    const broken = setup({ vault: { read: async () => { throw new Error(TOKEN); }, write: async () => undefined } });
    expect(await broken.connector.publish(post("x", [photo(1)]), "k")).toEqual({ status: "rejected", code: "SOCIAL_INSTAGRAM_TOKEN_STORE_FAILED" });
    expect(broken.api.calls).toHaveLength(0);
  });
});

describe("instagram factory", () => {
  it("is built in, with host waits, deadlines and the token directory", async () => {
    const api = new FakeInstagram();
    vi.stubGlobal("fetch", api.fetch);
    const waits: number[] = [];
    let deadlines = 0;
    let cancelled = 0;
    const { networks } = createBuiltinRegistries(await scratchDir(), {
      waitUntil: async (at) => { waits.push(at); },
      deadline: () => { deadlines++; return { signal: new AbortController().signal, cancel: () => { cancelled++; } }; },
    });
    expect(networks.networks()).toContain("instagram");
    const values: Record<string, string> = { access_token: TOKEN, user_id: "u1", token_expires_at: String(clock + 50 * DAY), token_issued_at: String(clock - 10 * DAY) };
    const connector = networks.get("instagram")!({
      account: { id: "ig", network: "instagram", displayName: "I", permittedAgents: [] }, secrets: { get: (name) => values[name] }, now: () => clock,
    });
    api.statusSequence["c1"] = ["IN_PROGRESS", "FINISHED"];
    expect((await connector.publish(post("p", [photo(1, { url: "https://media.example/1" })]), "k")).status).toBe("published");
    expect(waits).toEqual([clock + 60_000]);
    expect(deadlines).toBe(api.calls.length);
    expect(cancelled).toBe(deadlines);
  });

  it("throws SOCIAL_CREDENTIALS_MISSING without a token and registers as instagram", () => {
    const registry = new NetworkRegistry();
    register(registry);
    expect(registry.networks()).toEqual(["instagram"]);
    expect(() => registry.get("instagram")!({ account: { id: "ig", network: "instagram", displayName: "I", permittedAgents: [] }, secrets: { get: () => undefined }, now: () => 0 }))
      .toThrowError("SOCIAL_CREDENTIALS_MISSING");
  });
});
