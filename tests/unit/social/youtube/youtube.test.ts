import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createYouTubeFactory, isoSeconds } from "../../../../src/modules/social/connectors/youtube/index.js";
import { plainDeadline, putRange } from "../../../../src/modules/social/connectors/upload.js";
import { checkPost } from "../../../../src/modules/social/core/check.js";
import { connectorContract } from "../support/connector-contract.js";
import { json, recorder, videoPost, type Reply, type Seen } from "../support/video.js";

const SESSION = "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=1";
const REFRESH = "SECRET-REFRESH";
const ACCESS = "SECRET-ACCESS";
const range = (n: number) => new Response(null, { status: 308, headers: n < 0 ? {} : { range: `bytes=0-${n}` } });

function setup(uploads: Reply[] = [], options: Record<string, unknown> = {}, overrides: (seen: Seen) => Reply | undefined = () => undefined) {
  let clock = 1_800_000_000_000;
  const net = recorder((seen) => {
    const special = overrides(seen);
    if (special !== undefined) return special;
    if (seen.url === "https://oauth2.googleapis.com/token") return json({ access_token: ACCESS, expires_in: 3600 });
    if (seen.url.includes("/channels?")) return json({ items: [{ id: "UC1", contentDetails: { relatedPlaylists: { uploads: "UU1" } }, statistics: { subscriberCount: "120" } }] });
    if (seen.method === "POST" && seen.url.includes("uploadType=resumable")) return json({}, 200, { location: SESSION });
    if (seen.url === SESSION) return uploads.shift() ?? json({ id: "vid1" }, 201);
    if (seen.url.includes("/videos?part=status")) return json({ items: [{ status: { uploadStatus: "processed" } }] });
    throw new Error(`unexpected ${seen.url}`);
  });
  const secrets: Record<string, string> = { youtube_refresh_token: REFRESH, client_id: "id", client_secret: "cs", channel_id: "UC1", refresh_expires_at: "0" };
  const factory = createYouTubeFactory({ fetch: net.fetch, waitUntil: async (at) => { clock = Math.max(clock, at); }, deadline: plainDeadline });
  const make = () => factory({ account: { id: "yt", network: "youtube", displayName: "Y", permittedAgents: [], options }, secrets: { get: (name) => secrets[name] }, now: () => clock });
  return { ...net, make, connector: make(), puts: () => net.calls.filter((call) => call.url === SESSION) };
}
const titled = (content = "0123456789") => videoPost(content, { title: "Назва" });

connectorContract("youtube", () => setup().connector, { secretValues: [REFRESH, ACCESS], textOnlyViolations: ["SOCIAL_YOUTUBE_VIDEO_REQUIRED"], titled: true });

describe("youtube checks", () => {
  it("needs a title and one video, and refuses angle brackets", () => {
    const { connector } = setup();
    expect(checkPost(titled(), connector)).toEqual([]);
    expect(checkPost(videoPost("x"), connector).map((v) => v.code)).toEqual(["SOCIAL_TITLE_MISSING"]);
    expect(checkPost(videoPost("x", { title: "x".repeat(101) }), connector).map((v) => v.code)).toEqual(["SOCIAL_TITLE_TOO_LONG"]);
    expect(checkPost(videoPost("x", { title: "a <b>" }), connector).map((v) => v.code)).toEqual(["SOCIAL_YOUTUBE_ANGLE_BRACKETS"]);
  });
  it("takes long videos too: only YouTube decides what is a Short", () => {
    expect(checkPost(videoPost("x", { title: "t" }, 7_200), setup().connector)).toEqual([]);
  });
});

describe("youtube publishing", () => {
  it("uploads the file with its title, description and the account's options", async () => {
    const { connector, calls, puts } = setup([], { privacy: "unlisted", madeForKids: false, categoryId: "28" });
    expect(await connector.publish(titled(), "k")).toEqual({ status: "published", remoteId: "vid1", url: "https://youtu.be/vid1" });
    const start = calls.find((call) => call.url.includes("uploadType=resumable"))!;
    expect(JSON.parse(start.body)).toEqual({ snippet: { title: "Назва", description: "Опис", categoryId: "28" }, status: { privacyStatus: "unlisted", selfDeclaredMadeForKids: false } });
    expect(start.headers).toMatchObject({ "x-upload-content-length": "10", "x-upload-content-type": "video/mp4" });
    expect(puts()).toMatchObject([{ body: "0123456789", headers: { "content-range": "bytes 0-9/10", "content-length": "10" } }]);
    expect(calls.every((call) => !call.url.includes(ACCESS) && !call.url.includes(REFRESH))).toBe(true);
  });

  it("does not declare the audience unless the owner did", async () => {
    const { connector, calls } = setup();
    await connector.publish(titled(), "k");
    expect(JSON.parse(calls.find((call) => call.url.includes("uploadType=resumable"))!.body).status).toEqual({ privacyStatus: "public" });
  });

  it("after a lost connection asks what arrived and sends only the rest", async () => {
    const { connector, puts } = setup(["drop", range(3)]);
    expect(await connector.publish(titled(), "k")).toMatchObject({ status: "published" });
    expect(puts().map((put) => [put.headers["content-range"], put.body])).toEqual([["bytes 0-9/10", "0123456789"], ["bytes */10", ""], ["bytes 4-9/10", "456789"]]);
  });

  it("finds a video whose final answer was lost without sending it again", async () => {
    const { connector, puts } = setup(["drop", "drop", json({ id: "vid1" }, 200)]);
    expect(await connector.publish(titled(), "k")).toMatchObject({ status: "published", remoteId: "vid1" });
    expect(puts().filter((put) => put.body !== "")).toHaveLength(1);
  });

  it("with every byte there but no video yet, waits for the answer and never uploads twice", async () => {
    const { connector, puts } = setup(["drop", range(9), json({ id: "vid1" }, 201)]);
    expect(await connector.publish(titled(), "k")).toMatchObject({ status: "published" });
    expect(puts().filter((put) => put.body !== "")).toHaveLength(1);
  });

  it("is unknown when no answer ever comes, and when the session is gone after the last byte", async () => {
    expect(await setup(Array<Reply>(20).fill("drop")).connector.publish(titled(), "k")).toMatchObject({ status: "unknown" });
    expect(await setup(["drop", json({}, 404)]).connector.publish(titled(), "k")).toMatchObject({ status: "unknown" });
  });

  it("is rejected when YouTube refuses the upload, stalls, or refuses the video while processing", async () => {
    const quota = { error: { errors: [{ reason: "quotaExceeded" }] } };
    expect(await setup([], {}, (seen) => seen.url.includes("uploadType=") ? json(quota, 403) : undefined).connector.publish(titled(), "k")).toEqual({ status: "rejected", code: "SOCIAL_YOUTUBE_RATE_LIMITED" });
    expect(await setup(Array.from({ length: 20 }, () => range(-1))).connector.publish(titled(), "k")).toEqual({ status: "rejected", code: "SOCIAL_YOUTUBE_UPLOAD_FAILED" });
    expect(await setup([], {}, (seen) => seen.url.includes("part=status") ? json({ items: [{ status: { uploadStatus: "rejected" } }] }) : undefined)
      .connector.publish(titled(), "k")).toEqual({ status: "rejected", code: "SOCIAL_YOUTUBE_PROCESSING_FAILED" });
  });

  it("uploads nothing to another channel or to a session address that is not Google's", async () => {
    const other = setup([], {}, (seen) => seen.url.includes("/channels?") ? json({ items: [{ id: "UC2" }] }) : undefined);
    expect(await other.connector.publish(titled(), "k")).toEqual({ status: "rejected", code: "SOCIAL_YOUTUBE_ACCOUNT_MISMATCH" });
    const evil = setup([], {}, (seen) => seen.url.includes("uploadType=") ? json({}, 200, { location: "https://evil.example/u" }) : undefined);
    expect(await evil.connector.publish(titled(), "k")).toMatchObject({ status: "rejected" });
    expect(evil.calls.some((call) => call.url.includes("evil"))).toBe(false);
  });

  it("reuses the access token between connectors and names an ended access", async () => {
    const { make, calls } = setup();
    await make().health!();
    await make().health!();
    expect(calls.filter((call) => call.url.endsWith("/token"))).toHaveLength(1);
    const ended = await setup([], {}, (seen) => seen.url.endsWith("/token") ? json({ error: "invalid_grant" }, 400) : undefined).connector.health!();
    expect(ended.capabilities.publishing).toEqual({ state: "unavailable", code: "SOCIAL_CREDENTIALS_EXPIRED" });
  });

  it("refuses wrong account options", () => {
    expect(() => setup([], { privacy: "everyone" })).toThrow("SOCIAL_YOUTUBE_OPTIONS_INVALID");
  });
});

describe("youtube history", () => {
  it("reads every page, keeps the period and leaves hidden figures out", async () => {
    const at = (day: number) => `2026-12-${String(day).padStart(2, "0")}T10:00:00Z`;
    const { connector } = setup([], {}, (seen) => {
      if (seen.url.includes("/playlistItems?")) return seen.url.includes("pageToken=p2") ? json({ items: [{ contentDetails: { videoId: "b", videoPublishedAt: at(5) } }] })
        : json({ nextPageToken: "p2", items: [{ contentDetails: { videoId: "a", videoPublishedAt: at(1) } }] });
      if (seen.url.includes("/videos?")) return json({ items: [{ id: "b", snippet: { title: "T", description: "D", publishedAt: at(5) }, contentDetails: { duration: "PT1M2S" }, statistics: { viewCount: "10" } }] });
      return undefined;
    });
    const period = { from: Date.parse(at(4)), to: Date.parse(at(6)) };
    expect(await connector.readHistory!(period)).toEqual([{ remoteId: "b", publishedAt: Date.parse(at(5)), url: "https://youtu.be/b", text: "T\n\nD", media: [{ kind: "video", durationSeconds: 62 }] }]);
    expect((await connector.readStats!(period))[0]).toMatchObject({ remoteId: "b", metrics: { views: 10 } });
    expect((await connector.readAccountStats!()).followers).toBe(120);
    expect([isoSeconds("PT1H"), isoSeconds("P1DT1S"), isoSeconds("x")]).toEqual([3600, 86401, undefined]);
  });
});

describe("putRange over real HTTP", () => {
  it("streams the range with its length and returns a 308 instead of following it", async () => {
    let got = { body: "", length: "" };
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (part) => { body += String(part); }).on("end", () => {
        got = { body, length: request.headers["content-length"] ?? "" };
        response.writeHead(308, { range: "bytes=0-5" }).end();
      });
    });
    await new Promise<void>((ready) => { server.listen(0, "127.0.0.1", ready); });
    try {
      const answer = await putRange({ fetch: (url, init) => fetch(url, init), url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, path: titled().media[0]!.path,
        start: 2, end: 5, headers: {}, timeoutMs: 5_000, deadline: plainDeadline });
      expect(answer?.status).toBe(308);
      expect(answer?.headers.get("range")).toBe("bytes=0-5");
      expect(got).toEqual({ body: "2345", length: "4" });
    } finally { server.close(); }
  });
});
