import { startCallback, newState } from "./callback.js";
import { askOrKeep, assertAccountNetwork, nonEmpty, openOrWarn } from "./common.js";
import { asRecord, formBody, requestJson } from "./http.js";
import type { SetupDeps } from "./types.js";
import { SetupError, requireAccountId, secretName } from "./types.js";

export const THREADS_SCOPES = ["threads_basic", "threads_content_publish", "threads_manage_insights"] as const;
const AUTHORIZE = "https://threads.com/oauth/authorize";
const GRAPH = "https://graph.threads.com";

function graphError(status: number, what: string): SetupError {
  if (status === 401 || status === 400 || status === 403) return new SetupError(`${what}: Threads відхилив запит (перевірте App ID, App secret і зареєстровану адресу повернення). Нічого не збережено.`);
  return new SetupError(`${what}: Threads повернув помилку ${status}. Нічого не збережено; повторіть пізніше.`);
}

/** `social-setup threads <accountId>`: OAuth in the browser, short-lived then long-lived token, secrets saved. Re-run renews. */
export async function setupThreads(deps: SetupDeps, accountIdArg: string | undefined): Promise<void> {
  const accountId = requireAccountId(accountIdArg);
  assertAccountNetwork(deps, accountId, "threads");
  const name = (suffix: string): string => secretName(accountId, suffix);
  const { out } = deps;
  out.line(`Підключення Threads для облікового запису ${accountId}.`);
  const appId = await askOrKeep(deps, "Threads App ID (видно в App settings, Basic)", await deps.secrets.get(name("app_id")), false, (v) => /^\d{5,}$/.test(v), "App ID складається лише з цифр.");
  const appSecret = await askOrKeep(deps, "Threads App secret (ввід прихований)", await deps.secrets.get(name("app_secret")), true, nonEmpty, "Секрет не може бути порожнім і містити пробіли.");
  if (!deps.callback?.tlsCert || !deps.callback.tlsKey || !deps.callback.hostname) {
    throw new SetupError("Threads потребує HTTPS callback із локальним доменним ім'ям, не localhost. Додайте --callback-host, --tls-cert, --tls-key і фіксований --port; кроки в INSTRUCTIONS.md (Setup).");
  }

  const state = newState();
  const session = await startCallback(state, deps.callback);
  let code: string;
  try {
    out.line(`Адреса повернення: ${session.redirectUri}`);
    out.line("Вона має бути додана в налаштуваннях застосунку Threads (Redirect callback URLs) точно в такому вигляді.");
    out.line("Порт випадковий; якщо мережа вимагає точного збігу, запустіть команду з --port <число> і зареєструйте цю адресу.");
    const authorize = `${AUTHORIZE}?${new URLSearchParams({
      client_id: appId, redirect_uri: session.redirectUri, scope: THREADS_SCOPES.join(","), response_type: "code", state,
    }).toString()}`;
    await openOrWarn(deps, authorize);
    out.line("Увійдіть у Threads і погодьте три дозволи. Чекаю на відповідь браузера...");
    code = await session.wait();
  } catch (error) { await session.close(); throw error; }

  const short = await requestJson(deps.fetch, `${GRAPH}/oauth/access_token`, {
    method: "POST",
    ...formBody({ client_id: appId, client_secret: appSecret, code, grant_type: "authorization_code", redirect_uri: session.redirectUri }),
  }, "Обмін коду на токен");
  const shortBody = asRecord(short.body);
  const shortToken = shortBody["access_token"];
  const userId = shortBody["user_id"];
  if (short.status !== 200 || typeof shortToken !== "string" || shortToken === "" || (typeof userId !== "string" && typeof userId !== "number")) throw graphError(short.status, "Обмін коду на токен");

  const issuedAt = deps.clock.now();
  const long = await requestJson(deps.fetch, `${GRAPH}/access_token?${new URLSearchParams({
    grant_type: "th_exchange_token", client_secret: appSecret, access_token: shortToken,
  }).toString()}`, undefined, "Обмін на довгий токен");
  const longBody = asRecord(long.body);
  const longToken = longBody["access_token"];
  const expiresIn = longBody["expires_in"];
  if (long.status !== 200 || typeof longToken !== "string" || longToken === "" || typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || !(expiresIn > 0)) throw graphError(long.status, "Обмін на довгий токен");

  const profile = await requestJson(deps.fetch, `${GRAPH}/v1.0/me?fields=id,username`,
    { headers: { authorization: `Bearer ${longToken}` } }, "Перевірка власника токена");
  const identity = asRecord(profile.body);
  const resolvedId = identity["id"];
  // The token exchange can return an integer beyond JS's safe range; /me returns an exact string.
  const comparable = typeof userId === "string" || Number.isSafeInteger(userId);
  if (profile.status !== 200 || typeof resolvedId !== "string" || !/^\d+$/.test(resolvedId)
    || (comparable && resolvedId !== String(userId))) throw new SetupError("Threads повернув інший профіль або не підтвердив власника токена. Нічого не збережено.");
  const previous = await deps.secrets.get(name("user_id"));
  if (previous !== undefined && previous !== resolvedId) throw new SetupError("Вхід виконано в інший Threads-профіль. Нічого не збережено; увійдіть у попередній профіль або створіть новий account id.");

  const expiresAt = issuedAt + expiresIn * 1000;
  if (!Number.isFinite(expiresAt) || expiresAt > 8.64e15) throw graphError(400, "Строк дії токена");
  await deps.secrets.set({
    [name("access_token")]: longToken, [name("user_id")]: resolvedId,
    [name("token_issued_at")]: String(issuedAt), [name("token_expires_at")]: String(expiresAt),
    [name("app_id")]: appId, [name("app_secret")]: appSecret,
  });
  out.line(`Готово: довгий токен збережено. Дійсний до ${new Date(expiresAt).toISOString().slice(0, 10)} (приблизно ${Math.round(expiresIn / 86_400)} днів).`);
  out.line("Модуль поновлює токен сам приблизно за 20 днів до кінця. Якщо пропустити строк, запустіть цю команду ще раз.");
  out.line("Наступний крок: social_health, усі три можливості (публікація, історія, статистика) мають бути «готово».");
}
