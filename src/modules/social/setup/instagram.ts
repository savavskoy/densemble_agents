import { INSTAGRAM_API_VERSION } from "../connectors/instagram/api.js";
import { isProfessional } from "../connectors/instagram/index.js";
import { startCallback, newState } from "./callback.js";
import { askOrKeep, assertAccountNetwork, nonEmpty, openOrWarn } from "./common.js";
import { asRecord, formBody, requestJson } from "./http.js";
import type { SetupDeps } from "./types.js";
import { SetupError, requireAccountId, secretName } from "./types.js";

export const INSTAGRAM_SCOPES = [
  "instagram_business_basic", "instagram_business_content_publish", "instagram_business_manage_comments", "instagram_business_manage_insights",
] as const;
const AUTHORIZE = "https://www.instagram.com/oauth/authorize";
const CODE_EXCHANGE = "https://api.instagram.com/oauth/access_token";
const GRAPH = "https://graph.instagram.com";

function graphError(status: number, what: string): SetupError {
  if (status === 401 || status === 400 || status === 403) return new SetupError(`${what}: Instagram відхилив запит (перевірте Instagram App ID, App secret і зареєстровану адресу повернення). Нічого не збережено.`);
  return new SetupError(`${what}: Instagram повернув помилку ${status}. Нічого не збережено; повторіть пізніше.`);
}

/** The code exchange answers either flat or as `{ data: [ … ] }`; both are accepted. */
function shortTokenOf(body: unknown): Record<string, unknown> {
  const record = asRecord(body);
  return Array.isArray(record["data"]) ? asRecord(record["data"][0]) : record;
}

/**
 * `social-setup instagram <accountId>`: Business Login for Instagram in the browser, short-lived then long-lived token,
 * a professional account checked, secrets saved (the same names as Threads, plus `account_type`). Re-run renews.
 */
export async function setupInstagram(deps: SetupDeps, accountIdArg: string | undefined): Promise<void> {
  const accountId = requireAccountId(accountIdArg);
  assertAccountNetwork(deps, accountId, "instagram");
  const name = (suffix: string): string => secretName(accountId, suffix);
  const { out } = deps;
  out.line(`Підключення Instagram для облікового запису ${accountId}.`);
  const appId = await askOrKeep(deps, "Instagram App ID (App Dashboard → Instagram → API setup with Instagram business login)", await deps.secrets.get(name("app_id")), false, (v) => /^\d{5,}$/.test(v), "App ID складається лише з цифр.");
  const appSecret = await askOrKeep(deps, "Instagram App secret (ввід прихований)", await deps.secrets.get(name("app_secret")), true, nonEmpty, "Секрет не може бути порожнім і містити пробіли.");
  if (!deps.callback?.tlsCert || !deps.callback.tlsKey || !deps.callback.hostname) {
    throw new SetupError("Instagram потребує HTTPS callback із локальним доменним ім'ям, не localhost. Додайте --callback-host, --tls-cert, --tls-key і фіксований --port; кроки в INSTRUCTIONS.md (Setup).");
  }

  const state = newState();
  const session = await startCallback(state, deps.callback);
  let code: string;
  try {
    out.line(`Адреса повернення: ${session.redirectUri}`);
    out.line("Вона має бути додана в налаштуваннях застосунку (Business login settings → OAuth redirect URIs) точно в такому вигляді.");
    out.line("Порт випадковий; якщо мережа вимагає точного збігу, запустіть команду з --port <число> і зареєструйте цю адресу.");
    const authorize = `${AUTHORIZE}?${new URLSearchParams({
      client_id: appId, redirect_uri: session.redirectUri, scope: INSTAGRAM_SCOPES.join(","), response_type: "code", state,
    }).toString()}`;
    await openOrWarn(deps, authorize);
    out.line("Увійдіть у професійний обліковий запис Instagram і погодьте чотири дозволи. Чекаю на відповідь браузера...");
    code = await session.wait();
  } catch (error) { await session.close(); throw error; }

  const short = await requestJson(deps.fetch, CODE_EXCHANGE, {
    method: "POST",
    ...formBody({ client_id: appId, client_secret: appSecret, code, grant_type: "authorization_code", redirect_uri: session.redirectUri }),
  }, "Обмін коду на токен");
  const shortBody = shortTokenOf(short.body);
  const shortToken = shortBody["access_token"];
  const userId = shortBody["user_id"];
  if (short.status !== 200 || typeof shortToken !== "string" || shortToken === "" || (typeof userId !== "string" && typeof userId !== "number")) throw graphError(short.status, "Обмін коду на токен");

  const issuedAt = deps.clock.now();
  const long = await requestJson(deps.fetch, `${GRAPH}/access_token?${new URLSearchParams({
    grant_type: "ig_exchange_token", client_secret: appSecret, access_token: shortToken,
  }).toString()}`, undefined, "Обмін на довгий токен");
  const longBody = asRecord(long.body);
  const longToken = longBody["access_token"];
  const expiresIn = longBody["expires_in"];
  if (long.status !== 200 || typeof longToken !== "string" || longToken === "" || typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || !(expiresIn > 0)) throw graphError(long.status, "Обмін на довгий токен");

  const profile = await requestJson(deps.fetch, `${GRAPH}/${INSTAGRAM_API_VERSION}/me?fields=id,user_id,username,account_type`,
    { headers: { authorization: `Bearer ${longToken}` } }, "Перевірка власника токена");
  const identity = asRecord(profile.body);
  const resolvedId = typeof identity["user_id"] === "number" ? String(identity["user_id"]) : identity["user_id"];
  const scopedId = identity["id"];
  // The code exchange may return the app-scoped id (`id` of /me) or the professional account id (`user_id`); either confirms the owner.
  // It can also be an integer beyond JS's safe range; /me returns exact strings.
  const comparable = typeof userId === "string" || Number.isSafeInteger(userId);
  if (profile.status !== 200 || typeof resolvedId !== "string" || !/^\d+$/.test(resolvedId)
    || (comparable && resolvedId !== String(userId) && scopedId !== String(userId))) throw new SetupError("Instagram повернув інший обліковий запис або не підтвердив власника токена. Нічого не збережено.");
  const accountType = typeof identity["account_type"] === "string" ? identity["account_type"].toUpperCase() : undefined;
  if (!isProfessional(accountType)) {
    throw new SetupError("Це особистий обліковий запис Instagram, а API публікує лише в професійні. У застосунку Instagram: Налаштування → Тип облікового запису та інструменти → Перейти на професійний обліковий запис (бізнес або автор), потім запустіть цю команду ще раз. Нічого не збережено.");
  }
  const previous = await deps.secrets.get(name("user_id"));
  if (previous !== undefined && previous !== resolvedId) throw new SetupError("Вхід виконано в інший обліковий запис Instagram. Нічого не збережено; увійдіть у попередній або створіть новий account id.");

  const expiresAt = issuedAt + expiresIn * 1000;
  if (!Number.isFinite(expiresAt) || expiresAt > 8.64e15) throw graphError(400, "Строк дії токена");
  await deps.secrets.set({
    [name("access_token")]: longToken, [name("user_id")]: resolvedId,
    [name("token_issued_at")]: String(issuedAt), [name("token_expires_at")]: String(expiresAt),
    [name("app_id")]: appId, [name("app_secret")]: appSecret,
    // Not secret; it also tells `status` this account is Instagram (Threads stores the same other names).
    [name("account_type")]: accountType ?? "UNKNOWN",
  });
  const username = typeof identity["username"] === "string" ? ` (@${identity["username"]})` : "";
  out.line(`Готово${username}: довгий токен збережено. Дійсний до ${new Date(expiresAt).toISOString().slice(0, 10)} (приблизно ${Math.round(expiresIn / 86_400)} днів).`);
  out.line("Модуль поновлює токен сам приблизно за 20 днів до кінця. Якщо пропустити строк, запустіть цю команду ще раз.");
  out.line("Наступний крок: social_health, усі три можливості (публікація, історія, статистика) мають бути «готово».");
}
