import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BoardChat } from "../../../src/modules/content/core/chat.js";
import { ContentInbox, placeOf } from "../../../src/modules/content/core/inbox.js";
import { harness, OWNER, twoSpaces, type Harness } from "./helpers.js";

function inboxOf(h: Harness, boardChat: BoardChat) {
  return new ContentInbox({ board: h.board, chat: h.chat, boardChat, files: h.files, owner: OWNER, record: () => undefined,
    person: (email, space) => ({ kind: "person", email, name: h.views.nameOf(`person:${email}`, space) }) });
}

describe("deliveries from other modules to board conversations", () => {
  it("knows its own conversation keys", () => {
    expect(placeOf("board:bc-1a2b:3")).toEqual({ kind: "board", chatId: "bc-1a2b" });
    expect(placeOf("post:p-570ac35c0f")).toEqual({ kind: "post", postId: "p-570ac35c0f" });
    expect(placeOf("idea:i-1")).toEqual({ kind: "idea", ideaId: "i-1" });
    expect(placeOf("other:1")).toBeUndefined();
  });

  it("turns a note into the agent's own turn in the board chat, with the session so far, on the chat person's word", async () => {
    const h = await harness();
    const youtube = await h.board.space((await twoSpaces(h)).youtube.id);
    const boardChat = new BoardChat(h.board, h.agents, () => undefined);
    const chat = (await h.board.boardChat(OWNER, youtube.id)).chat;
    await boardChat.ask(youtube, chat, OWNER, "Зроби чернетку з 1 Reel", undefined);
    await boardChat.idle();
    h.agents.reply = () => ({ ok: true, text: "Транскрипт готовий, роблю чернетку." });
    const target = { key: BoardChat.key(chat), agentId: "beast", workspace: h.dir };
    expect(await inboxOf(h, boardChat).wake(target, "[Densemble module reels] Video v1 is prepared.")).toBe(true);
    expect(boardChat.thinking(chat.id)).toBe(true);
    await boardChat.idle();
    const note = h.agents.asked.at(-1)!;
    expect(note).toMatchObject({ agentId: "beast", conversation: BoardChat.key(chat), speaker: "Densemble" });
    expect(note.text).toContain("[Densemble module reels] Video v1 is prepared.");
    expect(note.history).toEqual([{ speaker: "Owner", text: "Зроби чернетку з 1 Reel" }, { speaker: "beast", text: "Зроблено." }]);
    expect((await h.board.boardChat(OWNER, youtube.id)).messages.map((m) => m.text).at(-1)).toBe("Транскрипт готовий, роблю чернетку.");
  });

  it("puts a file into the board chat as the agent's message with the chat's own attachment", async () => {
    const h = await harness();
    const youtube = await h.board.space((await twoSpaces(h)).youtube.id);
    const boardChat = new BoardChat(h.board, h.agents, () => undefined);
    const chat = (await h.board.boardChat(OWNER, youtube.id)).chat;
    await mkdir(join(h.dir, "reels"), { recursive: true });
    const path = join(h.dir, "reels", "01.mp4");
    await writeFile(path, "not really a video");
    const target = { key: BoardChat.key(chat), agentId: "beast", workspace: h.dir };
    expect(await inboxOf(h, boardChat).sendFile(target, path, "01 · Назва")).toBe(true);
    const [message] = (await h.board.boardChat(OWNER, youtube.id)).messages;
    expect(message).toMatchObject({ author: "agent:beast", text: "01 · Назва" });
    expect(message!.attachments).toHaveLength(1);
    // Outside the conversation's workspace: refused (the host turns the error into `false`).
    await expect(inboxOf(h, boardChat).sendFile(target, "/etc/hosts", "outside")).rejects.toMatchObject({ code: "CONTENT_MEDIA_INVALID" });
  });

  it("refuses keys it does not know and conversations that are gone", async () => {
    const h = await harness();
    const boardChat = new BoardChat(h.board, h.agents, () => undefined);
    const inbox = inboxOf(h, boardChat);
    expect(await inbox.wake({ key: "board:bc-gone:1", agentId: "beast", workspace: h.dir }, "x")).toBe(false);
    expect(await inbox.send({ key: "post:p-gone", agentId: "beast", workspace: h.dir }, "x")).toBe(false);
    expect(await inbox.send({ key: "weird", agentId: "beast", workspace: h.dir }, "x")).toBe(false);
  });
});
