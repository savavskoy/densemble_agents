import { mapLibraryError } from "../connectors/telegram/reader.js";
import type { TelegramLoginParams } from "./types.js";
import { SetupAborted, SetupError } from "./types.js";

interface LoginClient {
  start(params: {
    phoneNumber: () => Promise<string>;
    phoneCode: () => Promise<string>;
    password: () => Promise<string>;
    onError: (error: Error) => Promise<boolean>;
  }): Promise<unknown>;
  disconnect(): Promise<unknown>;
  setLogLevel(level: unknown): void;
  session: { save(): string };
}

/**
 * Interactive GramJS login (library `telegram`, loaded lazily like the connector's reader). Phone, code and 2FA password are read
 * hidden; the result is the `StringSession` string. The connector's reader module has no login flow, so this is the only addition.
 */
export async function gramJsLogin(params: TelegramLoginParams): Promise<string> {
  let failure: unknown;
  let client: LoginClient | undefined;
  try {
    const lib = await import("telegram");
    client = new lib.TelegramClient(new lib.sessions.StringSession(""), params.apiId, params.apiHash, {
      connectionRetries: 2, autoReconnect: false,
    }) as unknown as LoginClient;
    client.setLogLevel("none");
    await client.start({
      phoneNumber: () => params.prompt("Номер телефону запасного акаунта (з кодом країни, ввід прихований):", { hidden: true }),
      phoneCode: () => params.prompt("Код, який надійшов у Telegram (ввід прихований):", { hidden: true }),
      password: () => params.prompt("Пароль двоетапної перевірки (ввід прихований):", { hidden: true }),
      onError: async (error) => { failure = error; return true; },
    });
    return client.session.save();
  } catch (error) {
    if (failure instanceof SetupAborted || error instanceof SetupAborted) throw new SetupAborted();
    const kind = mapLibraryError(failure ?? error).kind;
    if (kind === "banned") throw new SetupError("Telegram повідомив, що акаунт заблокований. Використайте інший запасний акаунт.");
    if (kind === "flood_wait") throw new SetupError("Telegram просить зачекати перед новою спробою входу. Повторіть пізніше.");
    if (kind === "network") throw new SetupError("Немає зв'язку з Telegram. Перевірте інтернет і повторіть.");
    throw new SetupError("Вхід не вдався (невірний код, пароль або api_id/api_hash). Нічого не збережено; повторіть.");
  } finally {
    try { await client?.disconnect(); } catch { /* ignore */ }
  }
}
