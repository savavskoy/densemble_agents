import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { z } from "zod";
import { SocialError } from "../../model/reasons.js";
import type { MediaFile, MediaStore, MediaStoreCheck, MediaStoreEnv, MediaStoreFactory, MediaStoreRegistry, StoredMedia } from "../store.js";
import { EMPTY_SHA256, presignUrl, sha256Hex, signRequest } from "./sigv4.js";

export { r2Reasons } from "./reasons.js";

export const R2_KIND = "cloudflare-r2";
/** Global secret names (shared by the whole store, not per social account). */
export const R2_SECRET_ACCESS_KEY_ID = "r2_access_key_id";
export const R2_SECRET_ACCESS_KEY = "r2_secret_access_key";
/** Cloudflare: presigned URL lifetime is 1 second to 7 days. */
export const R2_MAX_TTL_SECONDS = 604_800;
export const KEY_PREFIX = "social-temp/";
/** Cloudflare: one single-part PUT is at most 5 GiB. */
export const R2_MAX_SINGLE_PUT_BYTES = 5 * 1024 ** 3;

export const r2OptionsSchema = z.object({
  endpoint: z.string().url().refine((value) => {
    let url: URL;
    try { url = new URL(value); } catch { return false; }
    return url.protocol === "https:" && /^[a-z0-9-]+(?:\.(?:eu|fedramp|us))?\.r2\.cloudflarestorage\.com$/.test(url.hostname)
      && url.port === "" && (url.pathname === "/" || url.pathname === "") && url.search === "" && url.hash === "" && url.username === "" && url.password === "";
  }, "endpoint must be https://<account>.r2.cloudflarestorage.com"),
  bucket: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/),
}).strict();

type FetchLike = typeof fetch;
type RequestBody = NonNullable<RequestInit["body"]>;
export interface FileAccess {
  size(path: string): Promise<number>;
  open(path: string): Readable;
}
export interface R2Deps {
  fetch?: FetchLike;
  files?: FileAccess;
  /** Per-request timeout; uploads get `uploadTimeoutMs`. */
  requestTimeoutMs?: number;
  uploadTimeoutMs?: number;
  /** Host lifecycle deadline: shutdown aborts active requests and refuses new cleanup requests. */
  deadline?: (timeoutMs: number) => { signal: AbortSignal; cancel(): void };
}
const defaultFiles: FileAccess = {
  async size(path) { const info = await stat(path); if (!info.isFile()) throw new Error("not a file"); return info.size; },
  open(path) { return createReadStream(path); },
};

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp",
  "video/mp4": ".mp4", "video/quicktime": ".mov", "video/webm": ".webm",
};
const HANDLE = /^social-temp\/[0-9a-f]{32}(\.[a-z0-9]{2,4})?$/;
const SIGN_SCOPE = { region: "auto", service: "s3" } as const;

function fail(code: string): never { throw new SocialError(code); }

/** Status and S3 error code (never the body text) to a fixed code. */
function codeForResponse(status: number, s3Code: string | undefined): string {
  if (s3Code === "NoSuchBucket") return "SOCIAL_MEDIA_STORE_BUCKET_MISSING";
  if (s3Code === "RequestTimeTooSkewed") return "SOCIAL_MEDIA_STORE_CLOCK_SKEW";
  if (status === 401 || status === 403) return "SOCIAL_MEDIA_STORE_CREDENTIALS_INVALID";
  if (status === 404) return "SOCIAL_MEDIA_STORE_BUCKET_MISSING";
  if (status === 408 || status === 429 || status >= 500) return "SOCIAL_MEDIA_STORE_UNAVAILABLE";
  return "SOCIAL_MEDIA_STORE_REJECTED";
}

async function s3ErrorCode(response: Response, signal: AbortSignal): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (reader === undefined) return undefined;
  const chunks: Uint8Array[] = [];
  let remaining = 4096;
  try {
    while (remaining > 0) {
      const { done, value } = await untilAborted(reader.read(), signal);
      if (done) break;
      const part = value.subarray(0, remaining);
      chunks.push(part);
      remaining -= part.length;
    }
    return /<Code>([A-Za-z]{1,64})<\/Code>/.exec(Buffer.concat(chunks).toString("utf8"))?.[1];
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function untilAborted<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const stopped = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new Error("request aborted"));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    const result = await Promise.race([operation, stopped]);
    signal.throwIfAborted();
    return result;
  }
  finally { signal.removeEventListener("abort", abort); }
}

class R2MediaStore implements MediaStore {
  readonly kind = R2_KIND;
  private readonly options: z.infer<typeof r2OptionsSchema>;
  private readonly env: MediaStoreEnv;
  private readonly deps: Required<Pick<R2Deps, "fetch" | "files" | "requestTimeoutMs" | "uploadTimeoutMs" | "deadline">>;
  constructor(options: z.infer<typeof r2OptionsSchema>, env: MediaStoreEnv, deps: Required<Pick<R2Deps, "fetch" | "files" | "requestTimeoutMs" | "uploadTimeoutMs" | "deadline">>) {
    this.options = options; this.env = env; this.deps = deps;
  }

  private creds(): { accessKeyId: string; secretAccessKey: string } {
    const accessKeyId = this.env.secrets.get(R2_SECRET_ACCESS_KEY_ID);
    const secretAccessKey = this.env.secrets.get(R2_SECRET_ACCESS_KEY);
    if (!accessKeyId || !secretAccessKey) fail("SOCIAL_MEDIA_STORE_SECRETS_MISSING");
    return { accessKeyId, secretAccessKey };
  }

  private urlFor(key: string, query?: Record<string, string>): URL {
    const base = new URL(this.options.endpoint);
    const path = key === "" ? `/${this.options.bucket}` : `/${this.options.bucket}/${key}`;
    const url = new URL(`${base.origin}${path}`);
    for (const [name, value] of Object.entries(query ?? {})) url.searchParams.set(name, value);
    return url;
  }

  /** The deadline covers headers, streaming uploads and response bodies, not only the initial fetch. */
  private async send(method: string, url: URL, extra: { headers?: Record<string, string>; payloadHash: string; body?: RequestBody; timeoutMs: number }, tolerate: readonly number[] = []): Promise<void> {
    const headers = signRequest({
      ...this.creds(), ...SIGN_SCOPE, method, url, payloadHash: extra.payloadHash, nowMs: this.env.now(),
      ...(extra.headers === undefined ? {} : { headers: extra.headers }),
    });
    delete headers["host"]; // set by fetch from the URL
    let deadline: ReturnType<NonNullable<R2Deps["deadline"]>> | undefined;
    try {
      deadline = this.deps.deadline(extra.timeoutMs);
      deadline.signal.throwIfAborted();
      const init: RequestInit & { duplex?: "half" } = { method, headers, redirect: "error", signal: deadline.signal };
      if (extra.body !== undefined) { init.body = extra.body; init.duplex = "half"; }
      const response = await untilAborted(this.deps.fetch(url.href, init), deadline.signal);
      if (response.ok || tolerate.includes(response.status)) {
        await untilAborted(response.body?.cancel() ?? Promise.resolve(), deadline.signal);
        return;
      }
      const code = await s3ErrorCode(response, deadline.signal);
      deadline.signal.throwIfAborted();
      return fail(codeForResponse(response.status, code));
    } catch (error) {
      if (error instanceof SocialError) throw error;
      fail("SOCIAL_MEDIA_STORE_NETWORK_DOWN");
    } finally {
      try { deadline?.cancel(); } catch { /* Releasing a deadline must not change the request outcome. */ }
    }
  }

  async put(file: MediaFile, ttlSeconds: number): Promise<StoredMedia> {
    if (!(ttlSeconds >= 1) || ttlSeconds > R2_MAX_TTL_SECONDS) fail("SOCIAL_MEDIA_STORE_TTL_INVALID");
    const ttl = Math.ceil(ttlSeconds);
    let size: number;
    try { size = await this.deps.files.size(file.path); } catch { return fail("SOCIAL_MEDIA_COPY_FAILED"); }
    if (size > R2_MAX_SINGLE_PUT_BYTES) fail("SOCIAL_MEDIA_TOO_LARGE");
    this.creds(); // fail early with the clear code, before reading the file
    // Pass 1: sha256 of the file by streaming (no full read into memory), so the payload is fully signed.
    const hash = createHash("sha256");
    try { for await (const chunk of this.deps.files.open(file.path)) hash.update(chunk as Uint8Array); } catch { return fail("SOCIAL_MEDIA_COPY_FAILED"); }
    const key = `${KEY_PREFIX}${randomBytes(16).toString("hex")}${EXTENSIONS[file.mimeType.toLowerCase()] ?? ".bin"}`;
    const expires = new Date(this.env.now() + ttl * 1000).toUTCString();
    // Pass 2: streamed signed PUT. `Expires` is only an HTTP metadata hint; the bucket lifecycle rule is the real safety net.
    let upload: Readable | undefined;
    try {
      upload = this.deps.files.open(file.path);
      await this.send("PUT", this.urlFor(key), {
        headers: { "content-type": file.mimeType, "content-length": String(size), expires },
        payloadHash: hash.digest("hex"),
        body: Readable.toWeb(upload) as unknown as RequestBody,
        timeoutMs: this.deps.uploadTimeoutMs,
      });
    } catch (error) {
      await this.remove(key).catch(() => undefined); // the request may have landed: best-effort cleanup
      throw error;
    } finally { upload?.destroy(); }
    const url = presignUrl({ ...this.creds(), ...SIGN_SCOPE, method: "GET", url: this.urlFor(key), expiresSeconds: ttl, nowMs: this.env.now() });
    return { url, handle: key };
  }

  async remove(handle: string): Promise<void> {
    if (!HANDLE.test(handle)) return; // not one of ours: nothing to delete
    await this.send("DELETE", this.urlFor(handle), { payloadHash: EMPTY_SHA256, timeoutMs: this.deps.requestTimeoutMs }, [404]);
  }

  async check(): Promise<MediaStoreCheck> {
    try {
      await this.send("GET", this.urlFor("", { "list-type": "2", "max-keys": "1", prefix: KEY_PREFIX }), { payloadHash: EMPTY_SHA256, timeoutMs: this.deps.requestTimeoutMs });
      // Write probe: a 1-byte object, then delete (this check only runs on an explicit live health check).
      const key = `${KEY_PREFIX}${randomBytes(16).toString("hex")}.bin`;
      const body = new Uint8Array([0]);
      try {
        await this.send("PUT", this.urlFor(key), { headers: { "content-type": "application/octet-stream", "content-length": "1" }, payloadHash: sha256Hex(body), body, timeoutMs: this.deps.requestTimeoutMs });
      } catch (error) {
        await this.remove(key).catch(() => undefined);
        throw error;
      }
      await this.remove(key);
      return { ok: true };
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      return { ok: false, code: typeof code === "string" && /^SOCIAL_MEDIA_STORE_[A-Z_]+$/.test(code) ? code : "SOCIAL_MEDIA_STORE_UNAVAILABLE" };
    }
  }
}

export function createR2Factory(deps: R2Deps = {}): MediaStoreFactory {
  return (env) => {
    const parsed = r2OptionsSchema.safeParse(env.options);
    if (!parsed.success) throw new SocialError("SOCIAL_MEDIA_STORE_OPTIONS_INVALID");
    return new R2MediaStore(parsed.data, env, {
      fetch: deps.fetch ?? fetch, files: deps.files ?? defaultFiles,
      requestTimeoutMs: deps.requestTimeoutMs ?? 30_000, uploadTimeoutMs: deps.uploadTimeoutMs ?? 30 * 60_000,
      // Standalone onboarding has no host lifecycle; module registration injects the core deadline.
      deadline: deps.deadline ?? ((ms) => ({ signal: AbortSignal.timeout(ms), cancel() {} })),
    });
  };
}

/** Registers kind `cloudflare-r2`. */
export function register(registry: MediaStoreRegistry, deps: R2Deps = {}): void {
  registry.register(R2_KIND, createR2Factory(deps));
}
