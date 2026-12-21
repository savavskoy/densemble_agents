import { createHash, createHmac } from "node:crypto";

/** AWS Signature Version 4 for S3-compatible stores (header signing and query-string presigning), node:crypto only. */
export interface Credentials { accessKeyId: string; secretAccessKey: string }
export interface Scope { region: string; service: string }

export const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
export const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";

export const sha256Hex = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Uint8Array, data: string): Buffer => createHmac("sha256", key).update(data, "utf8").digest();

/** RFC 3986 encoding as AWS requires: only A-Z a-z 0-9 - _ . ~ stay unencoded. */
export function uriEncode(value: string, encodeSlash = true): string {
  let out = "";
  for (const byte of Buffer.from(value, "utf8")) {
    const ch = String.fromCharCode(byte);
    if (/[A-Za-z0-9\-_.~]/.test(ch) || (ch === "/" && !encodeSlash)) out += ch;
    else out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/** `20130524T000000Z` */
export function amzDate(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

function canonicalPath(url: URL): string {
  // S3: each segment encoded exactly once (no double encoding, no path normalisation).
  const decoded = url.pathname.split("/").map((segment) => uriEncode(decodeURIComponent(segment)));
  return decoded.join("/") || "/";
}

function canonicalQuery(url: URL, skip?: string): string {
  const pairs: [string, string][] = [];
  for (const [key, value] of url.searchParams) if (key !== skip) pairs.push([uriEncode(key), uriEncode(value)]);
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return pairs.map(([key, value]) => `${key}=${value}`).join("&");
}

function signingKey(secret: string, day: string, scope: Scope): Buffer {
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, day), scope.region), scope.service), "aws4_request");
}

function sign(secret: string, stamp: string, scope: Scope, canonicalRequest: string): { signature: string; credentialScope: string } {
  const day = stamp.slice(0, 8);
  const credentialScope = `${day}/${scope.region}/${scope.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", stamp, credentialScope, sha256Hex(canonicalRequest)].join("\n");
  return { signature: createHmac("sha256", signingKey(secret, day, scope)).update(toSign, "utf8").digest("hex"), credentialScope };
}

export interface SignRequestInput extends Credentials, Scope {
  method: string;
  url: URL;
  /** Extra headers to send and sign (any case). `host`, `x-amz-date` and `x-amz-content-sha256` are added. */
  headers?: Record<string, string>;
  /** Hex sha256 of the body, or `UNSIGNED-PAYLOAD`. */
  payloadHash: string;
  nowMs: number;
}

/** Header signing: returns every header to send (lower-case names), including `authorization`. */
export function signRequest(input: SignRequestInput): Record<string, string> {
  const stamp = amzDate(input.nowMs);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.headers ?? {})) headers[name.toLowerCase()] = value.trim().replace(/\s+/g, " ");
  headers["host"] = input.url.host;
  headers["x-amz-date"] = stamp;
  headers["x-amz-content-sha256"] = input.payloadHash;
  const names = Object.keys(headers).sort();
  const signedHeaders = names.join(";");
  const canonicalRequest = [
    input.method.toUpperCase(), canonicalPath(input.url), canonicalQuery(input.url),
    names.map((name) => `${name}:${headers[name]}\n`).join(""), signedHeaders, input.payloadHash,
  ].join("\n");
  const { signature, credentialScope } = sign(input.secretAccessKey, stamp, input, canonicalRequest);
  headers["authorization"] = `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return headers;
}

export interface PresignInput extends Credentials, Scope {
  method: string;
  url: URL;
  expiresSeconds: number;
  nowMs: number;
}

/** Query-string presigning (signed header: `host` only, payload UNSIGNED-PAYLOAD). Returns the full URL. */
export function presignUrl(input: PresignInput): string {
  const stamp = amzDate(input.nowMs);
  const url = new URL(input.url.href);
  const credentialScope = `${stamp.slice(0, 8)}/${input.region}/${input.service}/aws4_request`;
  url.searchParams.set("X-Amz-Algorithm", "AWS4-HMAC-SHA256");
  url.searchParams.set("X-Amz-Credential", `${input.accessKeyId}/${credentialScope}`);
  url.searchParams.set("X-Amz-Date", stamp);
  url.searchParams.set("X-Amz-Expires", String(input.expiresSeconds));
  url.searchParams.set("X-Amz-SignedHeaders", "host");
  const canonicalRequest = [
    input.method.toUpperCase(), canonicalPath(url), canonicalQuery(url), `host:${url.host}\n`, "host", UNSIGNED_PAYLOAD,
  ].join("\n");
  const { signature } = sign(input.secretAccessKey, stamp, input, canonicalRequest);
  return `${url.origin}${canonicalPath(url)}?${canonicalQuery(url)}&X-Amz-Signature=${signature}`;
}
