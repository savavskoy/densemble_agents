import { startCallback, newState } from "./callback.js";
import { askOrKeep, assertAccountNetwork, nonEmpty, openOrWarn } from "./common.js";
import { asRecord, formBody, requestJson } from "./http.js";
import type { SetupDeps } from "./types.js";
import { SetupError, requireAccountId, secretName } from "./types.js";

export const LINKEDIN_SCOPE = "openid profile w_member_social";
const AUTHORIZE = "https://www.linkedin.com/oauth/v2/authorization";
const TOKEN = "https://www.linkedin.com/oauth/v2/accessToken";
const USERINFO = "https://api.linkedin.com/v2/userinfo";

function failure(status: number, what: string): SetupError {
  if (status === 400 || status === 401 || status === 403) return new SetupError(`${what}: LinkedIn відхилив запит (перевірте Client ID, Client secret, продукти застосунку й адресу повернення). Нічого не збережено.`);
  return new SetupError(`${what}: LinkedIn повернув помилку ${status}. Нічого не збережено; повторіть пізніше.`);
}

/** `social-setup linkedin <accountId>`: 3-legged OAuth, person id and display name from OpenID userinfo. Re-run renews. */
export async function setupLinkedIn(deps: SetupDeps, accountIdArg: string | undefined): Promise<void> {
  const accountId = requireAccountId(accountIdArg);
  assertAccountNetwork(deps, accountId, "linkedin");
  const name = (suffix: string): string => secretName(accountId, suffix);
  const { out } = deps;
  out.line(`Підключення LinkedIn для облікового запису ${accountId}.`);
  const clientId = await askOrKeep(deps, "LinkedIn Client ID", await deps.secrets.get(name("client_id")), false, nonEmpty, "Client ID не може бути порожнім і містити пробіли.");
  const clientSecret = await askOrKeep(deps, "LinkedIn Client secret (ввід прихований)", await deps.secrets.get(name("client_secret")), true, nonEmpty, "Секрет не може бути порожнім і містити пробіли.");

  const state = newState();
  const session = await startCallback(state, deps.callback);
  let code: string;
  try {
    out.line(`Адреса повернення: ${session.redirectUri}`);
    out.line("Додайте її в застосунку LinkedIn (Auth, Authorized redirect URLs for your app) точно в такому вигляді.");
    out.line("Порт випадковий; якщо LinkedIn вимагає точного збігу, запустіть команду з --port <число> і зареєструйте цю адресу.");
    const authorize = `${AUTHORIZE}?${new URLSearchParams({
      response_type: "code", client_id: clientId, redirect_uri: session.redirectUri, state, scope: LINKEDIN_SCOPE,
    }).toString()}`;
    await openOrWarn(deps, authorize);
    out.line("Увійдіть у LinkedIn і дозвольте доступ. Чекаю на відповідь браузера...");
    code = await session.wait();
  } catch (error) { await session.close(); throw error; }

  const issuedAt = deps.clock.now();
  const token = await requestJson(deps.fetch, TOKEN, {
    method: "POST",
    ...formBody({ grant_type: "authorization_code", code, client_id: clientId, client_secret: clientSecret, redirect_uri: session.redirectUri }),
  }, "Обмін коду на токен");
  const tokenBody = asRecord(token.body);
  const accessToken = tokenBody["access_token"];
  const expiresIn = tokenBody["expires_in"];
  if (token.status !== 200 || typeof accessToken !== "string" || accessToken === "" || typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || !(expiresIn > 0)) throw failure(token.status, "Обмін коду на токен");

  const info = await requestJson(deps.fetch, USERINFO, { headers: { authorization: `Bearer ${accessToken}` } }, "Запит профілю");
  const infoBody = asRecord(info.body);
  const personId = infoBody["sub"];
  if (info.status !== 200 || typeof personId !== "string" || personId === "") throw failure(info.status, "Запит профілю");
  const previous = await deps.secrets.get(name("person_id"));
  if (previous !== undefined && previous !== personId) throw new SetupError("Вхід виконано в інший LinkedIn-профіль. Нічого не збережено; увійдіть у попередній профіль або створіть новий account id.");
  const given = typeof infoBody["given_name"] === "string" ? infoBody["given_name"] : "";
  const family = typeof infoBody["family_name"] === "string" ? infoBody["family_name"] : "";
  const displayName = (typeof infoBody["name"] === "string" && infoBody["name"] !== "" ? infoBody["name"] : `${given} ${family}`).trim();

  const expiresAt = issuedAt + expiresIn * 1000;
  if (!Number.isFinite(expiresAt) || expiresAt > 8.64e15) throw failure(400, "Строк дії токена");
  await deps.secrets.set({
    [name("access_token")]: accessToken, [name("person_id")]: personId, [name("expires_at")]: String(expiresAt),
    [name("client_id")]: clientId, [name("client_secret")]: clientSecret,
  });
  out.line(`Готово: доступ збережено. Дійсний до ${new Date(expiresAt).toISOString().slice(0, 10)} (приблизно ${Math.round(expiresIn / 86_400)} днів).`);
  if (displayName === "") out.warn("LinkedIn не повернув ім'я. Вкажіть у displayName облікового запису ваші ім'я та прізвище так, як у профілі LinkedIn.");
  else out.line(`Імпорт експорту даних звіряє ім'я: у modules.social.settings облікового запису ${accountId} поставте displayName: ${JSON.stringify(displayName)}.`);
  out.line("LinkedIn не дає поновлювати токен автоматично: повторіть цю команду до завершення строку (приблизно за 60 днів).");
  out.line("Наступний крок: social_health.");
}
