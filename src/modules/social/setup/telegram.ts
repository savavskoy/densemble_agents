import { createGramJsReader, TelegramReaderError } from "../connectors/telegram/reader.js";
import { askOrKeep, assertAccountNetwork, confirm } from "./common.js";
import { asRecord, requestJson } from "./http.js";
import { gramJsLogin } from "./telegram-login.js";
import type { SetupDeps } from "./types.js";
import { SetupError, requireAccountId, secretName } from "./types.js";

/** Same pattern the connector accepts for the channel. */
export const CHANNEL_PATTERN = /^(@[A-Za-z][A-Za-z0-9_]{4,31}|-100\d{5,})$/;
const TOKEN_PATTERN = /^\d{3,}:[A-Za-z0-9_-]{20,}$/;

type Bot = (method: string, params: Record<string, unknown>) => Promise<{ status: number; ok: boolean; result: Record<string, unknown>; code: number | undefined }>;

function botClient(deps: SetupDeps, token: string): Bot {
  return async (method, params) => {
    const { status, body } = await requestJson(deps.fetch, `https://api.telegram.org/bot${token}/${method}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(params),
    }, "Запит до Telegram");
    const record = asRecord(body);
    const code = typeof record["error_code"] === "number" ? record["error_code"] : undefined;
    return { status, ok: record["ok"] === true, result: asRecord(record["result"]), code };
  };
}

const READER_MESSAGES: Record<string, string> = {
  session_lost: "Сесія не діє: запустіть команду ще раз і пройдіть вхід заново.",
  banned: "Telegram заблокував цей акаунт. Використайте інший запасний акаунт.",
  not_member: "Запасний акаунт не бачить канал: підпишіть його на канал і запустіть команду ще раз (або перевірте social_health).",
  flood_wait: "Telegram просить зачекати; перевірка читача пізніше через social_health.",
  network: "Немає зв'язку з Telegram під час перевірки читача; перевірте пізніше через social_health.",
  other: "Не вдалося перевірити читача; перевірте пізніше через social_health.",
};

/** `social-setup telegram <accountId>`: bot token + channel (publishing), optional reader session (history). Safe to re-run. */
export async function setupTelegram(deps: SetupDeps, accountIdArg: string | undefined): Promise<void> {
  const accountId = requireAccountId(accountIdArg);
  assertAccountNetwork(deps, accountId, "telegram");
  const name = (suffix: string): string => secretName(accountId, suffix);
  const { out } = deps;
  out.line(`Підключення Telegram для облікового запису ${accountId}.`);

  const token = await askOrKeep(deps, "Токен бота від @BotFather (ввід прихований)", await deps.secrets.get(name("bot_token")), true, (v) => TOKEN_PATTERN.test(v), "Токен має вигляд 123456:ABC... Перевірте, що скопіювали його повністю.");
  const bot = botClient(deps, token);
  const me = await bot("getMe", {});
  const botId = me.result["id"];
  if (!me.ok || typeof botId !== "number") throw new SetupError("Telegram не прийняв токен бота (getMe). Нічого не збережено; перевірте токен у @BotFather.");
  out.line(`Токен прийнято: бот @${typeof me.result["username"] === "string" ? me.result["username"] : "?"}.`);

  const channel = await askOrKeep(deps, "Канал: @username публічного або числовий id виду -100... приватного", await deps.secrets.get(name("channel")), false, (v) => CHANNEL_PATTERN.test(v), "Очікую @username (5-32 символи) або id виду -100...");
  const chat = await bot("getChat", { chat_id: channel });
  if (!chat.ok) throw new SetupError("Telegram не знайшов канал, або бот його не бачить. Додайте бота в адміністратори каналу і повторіть. Нічого не збережено.");
  if (chat.result["type"] !== "channel") throw new SetupError("Це не канал (потрібен саме канал, а не група чи чат). Нічого не збережено.");
  const member = await bot("getChatMember", { chat_id: channel, user_id: botId });
  const status = member.result["status"];
  const mayPost = status === "creator" || (status === "administrator" && member.result["can_post_messages"] === true);
  if (!member.ok || !mayPost) throw new SetupError("Бот не адміністратор каналу або в нього немає права «Публікація повідомлень». Виправте в Керуванні каналом і повторіть. Нічого не збережено.");
  out.line("Канал знайдено, бот має право публікувати.");

  const readerEntries = await confirm(deps, "Підключити читача історії й статистики (запасний акаунт Telegram, не основний)?")
    ? await setupReader(deps, accountId, channel) : {};
  await deps.secrets.set({ [name("bot_token")]: token, [name("channel")]: channel, ...readerEntries });
  out.line("Збережено: токен бота, канал і введені дані читача.");
  out.line(`Канал також можна вказати в налаштуваннях облікового запису: options.channel = "${channel}" (конектор бере спершу options, потім збережений канал).`);
  out.line("Наступний крок: social_health, публікація має бути «ready».");
}

async function setupReader(deps: SetupDeps, accountId: string, channel: string): Promise<Record<string, string>> {
  const name = (suffix: string): string => secretName(accountId, suffix);
  const { out } = deps;
  const hasSession = await deps.secrets.get(name("reader_session")) !== undefined;
  if (hasSession && !(await confirm(deps, "Сесія читача вже є. Замінити (наприклад, якщо її втрачено)?"))) { out.line("Залишаю наявну сесію читача."); return {}; }
  out.line("Читач має бути окремим акаунтом, на запасний номер, підписаним на канал, без прав адміністратора.");
  out.line("api_id і api_hash беруться на https://my.telegram.org (API development tools) з цього ж акаунта.");
  const apiIdText = await askOrKeep(deps, "api_id", await deps.secrets.get(name("reader_api_id")), false, (v) => /^\d{1,12}$/.test(v), "api_id складається лише з цифр.");
  const apiHash = await askOrKeep(deps, "api_hash (ввід прихований)", await deps.secrets.get(name("reader_api_hash")), true, (v) => /^[0-9a-fA-F]{32}$/.test(v), "api_hash має 32 шістнадцяткові символи.");
  const apiId = Number(apiIdText);

  const session = await (deps.telegramLogin ?? gramJsLogin)({ apiId, apiHash, prompt: deps.prompt, out });
  if (session === "") throw new SetupError("Вхід не дав сесії. Нічого не збережено.");
  const reader = (deps.readerFactory ?? createGramJsReader)({ apiId, apiHash, session }, channel);
  try { await reader.check(); out.line("Читач бачить канал."); } catch (error) {
    const kind = error instanceof TelegramReaderError ? error.kind : "other";
    out.warn(READER_MESSAGES[kind] ?? READER_MESSAGES["other"] as string);
  } finally { await reader.close().catch(() => undefined); }
  out.line("Не користуйтеся цим акаунтом у застосунку Telegram одночасно з модулем.");
  return { [name("reader_api_id")]: String(apiId), [name("reader_api_hash")]: apiHash, [name("reader_session")]: session };
}
