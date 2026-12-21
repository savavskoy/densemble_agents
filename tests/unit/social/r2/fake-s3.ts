import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { presignUrl, signRequest } from "../../../../src/modules/social/media/r2/sigv4.js";
import type { FileAccess } from "../../../../src/modules/social/media/r2/index.js";

export const ENDPOINT = "https://0123456789abcdef.r2.cloudflarestorage.com";
export const BUCKET = "social-media";
export const ACCESS_KEY = "AKFAKEFAKEFAKEFAKE00";
export const SECRET = "fake-secret-fake-secret-fake-secret-0000";

interface StoredObject { body: Buffer; headers: Record<string, string> }

/** In-memory S3-compatible server as an injected fetch. It verifies every SigV4 signature. */
export class FakeS3 {
  readonly objects = new Map<string, StoredObject>();
  readonly log: { method: string; path: string }[] = [];
  bucketExists = true;
  down = false;
  failNext: { status: number; code?: string } | undefined;
  skewMs = 0;
  private readonly clock: () => number;
  constructor(clock: () => number) { this.clock = clock; }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    this.log.push({ method, path: url.pathname });
    if (this.down) throw new TypeError("fetch failed");
    const sent: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => { sent[name] = value; });
    let body = Buffer.alloc(0);
    if (init?.body !== undefined && init.body !== null) {
      const chunks: Buffer[] = [];
      const source = init.body as AsyncIterable<Uint8Array> | Uint8Array;
      if (source instanceof Uint8Array) chunks.push(Buffer.from(source));
      else for await (const chunk of source) chunks.push(Buffer.from(chunk));
      body = Buffer.concat(chunks);
    }
    const error = (status: number, code: string): Response => new Response(`<Error><Code>${code}</Code><Message>x</Message></Error>`, { status });
    if (this.failNext !== undefined) { const f = this.failNext; this.failNext = undefined; return error(f.status, f.code ?? "InternalError"); }

    if (url.searchParams.has("X-Amz-Signature")) { const r = this.presigned(method, url); return new Response(r.body ?? null, { status: r.status }); }

    const amz = sent["x-amz-date"];
    if (amz === undefined || sent["authorization"] === undefined) return error(403, "AccessDenied");
    const ms = Date.UTC(+amz.slice(0, 4), +amz.slice(4, 6) - 1, +amz.slice(6, 8), +amz.slice(9, 11), +amz.slice(11, 13), +amz.slice(13, 15));
    if (Math.abs(ms - this.clock() - this.skewMs) > 900_000) return error(403, "RequestTimeTooSkewed");
    const claimedHash = sent["x-amz-content-sha256"]!;
    if (body.length > 0 && createHash("sha256").update(body).digest("hex") !== claimedHash) return error(400, "XAmzContentSHA256Mismatch");
    const { authorization, "x-amz-date": _d, "x-amz-content-sha256": _c, host: _h, ...rest } = sent;
    void _d; void _c; void _h;
    const expected = signRequest({ accessKeyId: ACCESS_KEY, secretAccessKey: SECRET, region: "auto", service: "s3", method, url, headers: rest, payloadHash: claimedHash, nowMs: ms });
    if (expected["authorization"] !== authorization) return error(403, "SignatureDoesNotMatch");

    if (!this.bucketExists) return error(404, "NoSuchBucket");
    const prefix = `/${BUCKET}/`;
    if (url.pathname === `/${BUCKET}` || url.pathname === prefix) {
      return new Response("<ListBucketResult></ListBucketResult>", { status: 200 });
    }
    if (!url.pathname.startsWith(prefix)) return error(404, "NoSuchBucket");
    const key = url.pathname.slice(prefix.length);
    if (method === "PUT") { this.objects.set(key, { body, headers: rest }); return new Response(null, { status: 200 }); }
    if (method === "DELETE") { this.objects.delete(key); return new Response(null, { status: 204 }); }
    return error(405, "MethodNotAllowed");
  };

  /** What a network does with the link: GET without any other credentials. */
  fetchPresigned(link: string): { status: number; body?: Buffer } {
    const url = new URL(link);
    return this.presigned("GET", url);
  }

  private presigned(method: string, url: URL): { status: number; body?: Buffer } {
    const date = url.searchParams.get("X-Amz-Date")!;
    const ms = Date.UTC(+date.slice(0, 4), +date.slice(4, 6) - 1, +date.slice(6, 8), +date.slice(9, 11), +date.slice(11, 13), +date.slice(13, 15));
    const expires = Number(url.searchParams.get("X-Amz-Expires"));
    const unsigned = new URL(url.href);
    const given = unsigned.searchParams.get("X-Amz-Signature");
    for (const name of ["X-Amz-Signature", "X-Amz-Algorithm", "X-Amz-Credential", "X-Amz-Date", "X-Amz-Expires", "X-Amz-SignedHeaders"]) unsigned.searchParams.delete(name);
    const expected = presignUrl({ accessKeyId: ACCESS_KEY, secretAccessKey: SECRET, region: "auto", service: "s3", method, url: unsigned, expiresSeconds: expires, nowMs: ms });
    const respond = (status: number, body?: Buffer): { status: number; body?: Buffer } => (body === undefined ? { status } : { status, body });
    if (new URL(expected).searchParams.get("X-Amz-Signature") !== given) return respond(403);
    if (this.clock() > ms + expires * 1000) return respond(403);
    const key = url.pathname.slice(`/${BUCKET}/`.length);
    const object = this.objects.get(key);
    return object === undefined ? respond(404) : respond(200, object.body);
  }
}

export const fakeFiles = (content = "hello"): FileAccess & { opened: string[] } => ({
  opened: [],
  async size(path) { if (path.includes("missing")) throw new Error("ENOENT"); return Buffer.byteLength(content); },
  open(path) { (this as { opened: string[] }).opened.push(path); return Readable.from([Buffer.from(content)]); },
});
