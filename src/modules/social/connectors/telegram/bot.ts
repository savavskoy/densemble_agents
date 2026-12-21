/** Thin Bot API client over an injected `fetch`. Never exposes the token or raw network error text. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
/** The host arms and cancels this deadline through the core scheduler. */
export type RequestDeadline = (timeoutMs: number) => { signal: AbortSignal; cancel(): void };

export type BotResult =
  | { kind: "ok"; result: unknown }
  /** Telegram answered and said no: the request definitely had no effect. */
  | { kind: "api_error"; httpStatus: number; errorCode: number; description: string; retryAfter?: number }
  /**
   * No usable answer. `sent: false` only when the connection itself failed, so Telegram never saw the request;
   * otherwise it may have been processed (timeout, reset, 5xx, garbage). `reason` is a fixed, token-free label.
   */
  | { kind: "ambiguous"; sent: boolean; reason: string };

/** Errors raised before any byte of the request reached Telegram: DNS, refused or unreachable, connect timeout. */
const UNSENT_CODES = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN", "UND_ERR_CONNECT_TIMEOUT",
]);

/** The first system/undici error code in the `cause` chain; only fixed upper-case codes, never messages. */
function transportCode(error: unknown): string | undefined {
  for (let item = error, depth = 0; item !== null && typeof item === "object" && depth < 5; depth += 1) {
    const code = (item as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code)) return code;
    item = (item as { cause?: unknown }).cause;
  }
  return undefined;
}

const ambiguous = (reason: string): BotResult => ({ kind: "ambiguous", sent: true, reason });

export class BotClient {
  private readonly token: string;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private readonly deadline: RequestDeadline | undefined;
  constructor(token: string, fetchFn: FetchLike, timeoutMs: number, deadline?: RequestDeadline) {
    this.token = token; this.fetchFn = fetchFn; this.timeoutMs = timeoutMs;
    this.deadline = deadline;
  }

  async call(method: string, body: Record<string, unknown> | FormData): Promise<BotResult> {
    let timer: ReturnType<RequestDeadline> | undefined;
    try {
      timer = this.deadline?.(this.timeoutMs);
      return await this.request(method, body, timer?.signal);
    } catch {
      return ambiguous("call_failed");
    } finally {
      try { timer?.cancel(); } catch { /* Cleanup must not replace a confirmed outcome. */ }
    }
  }

  private async request(method: string, body: Record<string, unknown> | FormData, signal?: AbortSignal): Promise<BotResult> {
    const init: RequestInit = { method: "POST", redirect: "error", ...(signal === undefined ? {} : { signal }) };
    if (body instanceof FormData) init.body = body;
    else { init.body = JSON.stringify(body); init.headers = { "content-type": "application/json" }; }
    let response: Response;
    try {
      response = await this.fetchFn(`https://api.telegram.org/bot${this.token}/${method}`, init);
    } catch (error) {
      if (signal?.aborted) return ambiguous("deadline");
      const code = transportCode(error);
      return { kind: "ambiguous", sent: code === undefined || !UNSENT_CODES.has(code), reason: `fetch:${code ?? "unknown"}` };
    }
    let json: unknown;
    try { json = await response.json(); } catch { return ambiguous(`bad_body:${response.status}`); }
    if (typeof json !== "object" || json === null) return ambiguous(`bad_body:${response.status}`);
    const data = json as { ok?: unknown; result?: unknown; error_code?: unknown; description?: unknown; parameters?: { retry_after?: unknown } };
    if (response.status >= 500) return ambiguous(`http:${response.status}`);
    if (data.ok === true) return response.ok ? { kind: "ok", result: data.result } : ambiguous(`http:${response.status}`);
    const errorCode = typeof data.error_code === "number" ? data.error_code : response.status;
    // A 5xx may have been processed before the failure: treat as ambiguous, never as a definite refusal.
    if (errorCode >= 500 || response.status >= 500) return ambiguous(`http:${response.status}`);
    if (data.ok !== false || !Number.isInteger(errorCode) || errorCode < 400 || errorCode >= 500) return ambiguous(`http:${response.status}`);
    const retry = data.parameters?.retry_after;
    return {
      kind: "api_error", httpStatus: response.status, errorCode,
      description: typeof data.description === "string" ? data.description.toLowerCase() : "",
      ...(typeof retry === "number" ? { retryAfter: retry } : {}),
    };
  }
}
