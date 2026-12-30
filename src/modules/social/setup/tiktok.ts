import { createHash } from "node:crypto";
import { TIKTOK_API, tokenAnswer } from "../connectors/tiktok/api.js";
import { newState, newVerifier, startCallback } from "./callback.js";
import { askOrKeep, assertAccountNetwork, confirm, nonEmpty, openOrWarn } from "./common.js";
import { formBody, requestJson } from "./http.js";
import type { SetupDeps } from "./types.js";
import { SetupError, requireAccountId, secretName } from "./types.js";

const AUTHORIZE = "https://www.tiktok.com/v2/auth/authorize/";
const READ_SCOPES = ["user.info.basic", "user.info.stats", "video.list"] as const;

/** `social-setup tiktok <accountId>`: TikTok login in the browser (Login Kit for Desktop, PKCE), secrets saved. */
export async function setupTikTok(deps: SetupDeps, accountIdArg: string | undefined): Promise<void> {
  const accountId = requireAccountId(accountIdArg);
  assertAccountNetwork(deps, accountId, "tiktok");
  const name = (suffix: string): string => secretName(accountId, suffix);
  const { out } = deps;
  out.line(`Підключення TikTok для облікового запису ${accountId}.`);
  const clientKey = await askOrKeep(deps, "Client key (developers.tiktok.com → Manage apps)", await deps.secrets.get(name("client_key")), false, (value) => /^\w+$/.test(value), "Client key складається з літер і цифр.");
  const clientSecret = await askOrKeep(deps, "Client secret (ввід прихований)", await deps.secrets.get(name("client_secret")), true, nonEmpty, "Секрет не може бути порожнім і містити пробіли.");
  // TikTok refuses the whole login when the app lacks a scope, so direct posting is asked for only when wanted.
  const direct = await confirm(deps, "Додати пряму публікацію (без аудиту застосунку вона лише приватна)? Чернетки працюють і без неї");
  const scopes = [...READ_SCOPES, "video.upload", ...(direct ? ["video.publish"] : [])];

  const state = newState();
  const verifier = newVerifier();
  const session = await startCallback(state, deps.callback);
  let code: string;
  try {
    out.line(`Адреса повернення: ${session.redirectUri}`);
    out.line("У застосунку TikTok (Login Kit → Desktop → Redirect URI) має бути ця адреса або http://127.0.0.1:*/callback.");
    await openOrWarn(deps, `${AUTHORIZE}?${new URLSearchParams({
      client_key: clientKey, scope: scopes.join(","), response_type: "code", redirect_uri: session.redirectUri, state,
      // TikTok's own rule: the challenge is hex, not the usual base64url.
      code_challenge: createHash("sha256").update(verifier).digest("hex"), code_challenge_method: "S256",
    }).toString()}`);
    out.line("Увійдіть у TikTok і погодьте всі дозволи. Чекаю на відповідь браузера...");
    code = await session.wait();
  } catch (error) { await session.close(); throw error; }

  const answer = await requestJson(deps.fetch, `${TIKTOK_API}/oauth/token/`, { method: "POST",
    ...formBody({ client_key: clientKey, client_secret: clientSecret, code, code_verifier: verifier, grant_type: "authorization_code", redirect_uri: session.redirectUri }) }, "Обмін коду на токен");
  const tokens = tokenAnswer(answer.body);
  if (answer.status !== 200 || tokens?.openId === undefined) throw new SetupError("TikTok відхилив запит (перевірте Client key, Client secret і адресу повернення). Нічого не збережено.");
  const granted = (tokens.scope ?? "").split(",");
  const refused = scopes.filter((scope) => !granted.includes(scope));
  if (refused.length > 0) throw new SetupError(`Не надано дозволи: ${refused.join(", ")}. Нічого не збережено; запустіть команду ще раз і погодьте всі.`);
  const previous = await deps.secrets.get(name("open_id"));
  if (previous !== undefined && previous !== tokens.openId) throw new SetupError("Вхід виконано в інший обліковий запис TikTok. Нічого не збережено; увійдіть у попередній або створіть новий account id.");

  // The access token lives two hours, so only the refresh token is kept; the module exchanges it on first use.
  await deps.secrets.set({
    [name("tiktok_refresh_token")]: tokens.refreshToken, [name("client_key")]: clientKey, [name("client_secret")]: clientSecret,
    [name("open_id")]: tokens.openId, [name("scope")]: granted.join(","),
  });
  out.line("Готово: TikTok підключено. Модуль поновлює доступ сам; якщо сервіс не працював понад пів року, запустіть цю команду ще раз.");
  out.line(direct ? "Для прямої публікації додайте в options облікового запису mode: \"direct\" і privacy. Без цього відео приходитиме чернеткою."
    : "Відео приходитиме чернеткою у «Вхідні» застосунку TikTok.");
  out.line("Наступний крок: social_health.");
}
