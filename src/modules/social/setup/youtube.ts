import { createHash } from "node:crypto";
import { GOOGLE_TOKEN, YOUTUBE_API } from "../connectors/youtube/api.js";
import { newState, newVerifier, startCallback } from "./callback.js";
import { askOrKeep, assertAccountNetwork, nonEmpty, openOrWarn } from "./common.js";
import { asRecord, formBody, requestJson } from "./http.js";
import type { SetupDeps } from "./types.js";
import { SetupError, requireAccountId, secretName } from "./types.js";

/** Uploading, and reading the channel's own videos and figures. */
export const YOUTUBE_SCOPES = ["https://www.googleapis.com/auth/youtube.upload", "https://www.googleapis.com/auth/youtube.readonly"] as const;
const AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";

/** `social-setup youtube <accountId>`: Google login in the browser (desktop client, PKCE), the channel checked, secrets saved. */
export async function setupYouTube(deps: SetupDeps, accountIdArg: string | undefined): Promise<void> {
  const accountId = requireAccountId(accountIdArg);
  assertAccountNetwork(deps, accountId, "youtube");
  const name = (suffix: string): string => secretName(accountId, suffix);
  const { out } = deps;
  out.line(`Підключення YouTube для облікового запису ${accountId}.`);
  const clientId = await askOrKeep(deps, "Client ID (Google Cloud → Google Auth Platform → Clients, тип Desktop app)", await deps.secrets.get(name("client_id")), false,
    (value) => /^[\w-]+\.apps\.googleusercontent\.com$/.test(value), "Client ID закінчується на .apps.googleusercontent.com.");
  const clientSecret = await askOrKeep(deps, "Client secret (ввід прихований)", await deps.secrets.get(name("client_secret")), true, nonEmpty, "Секрет не може бути порожнім і містити пробіли.");

  const state = newState();
  const verifier = newVerifier();
  const session = await startCallback(state, deps.callback);
  let code: string;
  try {
    await openOrWarn(deps, `${AUTHORIZE}?${new URLSearchParams({
      client_id: clientId, redirect_uri: session.redirectUri, response_type: "code", scope: YOUTUBE_SCOPES.join(" "), state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", access_type: "offline", prompt: "consent",
    }).toString()}`);
    out.line("Увійдіть у Google, виберіть потрібний канал і погодьте обидва дозволи. Чекаю на відповідь браузера...");
    code = await session.wait();
  } catch (error) { await session.close(); throw error; }

  const issuedAt = deps.clock.now();
  const exchanged = await requestJson(deps.fetch, GOOGLE_TOKEN, { method: "POST",
    ...formBody({ client_id: clientId, client_secret: clientSecret, code, code_verifier: verifier, grant_type: "authorization_code", redirect_uri: session.redirectUri }) }, "Обмін коду на токен");
  const tokens = asRecord(exchanged.body);
  const accessToken = tokens["access_token"];
  const refreshToken = tokens["refresh_token"];
  if (exchanged.status !== 200 || typeof accessToken !== "string" || typeof refreshToken !== "string" || refreshToken === "") {
    throw new SetupError("Google відхилив запит (перевірте Client ID, Client secret і тип клієнта Desktop app). Нічого не збережено.");
  }
  // Google lets a person untick single permissions on the consent page.
  const granted = String(tokens["scope"] ?? "").split(" ");
  if (!YOUTUBE_SCOPES.every((scope) => granted.includes(scope))) throw new SetupError("Погоджено не всі дозволи YouTube. Нічого не збережено; запустіть команду ще раз і позначте обидва.");

  const answer = await requestJson(deps.fetch, `${YOUTUBE_API}/channels?part=id,snippet&mine=true`, { headers: { authorization: `Bearer ${accessToken}` } }, "Перевірка каналу");
  if (answer.status === 403) throw new SetupError("YouTube відхилив запит: увімкніть YouTube Data API v3 у цьому проєкті Google Cloud і повторіть. Нічого не збережено.");
  const items = asRecord(answer.body)["items"];
  const channel = asRecord(Array.isArray(items) ? items[0] : undefined);
  const channelId = channel["id"];
  if (answer.status !== 200 || typeof channelId !== "string" || channelId === "") throw new SetupError("У цього облікового запису Google немає каналу YouTube або його не вдалося прочитати. Нічого не збережено.");
  const previous = await deps.secrets.get(name("channel_id"));
  if (previous !== undefined && previous !== channelId) throw new SetupError("Вибрано інший канал YouTube. Нічого не збережено; виберіть попередній або створіть новий account id.");

  // Sent only for time-limited access: an app left in "Testing" gives 7 days. "0" replaces an earlier limit.
  const lifetime = tokens["refresh_token_expires_in"];
  const expiresAt = typeof lifetime === "number" && lifetime > 0 ? issuedAt + lifetime * 1000 : 0;
  await deps.secrets.set({
    [name("youtube_refresh_token")]: refreshToken, [name("channel_id")]: channelId, [name("client_id")]: clientId, [name("client_secret")]: clientSecret,
    [name("refresh_expires_at")]: String(expiresAt),
  });
  const title = asRecord(channel["snippet"])["title"];
  out.line(`Готово: канал ${typeof title === "string" ? `«${title}»` : channelId} підключено.`);
  if (expiresAt > 0) out.warn(`Цей доступ діє лише до ${new Date(expiresAt).toISOString().slice(0, 10)}: застосунок Google у статусі Testing. Натисніть Publish app у Google Auth Platform → Audience і запустіть команду ще раз.`);
  out.line("Наступний крок: social_health.");
}
