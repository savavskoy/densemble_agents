import { describe, expect, it, vi } from "vitest";
import type { Readable } from "node:stream";
import { createR2Factory, KEY_PREFIX, R2_SECRET_ACCESS_KEY, R2_SECRET_ACCESS_KEY_ID, register } from "../../../../src/modules/social/media/r2/index.js";
import { r2Reasons } from "../../../../src/modules/social/media/r2/reasons.js";
import { MediaStoreRegistry, type MediaStore } from "../../../../src/modules/social/media/store.js";
import { mediaStoreContract } from "../support/media-store-contract.js";
import { ACCESS_KEY, BUCKET, ENDPOINT, FakeS3, SECRET, fakeFiles } from "./fake-s3.js";

const T0 = Date.UTC(2026, 11, 5, 12, 0, 0);
const OPTIONS = { endpoint: ENDPOINT, bucket: BUCKET };
const secrets = (values: Record<string, string> = { [R2_SECRET_ACCESS_KEY_ID]: ACCESS_KEY, [R2_SECRET_ACCESS_KEY]: SECRET }) => ({ get: (name: string) => values[name] });

function setup(options: Record<string, unknown> = OPTIONS, secretValues?: Record<string, string>) {
  let now = T0;
  const s3 = new FakeS3(() => now);
  const files = fakeFiles("hello world");
  const store: MediaStore = createR2Factory({ fetch: s3.fetch, files })({ options, secrets: secrets(secretValues), now: () => now });
  return { s3, store, files, advance: (ms: number) => { now += ms; } };
}
const FILE = { path: "/ws/a.mp4", mimeType: "video/mp4" };

mediaStoreContract("cloudflare-r2 against a fake S3", () => setup().store);

describe("cloudflare-r2 put", () => {
  it("stores a signed streamed copy under an unguessable key and returns a presigned GET link", async () => {
    const { s3, store, files } = setup();
    const stored = await store.put(FILE, 600);
    expect(stored.handle).toMatch(new RegExp(`^${KEY_PREFIX}[0-9a-f]{32}\\.mp4$`));
    expect(stored.url).toContain(`${ENDPOINT}/${BUCKET}/${stored.handle}?`);
    expect(stored.url).toContain("X-Amz-Expires=600");
    // The random hex may itself end in "a", so only a path-segment match proves the source name leaked.
    expect(stored.url).not.toContain("/a.mp4");
    expect(s3.objects.get(stored.handle)?.body.toString()).toBe("hello world");
    expect(s3.objects.get(stored.handle)?.headers["content-type"]).toBe("video/mp4");
    expect(s3.objects.get(stored.handle)?.headers["expires"]).toBe(new Date(T0 + 600_000).toUTCString());
    expect(files.opened).toHaveLength(2); // hash pass, upload pass
    expect(s3.fetchPresigned(stored.url).status).toBe(200);
  });

  it("the link works until ttl and then stops; remove makes it 404 and is idempotent", async () => {
    const { s3, store, advance } = setup();
    const a = await store.put(FILE, 60);
    advance(59_000);
    expect(s3.fetchPresigned(a.url).status).toBe(200);
    advance(2_000);
    expect(s3.fetchPresigned(a.url).status).toBe(403);
    const b = await store.put(FILE, 60);
    await store.remove(b.handle);
    await store.remove(b.handle);
    expect(s3.fetchPresigned(b.url).status).toBe(404);
  });

  it("a tampered link is refused", async () => {
    const { s3, store } = setup();
    const stored = await store.put(FILE, 60);
    expect(s3.fetchPresigned(stored.url.replace("X-Amz-Expires=60", "X-Amz-Expires=6000")).status).toBe(403);
  });

  it("rejects ttl outside 1 s .. 7 days and files that cannot be read", async () => {
    const { store } = setup();
    await expect(store.put(FILE, 0)).rejects.toMatchObject({ code: "SOCIAL_MEDIA_STORE_TTL_INVALID" });
    await expect(store.put(FILE, 604_801)).rejects.toMatchObject({ code: "SOCIAL_MEDIA_STORE_TTL_INVALID" });
    await expect(store.put({ path: "/ws/missing.mp4", mimeType: "video/mp4" }, 60)).rejects.toMatchObject({ code: "SOCIAL_MEDIA_COPY_FAILED" });
    await expect(store.put(FILE, 604_800)).resolves.toBeDefined();
  });

  it("unknown mime types get a safe extension", async () => {
    const { store } = setup();
    expect((await store.put({ path: "/ws/x", mimeType: "weird/../type" }, 60)).handle).toMatch(/\.bin$/);
  });

  it("maps failures to fixed codes and leaves no object behind on a network error", async () => {
    const { s3, store } = setup();
    s3.failNext = { status: 403, code: "SignatureDoesNotMatch" };
    await expect(store.put(FILE, 60)).rejects.toMatchObject({ code: "SOCIAL_MEDIA_STORE_CREDENTIALS_INVALID" });
    s3.bucketExists = false;
    await expect(store.put(FILE, 60)).rejects.toMatchObject({ code: "SOCIAL_MEDIA_STORE_BUCKET_MISSING" });
    s3.bucketExists = true;
    s3.failNext = { status: 503 };
    await expect(store.put(FILE, 60)).rejects.toMatchObject({ code: "SOCIAL_MEDIA_STORE_UNAVAILABLE" });
    s3.skewMs = 3_600_000;
    await expect(store.put(FILE, 60)).rejects.toMatchObject({ code: "SOCIAL_MEDIA_STORE_CLOCK_SKEW" });
    s3.skewMs = 0;
    s3.down = true;
    await expect(store.put(FILE, 60)).rejects.toMatchObject({ code: "SOCIAL_MEDIA_STORE_NETWORK_DOWN" });
    expect(s3.objects.size).toBe(0);
  });

  it("missing secrets and wrong secrets give fixed codes; nothing secret appears in errors", async () => {
    const missing = setup(OPTIONS, {});
    await expect(missing.store.put(FILE, 60)).rejects.toMatchObject({ code: "SOCIAL_MEDIA_STORE_SECRETS_MISSING" });
    expect(await missing.store.check()).toEqual({ ok: false, code: "SOCIAL_MEDIA_STORE_SECRETS_MISSING" });
    const wrong = setup(OPTIONS, { [R2_SECRET_ACCESS_KEY_ID]: ACCESS_KEY, [R2_SECRET_ACCESS_KEY]: "wrong-secret-wrong-secret" });
    const error = (await wrong.store.put(FILE, 60).then(() => undefined, (e: unknown) => e as Error))!;
    expect(error).toMatchObject({ code: "SOCIAL_MEDIA_STORE_CREDENTIALS_INVALID" });
    const text = JSON.stringify([error.message, error.stack?.includes(SECRET), await wrong.store.check()]);
    expect(text).not.toContain("wrong-secret");
    expect(text).not.toContain(ACCESS_KEY);
    expect(text).not.toContain("X-Amz");
  });

  it("shutdown aborts a paused PUT and cleanup without waiting for the upload timeout", async () => {
    const shutdown = new AbortController();
    const cancel = vi.fn();
    const deadline = vi.fn((_ms: number) => ({ signal: shutdown.signal, cancel }));
    const s3 = new FakeS3(() => T0);
    const files = fakeFiles("uploaded before the response was lost");
    const streams: Readable[] = [];
    let uploaded!: () => void;
    const reached = new Promise<void>((resolve) => { uploaded = resolve; });
    const store = createR2Factory({
      deadline,
      files: { size: (path) => files.size(path), open(path) { const stream = files.open(path); streams.push(stream); return stream; } },
      fetch: async (url, init) => {
        expect(init?.signal).toBe(shutdown.signal);
        const response = await s3.fetch(url, init);
        if (init?.method !== "PUT") return response;
        uploaded();
        return new Promise<Response>(() => undefined); // transport does not answer, even after shutdown
      },
    })({ options: OPTIONS, secrets: secrets(), now: () => T0 });
    const pending = store.put(FILE, 60);
    await reached;
    shutdown.abort();
    await expect(pending).rejects.toMatchObject({ code: "SOCIAL_MEDIA_STORE_NETWORK_DOWN" });
    expect(deadline.mock.calls.map(([ms]) => ms)).toEqual([30 * 60_000, 30_000]);
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(streams.every((stream) => stream.destroyed)).toBe(true);
    expect(s3.log.map((entry) => entry.method)).toEqual(["PUT"]);
    // The PUT may have landed; shutdown forbids DELETE. The configured bucket lifecycle is the fallback.
    expect(s3.objects.size).toBe(1);
  });
});

describe("cloudflare-r2 remove, check, options", () => {
  it("remove ignores handles that are not ours without any request", async () => {
    const { s3, store } = setup();
    await store.remove("../../etc/passwd");
    await store.remove("other-prefix/abc");
    expect(s3.log).toHaveLength(0);
  });

  it("check does an authenticated list and a write probe that is cleaned up", async () => {
    const { s3, store } = setup();
    expect(await store.check()).toEqual({ ok: true });
    expect(s3.log.map((entry) => entry.method)).toEqual(["GET", "PUT", "DELETE"]);
    expect(s3.objects.size).toBe(0);
  });

  it("check reports fixed codes: bucket missing, bad credentials, network down", async () => {
    const { s3, store } = setup();
    s3.bucketExists = false;
    expect(await store.check()).toEqual({ ok: false, code: "SOCIAL_MEDIA_STORE_BUCKET_MISSING" });
    s3.bucketExists = true;
    s3.failNext = { status: 403, code: "AccessDenied" };
    expect(await store.check()).toEqual({ ok: false, code: "SOCIAL_MEDIA_STORE_CREDENTIALS_INVALID" });
    s3.down = true;
    expect(await store.check()).toEqual({ ok: false, code: "SOCIAL_MEDIA_STORE_NETWORK_DOWN" });
  });

  it("cleans up a health probe whose upload landed but response was lost", async () => {
    const s3 = new FakeS3(() => T0);
    const store = createR2Factory({ fetch: async (url, init) => {
      const response = await s3.fetch(url, init);
      if (init?.method === "PUT") throw new Error("response lost");
      return response;
    } })({ options: OPTIONS, secrets: secrets(), now: () => T0 });
    expect(await store.check()).toEqual({ ok: false, code: "SOCIAL_MEDIA_STORE_NETWORK_DOWN" });
    expect(s3.log.map((entry) => entry.method)).toEqual(["GET", "PUT", "DELETE"]);
    expect(s3.objects.size).toBe(0);
  });

  it("keeps the lifecycle deadline active during error-body reads and releases it on abort", async () => {
    const shutdown = new AbortController();
    const cancel = vi.fn();
    let headers!: () => void;
    const reached = new Promise<void>((resolve) => { headers = resolve; });
    const bodyCancelled = vi.fn();
    const store = createR2Factory({
      deadline: () => ({ signal: shutdown.signal, cancel }),
      fetch: async () => {
        return new Response(new ReadableStream<Uint8Array>({ pull() { headers(); }, cancel: bodyCancelled }, { highWaterMark: 0 }), { status: 403 });
      },
    })({ options: OPTIONS, secrets: secrets(), now: () => T0 });
    const pending = store.check();
    await reached;
    expect(cancel).not.toHaveBeenCalled();
    shutdown.abort();
    expect(await pending).toEqual({ ok: false, code: "SOCIAL_MEDIA_STORE_NETWORK_DOWN" });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(bodyCancelled).toHaveBeenCalledTimes(1);
  });

  it("releases every successful probe deadline and cleans up after an upload-only abort", async () => {
    const s3 = new FakeS3(() => T0);
    const cancel = vi.fn();
    const calls: AbortController[] = [];
    const store = createR2Factory({
      files: fakeFiles(),
      deadline: () => { const controller = new AbortController(); calls.push(controller); return { signal: controller.signal, cancel }; },
      fetch: async (url, init) => {
        const response = await s3.fetch(url, init);
        if (init?.method === "PUT") calls.at(-1)!.abort();
        return response;
      },
    })({ options: OPTIONS, secrets: secrets(), now: () => T0 });
    await expect(store.put(FILE, 60)).rejects.toMatchObject({ code: "SOCIAL_MEDIA_STORE_NETWORK_DOWN" });
    expect(s3.objects.size).toBe(0);
    expect(s3.log.map((entry) => entry.method)).toEqual(["PUT", "DELETE"]);
    expect(cancel).toHaveBeenCalledTimes(2);
    calls.length = 0;
    cancel.mockClear();
    const healthy = createR2Factory({ fetch: s3.fetch, deadline: () => ({ signal: new AbortController().signal, cancel }) })({
      options: OPTIONS, secrets: secrets(), now: () => T0,
    });
    expect(await healthy.check()).toEqual({ ok: true });
    expect(cancel).toHaveBeenCalledTimes(3);
  });

  it("validates options and registers under kind cloudflare-r2", () => {
    const factory = createR2Factory({});
    const env = (options: Record<string, unknown>) => ({ options, secrets: secrets(), now: () => T0 });
    for (const bad of [{}, { endpoint: "http://a.r2.cloudflarestorage.com", bucket: BUCKET }, { endpoint: ENDPOINT, bucket: "Bad_Bucket" },
      { endpoint: `${ENDPOINT}/path`, bucket: BUCKET }, { endpoint: "https://example.com", bucket: BUCKET },
      { endpoint: `${ENDPOINT}#fragment`, bucket: BUCKET }, { endpoint: `${ENDPOINT}:8443`, bucket: BUCKET }, { ...OPTIONS, extra: 1 }]) {
      expect(() => factory(env(bad))).toThrowError(expect.objectContaining({ code: "SOCIAL_MEDIA_STORE_OPTIONS_INVALID" }));
    }
    const registry = new MediaStoreRegistry();
    register(registry);
    expect(registry.kinds()).toEqual(["cloudflare-r2"]);
    expect(factory(env(OPTIONS)).kind).toBe("cloudflare-r2");
  });

  it("every code it can emit has a Ukrainian reason", () => {
    for (const code of ["OPTIONS_INVALID", "SECRETS_MISSING", "CREDENTIALS_INVALID", "BUCKET_MISSING", "NETWORK_DOWN", "CLOCK_SKEW", "REJECTED", "TTL_INVALID"]) {
      expect(r2Reasons[`SOCIAL_MEDIA_STORE_${code}`]?.fix).toBeTruthy();
    }
  });
});
