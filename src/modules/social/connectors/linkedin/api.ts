import { open } from "node:fs/promises";
import { SocialError } from "../../model/reasons.js";
import type { PublishMedia } from "../../model/types.js";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export const API = "https://api.linkedin.com";
export const PART_BYTES = 4_194_304;

/** A request failed before an answer arrived (connection lost, timeout). */
export class NoAnswer extends Error {
  constructor() { super("NO_ANSWER"); this.name = "NoAnswer"; }
}

export interface Reply { status: number; headers: Headers; body: string }

/** One LinkedIn HTTP answer with status >= 400, for the owner's local error log. The body is already redacted. */
export interface HttpFailure { step: string; status: number; body: string }

export const FAILURE_BODY_CHARS = 2000;

export interface ClientOptions {
  fetch: FetchLike;
  token: string;
  version: string;
  apiTimeoutMs?: number;
  uploadTimeoutMs?: number;
  sleep: (ms: number) => Promise<void>;
  pollEveryMs: number;
  pollMaxMs: number;
  deadline?: (timeoutMs: number) => { signal: AbortSignal; cancel(): void };
  /** Receives every answer with status >= 400 (redacted); must not throw. */
  report?: (failure: HttpFailure) => void;
}

const trustedHost = (url: string): boolean => {
  try { const u = new URL(url); return u.protocol === "https:" && !u.username && !u.password && (!u.port || u.port === "443") && (u.hostname === "linkedin.com" || u.hostname.endsWith(".linkedin.com")); } catch { return false; }
};

const json = (reply: Reply): Record<string, unknown> | undefined => {
  try { const v: unknown = JSON.parse(reply.body); return typeof v === "object" && v !== null ? v as Record<string, unknown> : undefined; } catch { return undefined; }
};
/** `POST /rest/images?action=initializeUpload`, or `PUT upload` for the signed upload hosts (never their ids or query). */
const stepOf = (method: string, url: string): string => {
  try {
    const u = new URL(url);
    if (u.hostname !== "api.linkedin.com") return `${method} upload`;
    const action = u.searchParams.get("action");
    return `${method} ${u.pathname}${action === null ? "" : `?action=${action}`}`;
  } catch { return method; }
};

/** Drops the token, any bearer value and every URL query (signed upload and download links), then truncates. */
export function redact(body: string, token: string): string {
  let out = token === "" ? body : body.split(token).join("<token>");
  out = out.replace(/Bearer\s+[^\s"]+/gi, "Bearer <token>").replace(/(https?:\/\/[^\s"?]+)\?[^\s"]*/g, "$1?<query>");
  return out.length > FAILURE_BODY_CHARS ? `${out.slice(0, FAILURE_BODY_CHARS)}…` : out;
}

const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

/**
 * Thin LinkedIn REST client. The token is only ever placed in the Authorization header; nothing of a reply is surfaced
 * to callers. Failed answers (status >= 400) go, redacted, only to the optional local `report`.
 */
export class LinkedInClient {
  private readonly o: ClientOptions;
  constructor(options: ClientOptions) { this.o = options; }

  private async send(method: string, url: string, headers: Record<string, string>, body: string | Uint8Array | undefined, timeoutMs: number): Promise<Reply> {
    const deadline = this.o.deadline?.(timeoutMs);
    try {
      const init: RequestInit = { method, headers, redirect: "error", ...(deadline === undefined ? {} : { signal: deadline.signal }) };
      if (body !== undefined) init.body = body;
      const response = await this.o.fetch(url, init);
      const reply = { status: response.status, headers: response.headers, body: await response.text() };
      if (reply.status >= 400) {
        try { this.o.report?.({ step: stepOf(method, url), status: reply.status, body: redact(reply.body, this.o.token) }); } catch { /* logging never breaks a publication */ }
      }
      return reply;
    } catch { throw new NoAnswer(); }
    finally { deadline?.cancel(); }
  }

  private restHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return { Authorization: `Bearer ${this.o.token}`, "Linkedin-Version": this.o.version, "X-Restli-Protocol-Version": "2.0.0", ...extra };
  }

  /** REST call with a JSON body (or none). */
  rest(method: string, path: string, body?: unknown): Promise<Reply> {
    return this.send(method, `${API}${path}`, this.restHeaders(body === undefined ? {} : { "Content-Type": "application/json" }),
      body === undefined ? undefined : JSON.stringify(body), this.o.apiTimeoutMs ?? 60_000);
  }

  /** `GET /v2/userinfo` (OpenID Connect): the member id (`sub`) the token belongs to. */
  userinfo(): Promise<Reply> {
    return this.send("GET", `${API}/v2/userinfo`, { Authorization: `Bearer ${this.o.token}` }, undefined, this.o.apiTimeoutMs ?? 60_000);
  }

  /** Uploads one photo and returns its `urn:li:image:...`. Failures before the post exists throw SocialError with a fixed code. */
  async uploadImage(owner: string, item: PublishMedia, readBytes: (path: string) => Promise<Buffer>): Promise<string> {
    const init = await this.rest("POST", "/rest/images?action=initializeUpload", { initializeUploadRequest: { owner } }).catch(netFail);
    const value = json(init)?.["value"] as Record<string, unknown> | undefined;
    const uploadUrl = str(value?.["uploadUrl"]); const image = str(value?.["image"]);
    if (init.status !== 200 || uploadUrl === undefined || image === undefined || !/^urn:li:image:[\w-]+$/.test(image)) throw failure(init.status);
    if (!trustedHost(uploadUrl)) throw new SocialError("LINKEDIN_UPLOAD_URL_UNTRUSTED");
    let bytes: Buffer;
    try { bytes = await readBytes(item.path); } catch { throw new SocialError("SOCIAL_MEDIA_COPY_FAILED"); }
    const put = await this.send("PUT", uploadUrl, { Authorization: `Bearer ${this.o.token}`, "Content-Type": "application/octet-stream" },
      new Uint8Array(bytes), this.o.uploadTimeoutMs ?? 300_000).catch(netFail);
    if (put.status < 200 || put.status > 299) throw failure(put.status);
    await this.waitForAsset(image, "images");
    return image;
  }

  /** Uploads a video in 4 MB parts, finalizes it and waits until LinkedIn has processed it. Returns `urn:li:video:...`. */
  async uploadVideo(owner: string, item: PublishMedia): Promise<string> {
    let handle;
    try { handle = await open(item.path, "r"); } catch { throw new SocialError("SOCIAL_MEDIA_COPY_FAILED"); }
    try {
      const size = (await handle.stat()).size;
      const init = await this.rest("POST", "/rest/videos?action=initializeUpload",
        { initializeUploadRequest: { owner, fileSizeBytes: size, uploadCaptions: false, uploadThumbnail: false } }).catch(netFail);
      const value = json(init)?.["value"] as Record<string, unknown> | undefined;
      const video = str(value?.["video"]);
      const instructions = Array.isArray(value?.["uploadInstructions"]) ? value["uploadInstructions"] as Record<string, unknown>[] : [];
      const token = typeof value?.["uploadToken"] === "string" ? value["uploadToken"] : "";
      if (init.status !== 200 || video === undefined || !/^urn:li:video:[\w-]+$/.test(video) || instructions.length === 0) throw failure(init.status);
      const ids: string[] = [];
      let expected = 0;
      for (const part of instructions) {
        const first = part["firstByte"]; const last = part["lastByte"]; const url = str(part["uploadUrl"]);
        if (typeof first !== "number" || typeof last !== "number" || !Number.isSafeInteger(first) || !Number.isSafeInteger(last) || url === undefined || first !== expected || first >= size || last < first || last - first + 1 > PART_BYTES) throw new SocialError("LINKEDIN_UPLOAD_FAILED");
        if (!trustedHost(url)) throw new SocialError("LINKEDIN_UPLOAD_URL_UNTRUSTED");
        const end = Math.min(last, size - 1);
        const chunk = Buffer.alloc(end - first + 1);
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, first);
        if (bytesRead !== chunk.length) throw new SocialError("SOCIAL_MEDIA_COPY_FAILED");
        const put = await this.send("PUT", url, { "Content-Type": "application/octet-stream" }, new Uint8Array(chunk), this.o.uploadTimeoutMs ?? 300_000).catch(netFail);
        const etag = put.headers.get("etag")?.replace(/^"|"$/g, "");
        if (put.status < 200 || put.status > 299 || etag === undefined || etag === "") throw failure(put.status);
        ids.push(etag);
        expected = last + 1;
      }
      if (expected < size) throw new SocialError("LINKEDIN_UPLOAD_FAILED");
      const done = await this.rest("POST", "/rest/videos?action=finalizeUpload", { finalizeUploadRequest: { video, uploadToken: token, uploadedPartIds: ids } }).catch(netFail);
      if (done.status < 200 || done.status > 299) throw failure(done.status);
      await this.waitForAsset(video, "videos");
      return video;
    } finally { await handle.close().catch(() => undefined); }
  }

  /**
   * Polls `GET /rest/{images|videos}/{urn}` until AVAILABLE. Every `/rest` call needs `Linkedin-Version`: without it
   * LinkedIn answers 400 VERSION_MISSING (seen live 2026-12-17; the versioned GET answers 200 with w_member_social).
   */
  private async waitForAsset(urn: string, kind: "images" | "videos"): Promise<void> {
    const deadline = Date.now() + this.o.pollMaxMs;
    for (;;) {
      const reply = await this.rest("GET", `/rest/${kind}/${encodeURIComponent(urn)}`).catch(netFail);
      if (reply.status === 403) throw new SocialError("LINKEDIN_ACCESS_DENIED");
      if (reply.status === 200) {
        const status = json(reply)?.["status"];
        if (status === "AVAILABLE") return;
        if (status === "PROCESSING_FAILED") throw new SocialError(kind === "videos" ? "LINKEDIN_VIDEO_PROCESSING_FAILED" : "LINKEDIN_IMAGE_PROCESSING_FAILED");
      } else if (reply.status === 401) throw new SocialError("SOCIAL_CREDENTIALS_EXPIRED");
      else if (reply.status !== 404 && reply.status !== 429 && reply.status < 500) throw failure(reply.status);
      if (Date.now() >= deadline) throw new SocialError(kind === "videos" ? "LINKEDIN_VIDEO_PROCESSING_TIMEOUT" : "LINKEDIN_IMAGE_PROCESSING_TIMEOUT");
      await this.o.sleep(this.o.pollEveryMs);
    }
  }
}

function netFail(): never { throw new SocialError("SOCIAL_NETWORK_UNREACHABLE"); }

/** Code for an HTTP failure of an upload step (the post does not exist yet, so the result is definite). */
export function failure(status: number): SocialError {
  if (status === 401) return new SocialError("SOCIAL_CREDENTIALS_EXPIRED");
  if (status === 403) return new SocialError("LINKEDIN_ACCESS_DENIED");
  if (status === 429) return new SocialError("LINKEDIN_RATE_LIMITED");
  return new SocialError("LINKEDIN_UPLOAD_FAILED");
}

export const jsonBody = json;
