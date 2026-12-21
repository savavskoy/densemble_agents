import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { escapeCommentary } from "../../../../src/modules/social/connectors/linkedin/index.js";
import type { PublishablePost } from "../../../../src/modules/social/model/types.js";
import { readFileSync } from "node:fs";
import { NOW, PERSON, TOKEN, fakeFetch, jsonRes, make, tmpDir, type Handler } from "./helpers.js";
import { failureLog } from "../../../../src/modules/social/connectors/builtin.js";
import type { HttpFailure } from "../../../../src/modules/social/connectors/linkedin/index.js";
import { createLinkedInFactory } from "../../../../src/modules/social/connectors/linkedin/index.js";

const post = (over: Partial<PublishablePost> = {}): PublishablePost => ({ text: "Hello #tag @x", formats: [], links: [], media: [], ...over });
const okPost: Handler = (c) => (c.url.endsWith("/rest/posts") && c.method === "POST" ? jsonRes(201, {}, { "x-restli-id": "urn:li:share:99" }) : undefined);
const readyImage: Handler = (c) => c.url.includes("/rest/images/") ? jsonRes(200, { status: "AVAILABLE" }) : undefined;

describe("linkedin publish", () => {
  it("publishes text with the documented headers, escaped text and the person as author", async () => {
    const { fetch, calls } = fakeFetch([okPost]);
    const out = await make({ fetch }).publish(post(), "k");
    expect(out).toEqual({ status: "published", remoteId: "urn:li:share:99", url: "https://www.linkedin.com/feed/update/urn:li:share:99/" });
    const call = calls[0]!;
    expect(call.headers["Linkedin-Version"]).toBe("202611");
    expect(call.headers["X-Restli-Protocol-Version"]).toBe("2.0.0");
    const body = JSON.parse(call.body) as Record<string, unknown>;
    expect(body["author"]).toBe(`urn:li:person:${PERSON}`);
    expect(body["commentary"]).toBe("Hello #tag \\@x");
    expect(body["lifecycleState"]).toBe("PUBLISHED");
    expect(body["content"]).toBeUndefined();
  });

  it("escapes reserved characters but keeps hashtags", () => {
    expect(escapeCommentary("a_b (c) {d} # x #ok")).toBe("a\\_b \\(c\\) \\{d\\} \\# x #ok");
  });

  it("uploads one photo and posts it as media with alt text; uses the upload url as given", async () => {
    const dir = tmpDir(); const path = join(dir, "a.jpg"); writeFileSync(path, "img");
    const { fetch, calls } = fakeFetch([
      (c) => (c.url.includes("/rest/images?action=initializeUpload") ? jsonRes(200, { value: { uploadUrl: "https://www.linkedin.com/dms-uploads/x", image: "urn:li:image:A" } }) : undefined),
      (c) => (c.method === "PUT" ? new Response("", { status: 201 }) : undefined), readyImage, okPost]);
    const out = await make({ fetch }).publish(post({ media: [{ kind: "photo", path, mimeType: "image/jpeg", bytes: 3, alt: "alt" }] }), "k");
    expect(out.status).toBe("published");
    expect(JSON.parse(calls[0]!.body)).toEqual({ initializeUploadRequest: { owner: `urn:li:person:${PERSON}` } });
    expect(JSON.parse(calls.at(-1)!.body).content).toEqual({ media: { id: "urn:li:image:A", altText: "alt" } });
    expect(calls.find((c) => c.url.includes("/rest/images/"))!.headers["Linkedin-Version"]).toBe("202611");
  });

  it("uploads a single PNG the same way", async () => {
    const path = join(tmpDir(), "a.png"); writeFileSync(path, "png");
    const { fetch, calls } = fakeFetch([
      (c) => (c.url.includes("initializeUpload") ? jsonRes(200, { value: { uploadUrl: "https://www.linkedin.com/u", image: "urn:li:image:P" } }) : undefined),
      (c) => (c.method === "PUT" ? new Response("", { status: 201 }) : undefined), readyImage, okPost]);
    const out = await make({ fetch }).publish(post({ media: [{ kind: "photo", path, mimeType: "image/png", bytes: 3 }] }), "k");
    expect(out.status).toBe("published");
    expect(calls.find((c) => c.method === "PUT")!.body).toBe("[binary 3]");
    expect(JSON.parse(calls.at(-1)!.body).content).toEqual({ media: { id: "urn:li:image:P" } });
  });

  it("posts several photos as multiImage in order", async () => {
    const dir = tmpDir(); const items = ["a", "b"].map((n) => { const path = join(dir, `${n}.png`); writeFileSync(path, n); return { kind: "photo" as const, path, mimeType: "image/png", bytes: 1 }; });
    let n = 0;
    const { fetch, calls } = fakeFetch([
      (c) => (c.url.includes("initializeUpload") ? jsonRes(200, { value: { uploadUrl: "https://www.linkedin.com/u", image: `urn:li:image:${++n}` } }) : undefined),
      (c) => (c.method === "PUT" ? new Response("", { status: 201 }) : undefined), readyImage, okPost]);
    expect((await make({ fetch }).publish(post({ media: items }), "k")).status).toBe("published");
    expect(JSON.parse(calls.at(-1)!.body).content).toEqual({ multiImage: { images: [{ id: "urn:li:image:1" }, { id: "urn:li:image:2" }] } });
  });

  it("posts mixed JPEG, PNG and GIF photos, waiting for each with a versioned request", async () => {
    const dir = tmpDir();
    const items = [["a.jpg", "image/jpeg"], ["b.png", "image/png"], ["c.gif", "image/gif"]].map(([name, mimeType]) => {
      const path = join(dir, name!); writeFileSync(path, name!); return { kind: "photo" as const, path, mimeType: mimeType!, bytes: 5 };
    });
    let n = 0;
    const { fetch, calls } = fakeFetch([
      (c) => (c.url.includes("initializeUpload") ? jsonRes(200, { value: { uploadUrl: "https://www.linkedin.com/u", image: `urn:li:image:${++n}` } }) : undefined),
      (c) => (c.method === "PUT" ? new Response("", { status: 201 }) : undefined), readyImage, okPost]);
    expect((await make({ fetch }).publish(post({ media: items }), "k")).status).toBe("published");
    const polls = calls.filter((c) => c.url.includes("/rest/images/"));
    expect(polls.map((c) => decodeURIComponent(c.url.split("/rest/images/")[1]!))).toEqual(["urn:li:image:1", "urn:li:image:2", "urn:li:image:3"]);
    expect(polls.every((c) => c.headers["Linkedin-Version"] === "202611")).toBe(true);
    expect(JSON.parse(calls.at(-1)!.body).content).toEqual({ multiImage: { images: [1, 2, 3].map((i) => ({ id: `urn:li:image:${i}` })) } });
  });

  it("reports each failed answer with its step, status and redacted body, never the token", async () => {
    const path = join(tmpDir(), "a.jpg"); writeFileSync(path, "img");
    const failures: [string, HttpFailure][] = [];
    const body = { message: `bad ${TOKEN}`, header: `Bearer ${TOKEN}x`, link: "https://www.linkedin.com/dms-uploads/x?sig=SECRET&exp=1" };
    const { fetch } = fakeFetch([(c) => (c.url.includes("initializeUpload") ? jsonRes(422, body) : undefined)]);
    const out = await make({ fetch, httpFailure: (account, failure) => { failures.push([account, failure]); } })
      .publish(post({ media: [{ kind: "photo", path, mimeType: "image/jpeg", bytes: 3 }] }), "k");
    expect(out).toEqual({ status: "rejected", code: "LINKEDIN_UPLOAD_FAILED" });
    expect(failures).toHaveLength(1);
    const [account, failure] = failures[0]!;
    expect(account).toBe("li");
    expect(failure.step).toBe("POST /rest/images?action=initializeUpload");
    expect(failure.status).toBe(422);
    expect(failure.body).toContain("bad <token>");
    expect(failure.body).toContain("https://www.linkedin.com/dms-uploads/x?<query>");
    expect(failure.body).not.toContain(TOKEN);
    expect(failure.body).not.toContain("SECRET");
  });

  it("names the upload step without its signed url and survives a throwing reporter", async () => {
    const path = join(tmpDir(), "a.jpg"); writeFileSync(path, "img");
    const steps: string[] = [];
    const { fetch } = fakeFetch([
      (c) => (c.url.includes("initializeUpload") ? jsonRes(200, { value: { uploadUrl: "https://www.linkedin.com/dms-uploads/abc?sig=1", image: "urn:li:image:A" } }) : undefined),
      (c) => (c.method === "PUT" ? new Response("nope", { status: 400 }) : undefined)]);
    const out = await make({ fetch, httpFailure: (_a, f) => { steps.push(f.step); throw new Error("disk full"); } })
      .publish(post({ media: [{ kind: "photo", path, mimeType: "image/jpeg", bytes: 3 }] }), "k");
    expect(out).toEqual({ status: "rejected", code: "LINKEDIN_UPLOAD_FAILED" });
    expect(steps).toEqual(["PUT upload"]);
  });

  it("appends failures as JSON lines to the local log and tells the host only a fixed code", () => {
    const file = join(tmpDir(), "logs", "linkedin-errors.log");
    const codes: string[] = [];
    const log = failureLog(file, (code) => { codes.push(code); });
    log("linkedin-main", { step: "GET /rest/images/x", status: 400, body: "{\"code\":\"VERSION_MISSING\"}" });
    log("linkedin-main", { step: "POST /rest/posts", status: 422, body: "{}" });
    const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ account: "linkedin-main", step: "GET /rest/images/x", status: 400, body: "{\"code\":\"VERSION_MISSING\"}" });
    expect(typeof lines[0]!["time"]).toBe("string");
    expect(codes).toEqual(["LINKEDIN_HTTP_ERROR", "LINKEDIN_HTTP_ERROR"]);
  });

  it("refuses an upload url outside linkedin.com and never sends the token there", async () => {
    const dir = tmpDir(); const path = join(dir, "a.jpg"); writeFileSync(path, "img");
    const { fetch, calls } = fakeFetch([(c) => (c.url.includes("initializeUpload") ? jsonRes(200, { value: { uploadUrl: "https://evil.example/u", image: "urn:li:image:A" } }) : undefined), okPost]);
    const out = await make({ fetch }).publish(post({ media: [{ kind: "photo", path, mimeType: "image/jpeg", bytes: 3 }] }), "k");
    expect(out).toEqual({ status: "rejected", code: "LINKEDIN_UPLOAD_URL_UNTRUSTED" });
    expect(calls.some((c) => c.url.includes("evil"))).toBe(false);
    expect(calls.some((c) => c.url.endsWith("/rest/posts"))).toBe(false);
  });

  describe("video", () => {
    const videoFile = (bytes: number): string => { const path = join(tmpDir(), "v.mp4"); writeFileSync(path, Buffer.alloc(bytes, 7)); return path; };
    const item = (path: string, bytes: number) => ({ kind: "video" as const, path, mimeType: "video/mp4", bytes });
    const init = (size: number): Handler => (c) => (c.url.includes("videos?action=initializeUpload")
      ? jsonRes(200, { value: { video: "urn:li:video:V", uploadToken: "", uploadInstructions: size > 4_194_304
        ? [{ firstByte: 0, lastByte: 4_194_303, uploadUrl: "https://www.linkedin.com/p1" }, { firstByte: 4_194_304, lastByte: size - 1, uploadUrl: "https://www.linkedin.com/p2" }]
        : [{ firstByte: 0, lastByte: size - 1, uploadUrl: "https://www.linkedin.com/p1" }] } }) : undefined);
    const put: Handler = (c) => (c.method === "PUT" ? new Response("", { status: 200, headers: { etag: `"etag-${c.url.slice(-2)}"` } }) : undefined);
    const finalize: Handler = (c) => (c.url.includes("finalizeUpload") ? jsonRes(200, {}) : undefined);

    it("uploads in 4 MB parts, finalizes with the etags in order, polls until AVAILABLE, then posts", async () => {
      const size = 5_000_000; let polls = 0;
      const { fetch, calls } = fakeFetch([init(size), put, finalize,
        (c) => (c.url.includes("/rest/videos/") ? jsonRes(200, { status: ++polls < 3 ? "PROCESSING" : "AVAILABLE" }) : undefined), okPost]);
      const out = await make({ fetch }).publish(post({ media: [item(videoFile(size), size)] }), "k");
      expect(out.status).toBe("published");
      expect(polls).toBe(3);
      const fin = calls.find((c) => c.url.includes("finalizeUpload"))!;
      expect(JSON.parse(fin.body).finalizeUploadRequest.uploadedPartIds).toEqual(["etag-p1", "etag-p2"]);
      expect(JSON.parse(calls.at(-1)!.body).content).toEqual({ media: { id: "urn:li:video:V" } });
      expect(calls.filter((c) => c.method === "PUT").every((c) => c.headers["Authorization"] === undefined)).toBe(true);
    });

    it("rejects when processing fails or never finishes, without creating the post", async () => {
      for (const [status, code] of [["PROCESSING_FAILED", "LINKEDIN_VIDEO_PROCESSING_FAILED"], ["PROCESSING", "LINKEDIN_VIDEO_PROCESSING_TIMEOUT"]] as const) {
        const { fetch, calls } = fakeFetch([init(1000), put, finalize, (c) => (c.url.includes("/rest/videos/") ? jsonRes(200, { status }) : undefined), okPost]);
        const out = await make({ fetch }).publish(post({ media: [item(videoFile(1000), 1000)] }), "k");
        expect(out).toEqual({ status: "rejected", code });
        expect(calls.some((c) => c.url.endsWith("/rest/posts"))).toBe(false);
      }
    });

    it("never creates a post when asset readiness cannot be verified", async () => {
      for (const [status, code] of [[403, "LINKEDIN_ACCESS_DENIED"], [404, "LINKEDIN_VIDEO_PROCESSING_TIMEOUT"]] as const) {
        const { fetch, calls } = fakeFetch([init(1000), put, finalize, (c) => (c.url.includes("/rest/videos/") ? jsonRes(status, {}) : undefined), okPost]);
        expect(await make({ fetch }).publish(post({ media: [item(videoFile(1000), 1000)] }), "k")).toEqual({ status: "rejected", code });
        expect(calls.some((c) => c.url.endsWith("/rest/posts"))).toBe(false);
      }
    });

    it("a lost connection during upload is a definite rejection (nothing posted)", async () => {
      const { fetch } = fakeFetch([init(1000), () => { throw new Error("socket"); }]);
      const out = await make({ fetch: (u, i) => (i.method === "PUT" ? Promise.reject(new Error("x")) : fetch(u, i)) }).publish(post({ media: [item(videoFile(1000), 1000)] }), "k");
      expect(out).toEqual({ status: "rejected", code: "SOCIAL_NETWORK_UNREACHABLE" });
    });
  });

  describe("outcome mapping", () => {
    const run = async (h: Handler) => make({ fetch: fakeFetch([h]).fetch }).publish(post(), "k");
    it("network error after sending the post is unknown", async () => {
      expect(await make({ fetch: () => Promise.reject(new Error("reset")) }).publish(post(), "k")).toEqual({ status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" });
    });
    it("5xx, 409 and a 201 without a readable id are unknown", async () => {
      for (const status of [500, 502, 503, 409]) expect((await run(() => jsonRes(status, {}))).status).toBe("unknown");
      expect((await run(() => jsonRes(201, {}))).status).toBe("unknown");
    });
    it("does not claim a pending post is published or repeat its creation", async () => {
      const { fetch, calls } = fakeFetch([() => jsonRes(201, { lifecycleState: "PUBLISH_REQUESTED" }, { "x-restli-id": "urn:li:share:99" })]);
      const c = make({ fetch });
      expect(await c.publish(post(), "pending")).toEqual({ status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" });
      await c.publish(post(), "pending");
      expect(calls).toHaveLength(1);
    });
    it("definite client errors are rejected with fixed codes", async () => {
      expect(await run(() => jsonRes(401, {}))).toEqual({ status: "rejected", code: "SOCIAL_CREDENTIALS_EXPIRED" });
      expect(await run(() => jsonRes(403, {}))).toEqual({ status: "rejected", code: "LINKEDIN_ACCESS_DENIED" });
      expect(await run(() => jsonRes(429, {}))).toEqual({ status: "rejected", code: "LINKEDIN_RATE_LIMITED" });
      expect(await run(() => jsonRes(422, {}))).toEqual({ status: "rejected", code: "SOCIAL_PUBLISH_REJECTED" });
      expect(await run(() => jsonRes(400, { code: "FIELD_LENGTH_TOO_LONG" }))).toEqual({ status: "rejected", code: "SOCIAL_TEXT_TOO_LONG" });
    });
    it("never resends for a repeated key, even after an unknown outcome", async () => {
      const f = fakeFetch([() => jsonRes(500, {})]);
      const connector = make({ fetch: f.fetch });
      const first = await connector.publish(post(), "same");
      expect(await connector.publish(post(), "same")).toEqual(first);
      expect(f.calls).toHaveLength(1);
    });
    it("does not call the network with an expired token", async () => {
      const f = fakeFetch([okPost]);
      const out = await make({ fetch: f.fetch }, { expires_at: String(NOW - 1) }).publish(post(), "k");
      expect(out).toEqual({ status: "rejected", code: "SOCIAL_CREDENTIALS_EXPIRED" });
      expect(f.calls).toHaveLength(0);
    });
    it("never leaks the token in outcomes", async () => {
      const results = [await run(() => jsonRes(401, { message: TOKEN })), await run(() => jsonRes(500, { message: TOKEN }))];
      expect(JSON.stringify(results)).not.toContain(TOKEN);
    });
  });

  it("flags short videos and drops formatting with notes", () => {
    const c = make({ fetch: fakeFetch([]).fetch });
    expect(c.validate({ text: "", formats: [], links: [], media: [{ kind: "video", path: "/v", mimeType: "video/mp4", bytes: 10 }] }).map((v) => v.code)).toEqual(["LINKEDIN_VIDEO_TOO_SHORT"]);
    const r = c.render({ text: "x", formats: [{ start: 0, end: 1, type: "bold" }], links: [], media: [] });
    expect(r.formats).toEqual([]); expect(r.notes.length).toBeGreaterThan(0);
  });

  it("waits for images and fails closed on processing failure without leaking the response", async () => {
    const path = join(tmpDir(), "a.jpg"); writeFileSync(path, "img");
    for (const status of ["PROCESSING_FAILED", "PROCESSING"]) {
      const { fetch, calls } = fakeFetch([
        (c) => c.url.includes("initializeUpload") ? jsonRes(200, { value: { uploadUrl: "https://www.linkedin.com/u", image: "urn:li:image:A" } }) : undefined,
        (c) => c.method === "PUT" ? jsonRes(200, {}) : undefined,
        (c) => c.url.includes("/rest/images/") ? jsonRes(200, { status, processingFailureReason: TOKEN }) : undefined, okPost,
      ]);
      const out = await make({ fetch }).publish(post({ media: [{ kind: "photo", path, mimeType: "image/jpeg", bytes: 3 }] }), status);
      expect(out).toEqual({ status: "rejected", code: status === "PROCESSING_FAILED" ? "LINKEDIN_IMAGE_PROCESSING_FAILED" : "LINKEDIN_IMAGE_PROCESSING_TIMEOUT" });
      expect(calls.some((c) => c.url.endsWith("/rest/posts"))).toBe(false);
      expect(JSON.stringify(out)).not.toContain(TOKEN);
    }
  });

  it("forbids HTTP redirects and cancels host-owned request deadlines", async () => {
    let cancelled = 0;
    const signal = new AbortController().signal;
    const c = make({
      deadline: () => ({ signal, cancel: () => { cancelled++; } }),
      fetch: async (_url, init) => {
        expect(init.redirect).toBe("error"); expect(init.signal).toBe(signal);
        throw new Error(TOKEN);
      },
    });

    expect((await c.publish(post(), "x")).status).toBe("unknown");
    expect(cancelled).toBe(1);
  });

  it("does not create a post after uploads outlive the host publication budget", async () => {
      let clock = NOW;
      const spy = vi.spyOn(Date, "now").mockImplementation(() => clock);
      try {
        const path = join(tmpDir(), "a.jpg"); writeFileSync(path, "img");
        const { fetch, calls } = fakeFetch([
          (c) => c.url.includes("initializeUpload") ? jsonRes(200, { value: { uploadUrl: "https://www.linkedin.com/u", image: "urn:li:image:A" } }) : undefined,
          (c) => c.method === "PUT" ? jsonRes(200, {}) : undefined,
          (c) => {
            if (!c.url.includes("/rest/images/")) return undefined;
            clock += 900_000;
            return jsonRes(200, { status: "AVAILABLE" });
          }, okPost,
        ]);
        expect((await make({ fetch }).publish(post({ media: [{ kind: "photo", path, mimeType: "image/jpeg", bytes: 3 }] }), "late")).status).toBe("rejected");
        expect(calls.some((c) => c.url.endsWith("/rest/posts"))).toBe(false);
      } finally { spy.mockRestore(); }
  });

  it("requires access token and person id for publishing, not offline exports", async () => {
    const factory = createLinkedInFactory();
    const env = (secrets: Record<string, string>) => ({ account: { id: "li", network: "linkedin", displayName: "x", permittedAgents: [] }, secrets: { get: (n: string) => secrets[n] }, now: () => NOW });
    for (const secrets of [{ access_token: "t" }, { person_id: "p" }]) {
      const c = factory(env(secrets));
      expect(await c.publish(post(), "key")).toEqual({ status: "rejected", code: "SOCIAL_CREDENTIALS_MISSING" });
      expect((await c.health!()).capabilities.publishing?.code).toBe("SOCIAL_CREDENTIALS_MISSING");
    }
  });
});

describe("linkedin health", () => {
  const health = async (secrets: Record<string, string>, h: Handler | undefined) => make({ fetch: fakeFetch(h === undefined ? [] : [h]).fetch }, secrets).health!();
  it("reports expiresAt and ready when userinfo matches the stored person", async () => {
    const r = await health({}, (c) => (c.url.endsWith("/v2/userinfo") ? jsonRes(200, { sub: PERSON }) : undefined));
    expect(r.expiresAt).toBe(NOW + 30 * 86_400_000);
    expect(r.capabilities.publishing).toEqual({ state: "ready", code: "SOCIAL_READY" });
    expect(r.capabilities.history?.code).toBe("LINKEDIN_EXPORT_NOT_IMPORTED");
  });
  it("maps 401, wrong person and network failure", async () => {
    expect((await health({}, () => jsonRes(401, {}))).capabilities.publishing).toEqual({ state: "unavailable", code: "SOCIAL_CREDENTIALS_EXPIRED" });
    expect((await health({}, () => jsonRes(200, { sub: "other" }))).capabilities.publishing?.code).toBe("LINKEDIN_PERSON_MISMATCH");
    expect((await health({}, () => { throw new Error("x"); })).capabilities.publishing?.code).toBe("SOCIAL_NETWORK_UNREACHABLE");
  });
  it("is unavailable without a network call once expired; no renew method", async () => {
    const connector = make({ fetch: fakeFetch([]).fetch }, { expires_at: String(NOW) });
    expect((await connector.health!()).capabilities.publishing?.code).toBe("SOCIAL_CREDENTIALS_EXPIRED");
    expect(connector.renew).toBeUndefined();
  });
  it("warns exactly seven days before token expiry", async () => {
    const r = await health({ expires_at: String(NOW + 7 * 86_400_000) }, () => jsonRes(200, { sub: PERSON }));
    expect(r.capabilities.publishing).toEqual({ state: "degraded", code: "SOCIAL_CREDENTIALS_EXPIRING" });
    expect(r.expiresAt).toBe(NOW + 7 * 86_400_000);
  });
  it("reports missing expiry metadata rather than silently losing warning coverage", async () => {
    expect((await health({ expires_at: "" }, () => jsonRes(200, { sub: PERSON }))).capabilities.publishing?.code).toBe("LINKEDIN_EXPIRY_UNKNOWN");
  });
});
