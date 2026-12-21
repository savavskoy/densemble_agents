import { SocialError } from "../../model/reasons.js";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export const THREADS_BASE_URL = "https://graph.threads.com/v1.0";
export const THREADS_AUTH_URL = "https://graph.threads.com";

/**
 * Error from the Threads API with a fixed code. `sent` is true when the request may have reached the network
 * (no answer, or a server error): for a publish call that means the outcome is unknown.
 */
export class ThreadsApiError extends SocialError {
  readonly status: number;
  readonly sent: boolean;
  constructor(code: string, status: number, sent: boolean) {
    super(code);
    this.name = "ThreadsApiError";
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
  const error = typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined;
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  const numeric = typeof code === "number" ? code : undefined;
  if (status === 401 || numeric === 190) return "SOCIAL_CREDENTIALS_EXPIRED";
  if (status === 429 || numeric === 4 || numeric === 17 || numeric === 32 || numeric === 613) return "SOCIAL_THREADS_RATE_LIMITED";
  if (status === 403 || numeric === 10 || (numeric !== undefined && numeric >= 200 && numeric <= 299)) return "SOCIAL_THREADS_PERMISSION_MISSING";
  if (status >= 500) return "SOCIAL_NETWORK_UNREACHABLE";
  return "SOCIAL_PUBLISH_REJECTED";
}

/** Thin JSON client. The token travels in the query (GET) or form body (POST), as the docs show; URLs are never logged. */
export class ThreadsApi {
  private readonly options: ApiOptions;
  constructor(options: ApiOptions) { this.options = options; }

  get(path: string, params: Params, token?: string): Promise<unknown> { return this.call("GET", path, params, token); }
  post(path: string, params: Params, token?: string): Promise<unknown> { return this.call("POST", path, params, token); }

  private async call(method: "GET" | "POST", path: string, params: Params, token?: string): Promise<unknown> {
    const form = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value !== undefined) form.set(key, value);
    if (token !== undefined) form.set("access_token", token);
    const base = path.startsWith("/oauth") || path.startsWith("/access_token") || path.startsWith("/refresh_access_token")
      ? THREADS_AUTH_URL : THREADS_BASE_URL;
    const url = `${base}${path}`;
    let deadline: ReturnType<NonNullable<ApiOptions["deadline"]>> | undefined;
    try { deadline = this.options.deadline?.(this.options.requestTimeoutMs); }
    catch { throw new ThreadsApiError("SOCIAL_THREADS_SCHEDULER_MISSING", 0, false); }
    const init: RequestInit = { method, redirect: "error", ...(deadline === undefined ? {} : { signal: deadline.signal }) };
    let target = url;
    if (method === "GET") target = `${url}?${form.toString()}`;
    else {
      init.body = form.toString();
      init.headers = { "content-type": "application/x-www-form-urlencoded" };
    }
    try {
      let response: Response;
      try { response = await this.options.fetch(target, init); }
      catch { throw new ThreadsApiError("SOCIAL_NETWORK_UNREACHABLE", 0, true); }
      let body: unknown;
      try { body = await response.json(); } catch { body = undefined; }
      if (response.ok) {
        if (body === undefined || asRecord(body)["error"] !== undefined) {
          throw new ThreadsApiError(classify(response.status, body), response.status, true);
        }
        return body;
      }
      throw new ThreadsApiError(classify(response.status, body), response.status, response.status >= 500 || response.status === 408);
    } finally { try { deadline?.cancel(); } catch { /* Cleanup must not change a known remote outcome. */ } }
  }
}

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : typeof value === "number" ? String(value) : undefined;
}
export function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
