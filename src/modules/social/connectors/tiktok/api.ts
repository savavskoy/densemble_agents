import { SocialError } from "../../model/reasons.js";
import { asRecord, asString, asNumber, type FetchLike } from "../threads/api.js";
import type { RequestDeadline } from "../upload.js";

export const TIKTOK_API = "https://open.tiktokapis.com/v2";

/** Post ids are 64-bit integers: those beyond JavaScript's exact range are kept as their digits. */
export function parseExact(text: string): unknown {
  const revive = (_key: string, value: unknown, context?: { source?: string }): unknown =>
    typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value) ? context?.source ?? value : value;
  try { return JSON.parse(text, revive); } catch { return undefined; }
}

/** TikTok's error code (also sent with HTTP 200) to a fixed code. Never copies any message text. */
export function classify(status: number, code: string | undefined): string {
  if (code === "access_token_invalid") return "SOCIAL_CREDENTIALS_EXPIRED";
  if (code === "scope_not_authorized" || code === "scope_permission_missed") return "SOCIAL_TIKTOK_PERMISSION_MISSING";
  if (code === "unaudited_client_can_only_post_to_private_accounts") return "SOCIAL_TIKTOK_UNAUDITED";
  if (code === "privacy_level_option_mismatch") return "SOCIAL_TIKTOK_PRIVACY_NOT_ALLOWED";
  if (code?.startsWith("spam_risk") === true || code === "reached_active_user_cap") return "SOCIAL_TIKTOK_SPAM_LIMIT";
  if (status === 429 || code === "rate_limit_exceeded") return "SOCIAL_TIKTOK_RATE_LIMITED";
  if (status === 401) return "SOCIAL_CREDENTIALS_EXPIRED";
  if (status >= 500 || code === "internal_error") return "SOCIAL_NETWORK_UNREACHABLE";
  return "SOCIAL_PUBLISH_REJECTED";
}

export interface TokenAnswer { accessToken: string; expiresIn: number; refreshToken: string; refreshExpiresIn: number; openId?: string; scope?: string }

/** Reads a token answer; undefined when it is not a complete one. */
export function tokenAnswer(body: unknown): TokenAnswer | undefined {
  const answer = asRecord(body);
  const accessToken = asString(answer["access_token"]);
  const refreshToken = asString(answer["refresh_token"]);
  const expiresIn = asNumber(answer["expires_in"]);
  const refreshExpiresIn = asNumber(answer["refresh_expires_in"]);
  if (!accessToken || !refreshToken || !(expiresIn! > 0) || !(refreshExpiresIn! > 0)) return undefined;
  const openId = asString(answer["open_id"]);
  const scope = asString(answer["scope"]);
  return { accessToken, refreshToken, expiresIn: expiresIn!, refreshExpiresIn: refreshExpiresIn!, ...(openId === undefined ? {} : { openId }), ...(scope === undefined ? {} : { scope }) };
}

/** Thin JSON client. Tokens travel only in a header or a form body; URLs and answers are never logged. */
export class TikTokApi {
  private readonly options: { fetch: FetchLike; requestTimeoutMs: number; deadline: RequestDeadline };
  constructor(options: { fetch: FetchLike; requestTimeoutMs: number; deadline: RequestDeadline }) { this.options = options; }

  private async request(path: string, init: RequestInit): Promise<{ status: number; body: unknown }> {
    const deadline = this.options.deadline(this.options.requestTimeoutMs);
    try {
      const response = await this.options.fetch(`${TIKTOK_API}${path}`, { ...init, redirect: "error", signal: deadline.signal });
      return { status: response.status, body: parseExact(await response.text()) };
    } catch { throw new SocialError("SOCIAL_NETWORK_UNREACHABLE"); }
    finally { deadline.cancel(); }
  }

  /** Returns the answer's `data`. */
  async call(method: "GET" | "POST", path: string, token: string, body?: unknown): Promise<Record<string, unknown>> {
    const { status, body: answer } = await this.request(path, { method,
      headers: { authorization: `Bearer ${token}`, ...(method === "GET" ? {} : { "content-type": "application/json; charset=UTF-8" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const code = asString(asRecord(asRecord(answer)["error"])["code"]);
    if (status !== 200 || code !== "ok") throw new SocialError(classify(status, code));
    return asRecord(asRecord(answer)["data"]);
  }

  /** The answer carries a NEW refresh token; the old one stops working. */
  async refresh(client: { key: string; secret: string }, refreshToken: string): Promise<TokenAnswer> {
    const { status, body } = await this.request("/oauth/token/", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_key: client.key, client_secret: client.secret, grant_type: "refresh_token", refresh_token: refreshToken }).toString() });
    if (status >= 500 || status === 429) throw new SocialError("SOCIAL_NETWORK_UNREACHABLE");
    const answer = tokenAnswer(body);
    if (answer === undefined) throw new SocialError(asRecord(body)["error"] === "invalid_grant" ? "SOCIAL_CREDENTIALS_EXPIRED" : "SOCIAL_TIKTOK_REFRESH_FAILED");
    return answer;
  }
}
