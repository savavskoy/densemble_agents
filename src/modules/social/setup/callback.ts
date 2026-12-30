import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import type { RequestListener } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import type { CallbackOptions } from "./types.js";
import { SetupError } from "./types.js";

export const CALLBACK_HOST = "127.0.0.1";
export const CALLBACK_PATH = "/callback";
export const DEFAULT_CALLBACK_TIMEOUT_MS = 5 * 60_000;

/** PKCE verifier: 43 characters both Google and TikTok accept. */
export function newVerifier(): string { return randomBytes(32).toString("base64url"); }

export function newState(): string { return randomBytes(24).toString("base64url"); }

const PAGE = (text: string): string =>
  `<!doctype html><html lang="uk"><meta charset="utf-8"><title>Densemble social</title><body style="font-family:sans-serif;margin:3rem"><p>${text}</p></body></html>`;

export interface CallbackSession {
  /** `http://127.0.0.1:<port>/callback`: must be registered in the app when the network needs an exact match. */
  readonly redirectUri: string;
  /** Resolves with the authorization code, or rejects with a `SetupError` (denied, state mismatch, timeout). */
  wait(): Promise<string>;
  close(): Promise<void>;
}

/** One-shot local redirect receiver bound to 127.0.0.1 only; the `state` must match and only one callback is accepted. */
export async function startCallback(expectedState: string, options: CallbackOptions = {}): Promise<CallbackSession> {
  const hostname = options.hostname ?? CALLBACK_HOST;
  if (!/^[a-z0-9.-]+$/.test(hostname) || hostname.includes("..") || hostname.startsWith(".") || hostname.endsWith(".")) {
    throw new SetupError("Некоректне ім'я callback-хоста.");
  }
  const tls = options.tlsCert !== undefined || options.tlsKey !== undefined;
  if (tls && (!options.tlsCert || !options.tlsKey || isIP(hostname) !== 0 || hostname === "localhost" || hostname.endsWith(".localhost"))) {
    throw new SetupError("Для HTTPS callback потрібні --callback-host (локальне доменне ім'я), --tls-cert і --tls-key.");
  }
  if (!tls && hostname !== CALLBACK_HOST) throw new SetupError("Власне callback-ім'я потребує TLS-сертифікат і ключ.");
  const timeoutMs = options.timeoutMs ?? DEFAULT_CALLBACK_TIMEOUT_MS;
  let settle!: { ok(code: string): void; fail(error: SetupError): void };
  const outcome = new Promise<string>((ok, fail) => { settle = { ok, fail }; });
  outcome.catch(() => undefined); // never an unhandled rejection if nobody waits yet
  let host = "";
  let done = false;

  const listener: RequestListener = (request, response) => {
    const reply = (status: number, text: string): void => {
      response.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
        "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'", connection: "close" });
      response.end(PAGE(text));
    };
    if (request.headers.host !== host) return reply(400, "Невірний запит.");
    let url: URL;
    try { url = new URL(request.url ?? "/", `${tls ? "https" : "http"}://${host}`); } catch { return reply(400, "Невірний запит."); }
    if (url.host !== host) return reply(400, "Невірний запит.");
    if (request.method !== "GET" || url.pathname !== CALLBACK_PATH) return reply(404, "Не знайдено.");
    if (done) return reply(400, "Цей запит уже оброблено.");
    done = true;
    const fail = (message: string, shown: string): void => { reply(400, shown); settle.fail(new SetupError(message)); };
    if (url.searchParams.getAll("state").length !== 1 || url.searchParams.get("state") !== expectedState) {
      return fail("Параметр state не збігається: відповідь не від цього запуску. Нічого не збережено; спробуйте ще раз.", "Помилка безпеки (state). Поверніться в термінал.");
    }
    if (url.searchParams.get("error") !== null) {
      return fail("Доступ не надано (браузер повернув відмову). Нічого не збережено.", "Доступ не надано. Поверніться в термінал.");
    }
    const code = (url.searchParams.get("code") ?? "").replace(/#_$/, "");
    if (code === "" || url.searchParams.getAll("code").length !== 1) return fail("Відповідь без однозначного коду авторизації. Нічого не збережено.", "У відповіді немає коду. Поверніться в термінал.");
    reply(200, "Готово. Можна закрити цю вкладку і повернутися в термінал.");
    settle.ok(code);
  };
  let server: Server;
  try {
    server = tls
      ? createHttpsServer({ cert: await readFile(options.tlsCert!), key: await readFile(options.tlsKey!) }, listener)
      : createServer(listener);
  } catch { throw new SetupError("Не вдалося прочитати TLS-сертифікат/ключ. Перевірте шляхи, формат PEM і відповідність ключа."); }

  await new Promise<void>((ready, failed) => {
    server.once("error", () => failed(new SetupError("Не вдалося відкрити локальний порт для відповіді браузера (можливо, порт зайнятий).")));
    server.listen(options.port ?? 0, CALLBACK_HOST, ready);
  });
  const port = (server.address() as AddressInfo).port;
  host = `${hostname}:${port}`;

  let timer: NodeJS.Timeout | undefined;
  const close = (): Promise<void> => new Promise((closed) => {
    if (timer !== undefined) clearTimeout(timer);
    server.close(() => closed());
    server.closeIdleConnections();
    setTimeout(() => server.closeAllConnections(), 2_000).unref(); // let the last answer flush first
  });

  return {
    redirectUri: `${tls ? "https" : "http"}://${host}${CALLBACK_PATH}`,
    async wait() {
      timer = setTimeout(() => { done = true; settle.fail(new SetupError("Час очікування відповіді браузера минув. Нічого не збережено; запустіть команду ще раз.")); }, timeoutMs);
      try { return await outcome; } finally { await close(); }
    },
    close,
  };
}
