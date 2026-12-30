import { SocialError } from "../../model/reasons.js";
import { asRecord, asString, asNumber, type FetchLike } from "../threads/api.js";
import type { RequestDeadline } from "../upload.js";

export const YOUTUBE_API = "https://www.googleapis.com/youtube/v3";
export const YOUTUBE_UPLOAD = "https://www.googleapis.com/upload/youtube/v3/videos";
export const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";

/** Maps an HTTP status and Google error body to a fixed code. Never copies any message text. */
export function classify(status: number, body: unknown): string {
  const errors = asRecord(asRecord(body)["error"])["errors"];
  const reason = asString(asRecord(Array.isArray(errors) ? errors[0] : undefined)["reason"]);
  if (status === 401) return reason === "youtubeSignupRequired" ? "SOCIAL_YOUTUBE_ACCOUNT_MISMATCH" : "SOCIAL_CREDENTIALS_EXPIRED";
  if (reason === "uploadLimitExceeded") return "SOCIAL_YOUTUBE_UPLOAD_LIMIT";
  if (status === 429 || ["quotaExceeded", "rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded"].includes(reason ?? "")) return "SOCIAL_YOUTUBE_RATE_LIMITED";
  if (status === 403) return "SOCIAL_YOUTUBE_PERMISSION_MISSING";
  if (status >= 500) return "SOCIAL_NETWORK_UNREACHABLE";
  return "SOCIAL_PUBLISH_REJECTED";
}

export const parseJson = (text: string): unknown => { try { return JSON.parse(text); } catch { return undefined; } };

/** Thin JSON client. Tokens travel only in a header or a form body; URLs and answers are never logged. */
export class YouTubeApi {
  private readonly options: { fetch: FetchLike; requestTimeoutMs: number; deadline: RequestDeadline };
  constructor(options: { fetch: FetchLike; requestTimeoutMs: number; deadline: RequestDeadline }) { this.options = options; }

  private async request(url: string, init: RequestInit): Promise<{ status: number; headers: Headers; body: unknown }> {
    const deadline = this.options.deadline(this.options.requestTimeoutMs);
    try {
      const response = await this.options.fetch(url, { ...init, redirect: "error", signal: deadline.signal });
      return { status: response.status, headers: response.headers, body: parseJson(await response.text()) };
    } catch { throw new SocialError("SOCIAL_NETWORK_UNREACHABLE"); }
    finally { deadline.cancel(); }
  }

  async get(path: string, params: Record<string, string | undefined>, token: string): Promise<Record<string, unknown>> {
    const query = new URLSearchParams(Object.entries(params).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const { status, body } = await this.request(`${YOUTUBE_API}${path}?${query}`, { method: "GET", headers: { authorization: `Bearer ${token}` } });
    if (status !== 200) throw new SocialError(classify(status, body));
    return asRecord(body);
  }

  /** Exchanges the refresh token for an access token (about an hour). */
  async refresh(client: { id: string; secret: string }, refreshToken: string): Promise<{ token: string; expiresIn: number }> {
    const { status, body } = await this.request(GOOGLE_TOKEN, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: client.id, client_secret: client.secret, refresh_token: refreshToken, grant_type: "refresh_token" }).toString(),
    });
    const answer = asRecord(body);
    if (status >= 500 || status === 429) throw new SocialError("SOCIAL_NETWORK_UNREACHABLE");
    if (status !== 200) throw new SocialError(answer["error"] === "invalid_grant" ? "SOCIAL_CREDENTIALS_EXPIRED" : "SOCIAL_YOUTUBE_CLIENT_INVALID");
    const token = asString(answer["access_token"]);
    if (token === undefined) throw new SocialError("SOCIAL_NETWORK_UNREACHABLE");
    return { token, expiresIn: asNumber(answer["expires_in"]) ?? 300 };
  }

  /** Opens a resumable upload session. Nothing is on the channel until its last byte arrives. */
  async startUpload(resource: unknown, file: { bytes: number; mimeType: string }, token: string): Promise<string> {
    const { status, headers, body } = await this.request(`${YOUTUBE_UPLOAD}?uploadType=resumable&part=snippet,status`, {
      method: "POST", body: JSON.stringify(resource),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=UTF-8",
        "x-upload-content-length": String(file.bytes), "x-upload-content-type": file.mimeType },
    });
    if (status !== 200) throw new SocialError(classify(status, body));
    // The token is sent to this address, so it must be Google's.
    let session: URL;
    try { session = new URL(headers.get("location") ?? ""); } catch { throw new SocialError("SOCIAL_NETWORK_UNREACHABLE"); }
    if (session.protocol !== "https:" || !session.hostname.endsWith(".googleapis.com")) throw new SocialError("SOCIAL_NETWORK_UNREACHABLE");
    return session.href;
  }

  /** Asks how much of an interrupted upload arrived. Undefined when no answer came. */
  async uploadState(session: string, bytes: number, token: string): Promise<{ status: number; headers: Headers; text: string } | undefined> {
    const deadline = this.options.deadline(this.options.requestTimeoutMs);
    try {
      const response = await this.options.fetch(session, { method: "PUT", redirect: "manual", signal: deadline.signal,
        headers: { authorization: `Bearer ${token}`, "content-length": "0", "content-range": `bytes */${bytes}` } });
      return { status: response.status, headers: response.headers, text: await response.text() };
    } catch { return undefined; }
    finally { deadline.cancel(); }
  }
}
