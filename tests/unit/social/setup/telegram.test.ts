import { describe, expect, it } from "vitest";
import { TelegramReaderError } from "../../../../src/modules/social/connectors/telegram/reader.js";
import type { TelegramReader } from "../../../../src/modules/social/connectors/telegram/reader.js";
import { setupTelegram } from "../../../../src/modules/social/setup/telegram.js";
import type { SetupDeps } from "../../../../src/modules/social/setup/types.js";
import { SetupAborted } from "../../../../src/modules/social/setup/types.js";
import { NOW, capture, expectNoSecrets, fileStore, json, routedFetch, scripted, socialSecrets } from "./helpers.js";

const TOKEN = "123456789:AAFAKEtokenFAKEtokenFAKEtoken_00";
const API_HASH = "0123456789abcdef0123456789abcdef";
const SESSION = "1FAKE-SESSION-STRING-FAKE";
const CHANNEL = "@fakechannel";

function bot(options: { tokenOk?: boolean; chatType?: string; status?: string; canPost?: boolean } = {}) {
  const { tokenOk = true, chatType = "channel", status = "administrator", canPost = true } = options;
  return routedFetch([["https://api.telegram.org/bot", (call) => {
    if (call.url.endsWith("/getMe")) return tokenOk ? json({ ok: true, result: { id: 77, username: "fake_bot" } }) : json({ ok: false, error_code: 401, description: "Unauthorized" }, 401);
    if (call.url.endsWith("/getChat")) return json({ ok: true, result: { id: -1001234567, type: chatType } });
    if (call.url.endsWith("/getChatMember")) return json({ ok: true, result: { status, can_post_messages: canPost } });
    return undefined;
  }]]);
}

async function run(answers: string[], net: ReturnType<typeof bot>, extra: Partial<SetupDeps> = {}, initial?: unknown) {
  const files = await fileStore(initial);
  const script = scripted(answers);
  const output = capture();
  const deps: SetupDeps = {
    fetch: net.fetch, prompt: script.prompt, openBrowser: async () => undefined, clock: { now: () => NOW },
    secrets: files.store, out: output.out, ...extra,
  };
  return { files, script, output, deps };
}

describe("social-setup telegram", () => {
  it("validates the bot and channel, saves token and channel, never echoes the token", async () => {
    const net = bot();
    const { files, script, output, deps } = await run([TOKEN, CHANNEL, ""], net);
    await setupTelegram(deps, "main");
    expect(await socialSecrets(files.path)).toEqual({ main_bot_token: TOKEN, main_channel: CHANNEL });
    expect(script.asked[0]).toMatchObject({ hidden: true });
    expect(script.asked[1]).toMatchObject({ hidden: false });
    expect(net.calls.map((c) => c.url.split("/").pop())).toEqual(["getMe", "getChat", "getChatMember"]);
    expect(JSON.parse(net.calls[2]!.body)).toEqual({ chat_id: CHANNEL, user_id: 77 });
    expectNoSecrets(output.text() + script.asked.map((a) => a.question).join("\n"), [TOKEN]);
  });

  it("a wrong token saves nothing", async () => {
    const { files, deps } = await run([TOKEN], bot({ tokenOk: false }));
    await expect(setupTelegram(deps, "main")).rejects.toThrow(/не прийняв токен/);
    expect(await files.store.names()).toEqual([]);
  });

  it.each([
    ["not a channel", { chatType: "supergroup" }, /не канал/],
    ["not an admin", { status: "member" }, /не адміністратор/],
    ["admin without post right", { canPost: false }, /не адміністратор/],
  ])("%s: nothing saved", async (_name, options, message) => {
    const { files, deps } = await run([TOKEN, CHANNEL], bot(options));
    await expect(setupTelegram(deps, "main")).rejects.toThrow(message);
    expect(await files.store.names()).toEqual([]);
  });

  it("rejects a malformed channel three times without calling Telegram about it", async () => {
    const net = bot();
    const { deps } = await run([TOKEN, "channel", "t.me/x", "x"], net);
    await expect(setupTelegram(deps, "main")).rejects.toThrow(/Забагато/);
    expect(net.calls.map((c) => c.url.split("/").pop())).toEqual(["getMe"]);
  });

  it("connects the reader: hidden api_hash, login session saved, reader checked and closed", async () => {
    let closed = false;
    const reader: TelegramReader = { check: async () => undefined, fetchPage: async () => [], close: async () => { closed = true; } };
    let seen: { apiId: number; apiHash: string } | undefined;
    const { files, script, output, deps } = await run([TOKEN, CHANNEL, "т", "1234567", API_HASH], bot(), {
      telegramLogin: async (p) => { seen = { apiId: p.apiId, apiHash: p.apiHash }; return SESSION; },
      readerFactory: () => reader,
    });
    await setupTelegram(deps, "main");
    expect(seen).toEqual({ apiId: 1234567, apiHash: API_HASH });
    expect(await socialSecrets(files.path)).toEqual({
      main_bot_token: TOKEN, main_channel: CHANNEL, main_reader_api_id: "1234567", main_reader_api_hash: API_HASH, main_reader_session: SESSION,
    });
    expect(script.asked.find((a) => a.question.startsWith("api_hash"))?.hidden).toBe(true);
    expect(closed).toBe(true);
    expectNoSecrets(output.text(), [TOKEN, API_HASH, SESSION]);
  });

  it("re-run replaces a lost session and keeps the token on Enter", async () => {
    const initial = { modules: { social: { main_bot_token: TOKEN, main_channel: CHANNEL, main_reader_api_id: "1234567", main_reader_api_hash: API_HASH, main_reader_session: "OLD", other_x: "keep" } } };
    const { files, deps } = await run(["", "", "т", "т", "", ""], bot(), {
      telegramLogin: async () => "NEWSESSION",
      readerFactory: () => ({ check: async () => { throw new TelegramReaderError("not_member"); }, fetchPage: async () => [], close: async () => undefined }),
    }, initial);
    await setupTelegram(deps, "main");
    const saved = await socialSecrets(files.path);
    expect(saved["main_reader_session"]).toBe("NEWSESSION");
    expect(saved["main_bot_token"]).toBe(TOKEN);
    expect(saved["other_x"]).toBe("keep");
  });

  it("a failed reader check warns in Ukrainian but keeps the saved session", async () => {
    const { files, output, deps } = await run([TOKEN, CHANNEL, "т", "1", API_HASH], bot(), {
      telegramLogin: async () => SESSION,
      readerFactory: () => ({ check: async () => { throw new TelegramReaderError("not_member"); }, fetchPage: async () => [], close: async () => undefined }),
    });
    await setupTelegram(deps, "main");
    expect(output.text()).toMatch(/підпишіть його на канал/);
    expect((await socialSecrets(files.path))["main_reader_session"]).toBe(SESSION);
  });

  it("Ctrl-C at a prompt writes nothing", async () => {
    const { files, deps } = await run([TOKEN], bot());
    await expect(setupTelegram(deps, "main")).rejects.toBeInstanceOf(SetupAborted);
    expect(await files.store.names()).toEqual([]);
  });

  it("aborting reader onboarding leaves even the bot credentials unchanged", async () => {
    const { files, deps } = await run([TOKEN, CHANNEL, "т"], bot());
    await expect(setupTelegram(deps, "main")).rejects.toBeInstanceOf(SetupAborted);
    expect(await files.store.names()).toEqual([]);
  });

  it("requires a valid account id", async () => {
    const { deps } = await run([], bot());
    await expect(setupTelegram(deps, undefined)).rejects.toThrow(/id облікового запису/);
  });
});
