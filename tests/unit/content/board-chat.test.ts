import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { invokeAbility } from "../../../src/modules/content/abilities.js";
import { Board } from "../../../src/modules/content/core/board.js";
import { BoardChat } from "../../../src/modules/content/core/chat.js";
import { exportSpace } from "../../../src/modules/content/core/export.js";
import { openEmbedded } from "../../../src/modules/content/db/db.js";
import { migrate } from "../../../src/modules/content/db/schema.js";
import type { AbilityCall } from "../../../src/modules/core-api.js";
import { WebServer } from "../../../src/modules/content/web/server.js";
import { FakeAgents, harness, OWNER, SASHA, twoSpaces, type Harness } from "./helpers.js";

const KEY = "k".repeat(43);
let server: WebServer | undefined;
afterEach(async () => { await server?.stop(); server = undefined; });

const hooks = { scheduled: async () => undefined, unscheduled: () => undefined, check: async () => undefined,
  commentForAgents: () => undefined, noticed: () => undefined };

async function start(h: Harness, chats: BoardChat): Promise<(path: string, body?: unknown) => Promise<any>> {
  const uiPath = join(h.dir, "ui.html");
  await writeFile(uiPath, "<!doctype html><title>Board</title>");
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  server = new WebServer({ host: "127.0.0.1", port, owner: OWNER, key: KEY, db: h.db, board: h.board, views: h.views, files: h.files,
    publisher: h.publisher, uiPath, record: () => undefined, boardChat: chats });
  await server.start();
  const origin = `http://127.0.0.1:${port}`;
  const login = await fetch(`${origin}/?key=${KEY}`, { redirect: "manual" });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] as string;
  return (path, body) => fetch(`${origin}${path}`, body === undefined ? { headers: { cookie } } : { method: "POST",
    headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json() as Promise<any>);
}

describe("board chat (spec 019)", () => {
  it("is one conversation per person per space, with the board on the writer's screen (FR-003–FR-005)", async () => {
    const h = await harness();
    const spaces = await twoSpaces(h);
    const [youtube, vernadsky] = [await h.board.space(spaces.youtube.id), await h.board.space(spaces.vernadsky.id)];
    const chats = new BoardChat(h.board, h.agents, () => undefined);
    const mine = (await h.board.boardChat(OWNER, vernadsky.id)).chat;
    const sashas = (await h.board.boardChat(SASHA, vernadsky.id)).chat;
    const other = (await h.board.boardChat(OWNER, youtube.id)).chat;
    expect(new Set([mine.id, sashas.id, other.id]).size).toBe(3);
    expect((await h.board.boardChat(OWNER, vernadsky.id)).chat.id).toBe(mine.id);

    await chats.ask(vernadsky, mine, OWNER, "Що застрягло?", { view: "mine", filter: "el-unknown" });
    await chats.idle();
    const [asked] = h.agents.asked;
    expect(asked).toMatchObject({ agentId: "smm", conversation: `board:${mine.id}:1`, speaker: "Owner", place: "the chat of the content board" });
    expect(asked!.text).toContain('the board of content space "Vernadsky" (team)');
    expect(asked!.text).toContain("Shown: only posts waiting on Owner.");
    expect(asked!.text).not.toContain("Filter:");
    expect((await h.board.boardChat(OWNER, vernadsky.id)).messages.map((m) => [m.author, m.text]))
      .toEqual([["person:owner@example.com", "Що застрягло?"], ["agent:smm", "Зроблено."]]);
    expect((await h.board.boardChat(SASHA, vernadsky.id)).messages).toEqual([]);
    await expect(h.board.boardChat({ kind: "person", email: "nobody@example.com", name: "Nobody" }, vernadsky.id))
      .rejects.toMatchObject({ code: "CONTENT_DENIED" });
  });

  it("keeps history and the agent's session across a restart until /new, which keeps the model (FR-006, FR-007)", async () => {
    const h = await harness();
    const youtube = await h.board.space((await twoSpaces(h)).youtube.id);
    const chats = new BoardChat(h.board, h.agents, () => undefined);
    const chat = (await h.board.boardChat(OWNER, youtube.id)).chat;
    await chats.setModel(youtube, chat, "model-strong");
    await chats.ask(youtube, chat, OWNER, "Перше", undefined);
    await chats.idle();

    // a new board and chat on the same database, as after a restart
    const board = new Board(h.db, OWNER.email, hooks);
    const again = new BoardChat(board, h.agents, () => undefined);
    const reopened = await board.boardChat(OWNER, youtube.id);
    expect(reopened.messages).toHaveLength(2);
    await again.ask(youtube, reopened.chat, OWNER, "Друге", undefined);
    await again.idle();
    expect(h.agents.asked.map((request) => request.conversation)).toEqual([`board:${chat.id}:1`, `board:${chat.id}:1`]);

    // The earlier session goes with each message, for an engine that does not keep conversations.
    expect(h.agents.asked[0]!.history).toBeUndefined();
    expect(h.agents.asked[1]!.history).toEqual([{ speaker: "Owner", text: "Перше" }, { speaker: "beast", text: "Зроблено." }]);

    const next = await again.newSession(youtube, reopened.chat);
    expect(next.session).toBe(2);
    expect((await board.boardChat(OWNER, youtube.id)).messages).toEqual([]);
    await again.ask(youtube, next, OWNER, "Третє", undefined);
    await again.idle();
    expect(h.agents.asked.at(-1)?.conversation).toBe(`board:${chat.id}:2`);
    expect(h.agents.answeredWith).toEqual(["model-strong", "model-strong", "model-strong"]);
  });

  it("/new stops a running answer; its note stays in the old session", async () => {
    const h = await harness();
    const youtube = await h.board.space((await twoSpaces(h)).youtube.id);
    const chats = new BoardChat(h.board, h.agents, () => undefined);
    const chat = (await h.board.boardChat(OWNER, youtube.id)).chat;
    h.agents.hold = true;
    await chats.ask(youtube, chat, OWNER, "Довга відповідь", undefined);
    await Promise.resolve();
    expect(chats.thinking(chat.id)).toBe(true);
    const next = await chats.newSession(youtube, chat);
    expect(chats.thinking(chat.id)).toBe(false);
    expect((await h.board.boardChat(OWNER, youtube.id)).messages).toEqual([]);
    const old = await h.db.query<{ text: string }>("select text from board_messages where chat_id = $1 and session = 1 order by created_at, id", [next.id]);
    expect(old.map((row) => row.text)).toContain("⏹ Зупинено.");
  });

  it("never answers a message that raced /new with the old context", async () => {
    const h = await harness();
    const youtube = await h.board.space((await twoSpaces(h)).youtube.id);
    const chats = new BoardChat(h.board, h.agents, () => undefined);
    const stale = (await h.board.boardChat(OWNER, youtube.id)).chat;
    await h.board.newBoardSession(stale.id);
    await chats.ask(youtube, stale, OWNER, "Пізно", undefined);
    await chats.idle();
    expect(h.agents.asked).toEqual([]);
    expect((await h.board.boardChat(OWNER, youtube.id)).messages).toEqual([]);
  });

  it("abilities called from it act on the writer's word (FR-010)", async () => {
    const h = await harness();
    const youtube = await h.board.space((await twoSpaces(h)).youtube.id);
    const agents = new FakeAgents();
    const chats = new BoardChat(h.board, agents, () => undefined);
    const chat = (await h.board.boardChat(OWNER, youtube.id)).chat;
    const deps = { db: h.db, board: h.board, views: h.views, files: h.files, link: () => "http://127.0.0.1/?key=x",
      speakerOf: (conversation: string) => chats.speakerOf(conversation) };
    const call: AbilityCall = { scope: { ownerId: 1, botId: "b", chatId: -8e15 - 1, topicId: null }, agentId: "beast", userId: 1, owner: true,
      workspace: h.dir, signal: new AbortController().signal, conversation: BoardChat.key(chat) };
    const input = { space: youtube.id, commands: ["Скороти"] };
    let during: unknown;
    agents.reply = async () => { during = await invokeAbility(deps, "content_space_commands", input, call); return { ok: true, text: "Готово" }; };
    await chats.ask(youtube, chat, OWNER, "Додай кнопку «Скороти»", undefined);
    await chats.idle();
    expect(during).toMatchObject({ ok: true, commands: { all: ["Скороти"] } });
    // between turns nobody's word stands behind the conversation
    expect(await invokeAbility(deps, "content_space_commands", input, call)).toMatchObject({ ok: false, code: "CONTENT_OWNER_WORD_REQUIRED" });
  });

  it("notes a missing agent or a failed answer, and never leaks into the inbox, post comments or the export (FR-012, SC-004)", async () => {
    const h = await harness();
    const youtube = await h.board.space((await twoSpaces(h)).youtube.id);
    const empty = await h.board.createSpace(OWNER, { name: "Empty", kind: "simple" });
    const chats = new BoardChat(h.board, h.agents, () => undefined);
    const lonely = (await h.board.boardChat(OWNER, empty.id)).chat;
    await chats.ask(empty, lonely, OWNER, "Привіт", undefined);
    await chats.idle();
    expect(h.agents.asked).toEqual([]);
    expect((await h.board.boardChat(OWNER, empty.id)).messages.at(-1)).toMatchObject({ author: "content", text: expect.stringContaining("немає агента") });

    h.agents.reply = () => ({ ok: false, code: "MODULE_CONVERSATION_TIMEOUT" });
    const chat = (await h.board.boardChat(OWNER, youtube.id)).chat;
    await chats.ask(youtube, chat, OWNER, "Секретне про дошку", undefined);
    await chats.idle();
    expect((await h.board.boardChat(OWNER, youtube.id)).messages.at(-1)?.text).toContain("15 хвилин");

    expect(await h.board.inbox({ kind: "agent", agentId: "beast", ownerWord: true })).toEqual([]);
    expect(JSON.stringify(await exportSpace(h.db, youtube.id))).not.toContain("Секретне");
    const [comments] = await h.db.query<{ n: number }>("select count(*)::int as n from comments");
    expect(comments?.n).toBe(0);
  });

  it("migrates a database from before the board chat", async () => {
    const db = await openEmbedded();
    await migrate(db, 9);
    await migrate(db);
    const board = new Board(db, OWNER.email, hooks);
    const space = await board.createSpace(OWNER, { name: "YouTube", kind: "simple" });
    expect((await board.boardChat(OWNER, space.id)).chat.session).toBe(1);
  });
});

describe("board chat over HTTP (spec 019)", () => {
  it("sends, shows the agent writing, answers, and takes /model, /stop and /new as commands (FR-007–FR-009)", async () => {
    const h = await harness();
    const youtube = await h.board.space((await twoSpaces(h)).youtube.id);
    const chats = new BoardChat(h.board, h.agents, () => undefined);
    const json = await start(h, chats);
    const q = `?space=${youtube.id}`;
    expect(await json(`/api/board-chat${q}`)).toEqual({ ok: true, agentId: "beast", messages: [], thinking: false });

    h.agents.hold = true;
    const sent = await json(`/api/board-chat${q}`, { text: "Що на завтра?", screen: { view: "calendar" } });
    expect(sent).toMatchObject({ thinking: true, messages: [{ author: "person:owner@example.com", authorName: "Owner", text: "Що на завтра?" }] });
    await Promise.resolve();
    expect(h.agents.asked[0]?.text).toContain("Shown: the calendar");
    const stopped = await json(`/api/board-chat${q}`, { text: "/stop" });
    expect(stopped.notice).toBe("Агента зупинено.");
    await chats.idle();
    h.agents.hold = false;
    expect((await json(`/api/board-chat${q}`)).messages.map((m: { text: string }) => m.text)).toEqual(["Що на завтра?", "⏹ Зупинено."]);

    expect((await json(`/api/board-chat${q}`, { text: "/model strong" })).notice).toBe("Модель змінено: Strong. Діє з наступного повідомлення.");
    expect(await json(`/api/board-chat/model${q}`)).toMatchObject({ available: true, canChange: true, current: "model-strong" });
    const fresh = await json(`/api/board-chat${q}`, { text: "/new" });
    expect(fresh).toMatchObject({ messages: [], notice: "Нова розмова. Агент не пам'ятає попередньої." });
    expect(await json(`/api/board-chat/model${q}`)).toMatchObject({ current: "model-strong" });
    expect(await json(`/api/board-chat${q}`, { text: " " })).toMatchObject({ ok: false });
    expect(await json(`/api/board-chat?space=nope`)).toMatchObject({ ok: false });
  });
});
