import type { FetchFn } from "./types.js";
import { SetupError } from "./types.js";

export interface JsonResult { status: number; body: unknown }

/**
 * One request, JSON answer. Network failures and unreadable answers become safe messages: request URLs (they may carry tokens)
 * and response bodies are never put into errors.
 */
export async function requestJson(fetchFn: FetchFn, url: string, init: RequestInit | undefined, what: string, timeoutMs = 30_000): Promise<JsonResult> {
  let response: Response;
  try { response = await fetchFn(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) }); } catch {
    throw new SetupError(`${what}: немає зв'язку або сервер не відповів. Перевірте інтернет і повторіть.`);
  }
  let body: unknown;
  try { body = await response.json(); } catch { body = undefined; }
  return { status: response.status, body };
}

export const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function formBody(params: Record<string, string>): { body: string; headers: Record<string, string> } {
  return { body: new URLSearchParams(params).toString(), headers: { "content-type": "application/x-www-form-urlencoded" } };
}
