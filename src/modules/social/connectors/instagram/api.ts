import { SocialError } from "../../model/reasons.js";
import { asRecord, type FetchLike } from "../threads/api.js";

export { asNumber, asRecord, asString, type FetchLike } from "../threads/api.js";

/** Graph API version used for every versioned call (setup uses the same). */
export const INSTAGRAM_API_VERSION = "v27.0";
export const INSTAGRAM_AUTH_URL = "https://graph.instagram.com";
export const INSTAGRAM_BASE_URL = `${INSTAGRAM_AUTH_URL}/${INSTAGRAM_API_VERSION}`;

/**
 * Error from the Instagram API with a fixed code. `sent` is true when the request may have reached the network
 * (no answer, or a server error): for a publish or comment call that means the outcome is unknown.
 */
export class InstagramApiError extends SocialError {
  readonly status: number;
  readonly sent: boolean;
  constructor(code: string, status: number, sent: boolean) {
    super(code);
    this.name = "InstagramApiError";
    this.status = status;
    this.sent = sent;
  }
}

export interface ApiOptions {
  fetch: FetchLike;
  requestTimeoutMs: number;
  deadline?: (timeoutMs: number) => { signal: AbortSignal; cancel(): void };
}

type Params = Record<string, string | undefined>;

/** Maps an HTTP status and Graph error body to a fixed code. Never copies any message text. */
export function classify(status: number, body: unknown): string {
  const error = asRecord(asRecord(body)["error"]);
  const numeric = typeof error["code"] === "number" ? error["code"] : undefined;
  if (status === 401 || numeric === 190) return "SOCIAL_CREDENTIALS_EXPIRED";
  // 9 with subcode 2207042 is the 24-hour publishing limit; the others are call-rate limits.
  if (status === 429 || numeric === 4 || numeric === 9 || numeric === 17 || numeric === 32 || numeric === 613) return "SOCIAL_INSTAGRAM_RATE_LIMITED";
  if (status === 403 || numeric === 10 || (numeric !== undefined && numeric >= 200 && numeric <= 299)) return "SOCIAL_INSTAGRAM_PERMISSION_MISSING";
  if (status >= 500) return "SOCIAL_NETWORK_UNREACHABLE";
  return "SOCIAL_PUBLISH_REJECTED";
}

/** Graph says it may have failed only for now (codes 1, 2, -1 or `is_transient`): the request may still have taken effect. */
function transient(body: unknown): boolean {
  const error = asRecord(asRecord(body)["error"]);
  return error["is_transient"] === true || error["code"] === 1 || error["code"] === 2 || error["code"] === -1;
}

/** Thin JSON client for graph.instagram.com. The token travels as a Bearer header, never in a URL; URLs are never logged. */
export class InstagramApi {
  private readonly options: ApiOptions;
  constructor(options: ApiOptions) { this.options = options; }

  get(path: string, params: Params, token: string): Promise<unknown> { return this.call("GET", path, params, token); }
  post(path: string, params: Params, token: string): Promise<unknown> { return this.call("POST", path, params, token); }

  private async call(method: "GET" | "POST", path: string, params: Params, token: string): Promise<unknown> {
    const form = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value !== undefined) form.set(key, value);
    const url = `${path.startsWith("/refresh_access_token") ? INSTAGRAM_AUTH_URL : INSTAGRAM_BASE_URL}${path}`;
    let deadline: ReturnType<NonNullable<ApiOptions["deadline"]>> | undefined;
    try { deadline = this.options.deadline?.(this.options.requestTimeoutMs); }
    catch { throw new InstagramApiError("SOCIAL_INSTAGRAM_SCHEDULER_MISSING", 0, false); }
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    const init: RequestInit = { method, redirect: "error", headers, ...(deadline === undefined ? {} : { signal: deadline.signal }) };
    let target = url;
    if (method === "GET") target = `${url}?${form.toString()}`;
    else {
      init.body = form.toString();
      headers["content-type"] = "application/x-www-form-urlencoded";
    }
    try {
      let response: Response;
      try { response = await this.options.fetch(target, init); }
      catch { throw new InstagramApiError("SOCIAL_NETWORK_UNREACHABLE", 0, true); }
      let body: unknown;
      try { body = await response.json(); } catch { body = undefined; }
      if (response.ok) {
        if (body === undefined || asRecord(body)["error"] !== undefined) {
          throw new InstagramApiError(classify(response.status, body), response.status, true);
        }
        return body;
      }
      throw new InstagramApiError(classify(response.status, body), response.status,
        response.status >= 500 || response.status === 408 || transient(body));
    } finally { try { deadline?.cancel(); } catch { /* Cleanup must not change a known remote outcome. */ } }
  }
}
