import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { backup, restore } from "../../../src/modules/content/core/backup.js";
import { BoardChat } from "../../../src/modules/content/core/chat.js";
import { FileStore } from "../../../src/modules/content/core/files.js";
import { Storage } from "../../../src/modules/content/core/storage.js";
import { Voices } from "../../../src/modules/content/core/voice.js";
import { openEmbedded } from "../../../src/modules/content/db/db.js";
import { migrate } from "../../../src/modules/content/db/schema.js";
import type { Person } from "../../../src/modules/content/model/types.js";
import { WebServer } from "../../../src/modules/content/web/server.js";
import { MediaError } from "../../../src/modules/core-api.js";
import { agent, harness, OWNER, SASHA, twoSpaces, type Harness } from "./helpers.js";

const WEBM = Buffer.concat([Buffer.from("1a45dfa3", "hex"), Buffer.from("sound")]);
const recording = { audio: WEBM, duration: 7.4, peaks: [5, 80, 30] };
const KEY = "k".repeat(43);
let server: WebServer | undefined;
afterEach(async () => { await server?.stop(); server = undefined; });

/** The core's recognition: answers with `text`, throws `code`, or waits for `release()` or an abort. */
class FakeRecognition {
  text = "Що застрягло?";
  code: ConstructorParameters<typeof MediaError>[0] | undefined;
  hold = false;
  release: () => void = () => undefined;
  heard: Buffer[] = [];
  ready = async () => true;
  transcribe = async (path: string, signal: AbortSignal): Promise<string> => {
    this.heard.push(await readFile(path));
    if (this.hold) {
      await new Promise<void>((resolve, reject) => {
        this.release = resolve;
        if (signal.aborted) reject(new MediaError("MEDIA_ABORTED"));
        signal.addEventListener("abort", () => reject(new MediaError("MEDIA_ABORTED")), { once: true });
      });
    }
    if (this.code !== undefined) throw new MediaError(this.code);
    return this.text;
  };
}

function setup(h: Harness) {
  const core = new FakeRecognition();
  const stopping = new AbortController();
  const recorded: string[] = [];
  const boardChat = new BoardChat(h.board, h.agents, () => undefined);
  const voices = new Voices({ board: h.board, files: h.files, chat: h.chat, boardChat, core, signal: stopping.signal, record: (code) => recorded.push(code) });
  return { core, stopping, recorded, boardChat, voices };
}

async function post(h: Harness, spaceId: string) {
  const idea = await h.board.addIdea(OWNER, { spaceId, title: "Ідея", source: "board" });
  return h.board.startPost(OWNER, { ideaId: idea.id, accounts: ["tg-main"], column: "work" });
}

async function serve(h: Harness, voices: Voices, boardChat: BoardChat) {
  const uiPath = join(h.dir, "ui.html");
  await writeFile(uiPath, "<!doctype html>");
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  server = new WebServer({ host: "127.0.0.1", port, owner: OWNER, key: KEY, db: h.db, board: h.board, views: h.views, files: h.files,
    publisher: h.publisher, uiPath, record: () => undefined, boardChat, voices });
  await server.start();
  const origin = `http://127.0.0.1:${port}`;
  const login = await fetch(`${origin}/?key=${KEY}`, { redirect: "manual" });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] as string;
  return (path: string, body?: unknown, headers: Record<string, string> = {}) => fetch(`${origin}${path}`, body === undefined
    ? { headers: { cookie, ...headers } }
    : { method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body) });
}

const messages = async (h: Harness, person: Person, spaceId: string) =>
  (await h.board.boardChat(person, spaceId)).messages.map((message) => [message.author, message.text]);

describe("voice messages in the board's chats", () => {
  it("shows a board chat's voice at once, then its text, and the agent answers it as a Telegram voice", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const { core, voices, boardChat } = setup(h);
    core.hold = true;
    await voices.toBoard(OWNER, youtube.id, recording, { view: "calendar" });
    const [message] = (await h.board.boardChat(OWNER, youtube.id)).messages;
    expect(message).toMatchObject({ author: "person:owner@example.com", text: "" });
    expect(await h.board.voice(OWNER, message!.voice!)).toMatchObject({ state: "recognising", duration: expect.closeTo(7.4, 3), peaks: [5, 80, 30], mime: "audio/webm" });
    const { chat } = await h.board.boardChat(OWNER, youtube.id);
    expect(boardChat.thinking(chat.id)).toBe(true);
    expect(h.agents.asked).toEqual([]);

    await expect.poll(() => core.heard.length).toBe(1);
    core.release();
    await boardChat.idle();
    expect(core.heard).toEqual([WEBM]);
    expect(await messages(h, OWNER, youtube.id)).toEqual([["person:owner@example.com", "Що застрягло?"], ["agent:beast", "Зроблено."]]);
    expect(h.agents.asked[0]!.text).toMatch(/^\[Automatic voice transcription\]\nЩо застрягло\?\n\n\[/);
    expect(h.agents.asked[0]!.text).toContain("calendar");
    expect(h.agents.asked[0]!.history).toBeUndefined();
    // The working copy is gone; the sound stays for the bubble.
    expect((await readdir(join(h.files.root, youtube.id))).filter((name) => name.startsWith("."))).toEqual([]);
  });

  it("recognises while the agent still answers, and keeps the order of messages", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const { core, voices, boardChat } = setup(h);
    const space = await h.board.space(youtube.id);
    const { chat } = await h.board.boardChat(OWNER, youtube.id);
    h.agents.hold = true;
    await boardChat.ask(space, chat, OWNER, "Перше");
    await voices.toBoard(OWNER, youtube.id, recording);
    await boardChat.ask(space, chat, OWNER, "Третє");
    await expect.poll(async () => (await messages(h, OWNER, youtube.id)).map(([, text]) => text)).toEqual(["Перше", "Що застрягло?", "Третє"]);
    expect(core.heard).toHaveLength(1);
    expect(h.agents.asked).toHaveLength(1);
    h.agents.hold = false;
    h.agents.release();
    await boardChat.idle();
    expect(h.agents.asked.map((request) => request.text.split("\n\n")[0])).toEqual(["Перше", "[Automatic voice transcription]\nЩо застрягло?", "Третє"]);
    expect(h.agents.asked[1]!.history!.map((entry) => entry.text)).toEqual(["Перше"]);
  });

  it("works in a post's chat, with the writer's screen; the agent's inbox never gets a voice without text", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const { core, voices } = setup(h);
    const card = await post(h, youtube.id);
    core.hold = true;
    await voices.toPost(OWNER, card.id, recording, { network: "tg-main", unsaved: { "tg-main": "Недописане" } });
    expect(await h.board.inbox(agent("beast"))).toEqual([]);
    await expect.poll(() => core.heard.length).toBe(1);
    h.clock.now += 1_000;
    core.release();
    await h.chat.idle();
    expect(h.agents.asked[0]).toMatchObject({ conversation: `post:${card.id}`, speaker: "Owner" });
    expect(h.agents.asked[0]!.text).toMatch(/^\[Automatic voice transcription\]\nЩо застрягло\?/);
    expect(h.agents.asked[0]!.text).toContain("Недописане");
    const view = await h.views.post(card.id, OWNER);
    expect(view.comments.map((comment) => comment.text)).toEqual(["Що застрягло?", "Зроблено."]);
    expect(view.comments[0]).toMatchObject({ voice: { state: "ready", cause: null, peaks: [5, 80, 30] } });
    expect(view.materials).toEqual([]);
  });

  it("says why there is no text, asks no agent, and tries again on request", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const { core, voices, boardChat, recorded } = setup(h);
    core.code = "MEDIA_AUDIO_FAILED";
    await voices.toBoard(OWNER, youtube.id, recording);
    await boardChat.idle();
    const id = (await h.board.boardChat(OWNER, youtube.id)).messages[0]!.voice!;
    expect(await h.board.voice(OWNER, id)).toMatchObject({ state: "failed", code: "CONTENT_VOICE_FAILED" });
    expect(h.agents.asked).toEqual([]);
    expect(recorded).toEqual(["CONTENT_VOICE_FAILED"]);

    core.code = undefined;
    await voices.retry(OWNER, id);
    await boardChat.idle();
    expect(await messages(h, OWNER, youtube.id)).toEqual([["person:owner@example.com", "Що застрягло?"], ["agent:beast", "Зроблено."]]);
    await expect(voices.retry(OWNER, id)).rejects.toMatchObject({ code: "CONTENT_CONFLICT" });

    core.code = "MEDIA_EMPTY";
    await voices.toBoard(OWNER, youtube.id, recording);
    await boardChat.idle();
    const silent = (await h.board.boardChat(OWNER, youtube.id)).messages.at(-1)!.voice!;
    expect(await h.board.voice(OWNER, silent)).toMatchObject({ code: "CONTENT_VOICE_EMPTY" });
  });

  it("/stop, a stopping module and a restart leave a voice that can be tried again", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const { core, voices, boardChat, stopping } = setup(h);
    core.hold = true;
    const { chat } = await h.board.boardChat(OWNER, youtube.id);
    const last = async () => h.board.voice(OWNER, (await h.board.boardChat(OWNER, youtube.id)).messages.at(-1)!.voice!);
    await voices.toBoard(OWNER, youtube.id, recording);
    expect(boardChat.stop(chat.id)).toBe(true);
    await boardChat.idle();
    expect(await last()).toMatchObject({ state: "failed", code: "CONTENT_VOICE_INTERRUPTED" });

    await voices.toBoard(OWNER, youtube.id, recording);
    stopping.abort();
    await boardChat.idle();
    expect(await last()).toMatchObject({ state: "failed", code: "CONTENT_VOICE_INTERRUPTED" });

    await h.db.query("update voices set state = 'recognising', code = null");
    await h.board.interruptVoices();
    expect(await last()).toMatchObject({ state: "failed", code: "CONTENT_VOICE_INTERRUPTED" });
    expect(h.agents.asked).toEqual([]);
  });

  it("a board chat's voice is only its person's", async () => {
    const h = await harness();
    const { vernadsky } = await twoSpaces(h);
    const { voices, boardChat } = setup(h);
    await voices.toBoard(SASHA, vernadsky.id, recording);
    await boardChat.idle();
    const id = (await h.board.boardChat(SASHA, vernadsky.id)).messages[0]!.voice!;
    await expect(h.board.voice(OWNER, id)).rejects.toMatchObject({ code: "CONTENT_NOT_FOUND" });
    await expect(voices.retry(OWNER, id)).rejects.toMatchObject({ code: "CONTENT_NOT_FOUND" });
  });

  it("over HTTP: records, plays with ranges, refuses what is not a recording", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const { voices, boardChat } = setup(h);
    const call = await serve(h, voices, boardChat);
    expect(await (await call("/api/me")).json()).toMatchObject({ voice: true });
    const body = { audio: WEBM.toString("base64"), duration: 7.4, peaks: [5, 80, 30] };
    const sent = await (await call(`/api/board-chat/voice?space=${youtube.id}`, { ...body, screen: { view: "board" } })).json() as any;
    expect(sent.messages[0].voice).toMatchObject({ peaks: [5, 80, 30], url: expect.stringMatching(/^\/voices\/v-/) });
    await boardChat.idle();
    const heard = await (await call(`/api/board-chat?space=${youtube.id}`)).json() as any;
    expect(heard.messages[0]).toMatchObject({ text: "Що застрягло?", voice: { state: "ready" } });

    const sound = await call(sent.messages[0].voice.url);
    expect(sound.headers.get("content-type")).toBe("audio/webm");
    expect(Buffer.from(await sound.arrayBuffer())).toEqual(WEBM);
    const part = await call(sent.messages[0].voice.url, undefined, { range: "bytes=4-" });
    expect([part.status, await part.text()]).toEqual([206, "sound"]);

    const card = await post(h, youtube.id);
    expect((await call(`/api/posts/${card.id}/voice`, body)).status).toBe(200);
    await h.chat.idle();
    const playlist = { ...body, audio: Buffer.from("#EXTM3U\nfile:///etc/passwd").toString("base64") };
    expect(await (await call(`/api/board-chat/voice?space=${youtube.id}`, playlist)).json()).toMatchObject({ ok: false, code: "CONTENT_MEDIA_INVALID" });
    expect(await (await call(`/api/board-chat/voice?space=${youtube.id}`, { ...body, duration: 700 })).json()).toMatchObject({ code: "CONTENT_VOICE_TOO_LONG" });
  });

  it("sweeps the sound after 30 days and keeps the text; a backup carries the sound", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const { voices, boardChat } = setup(h);
    await voices.toBoard(OWNER, youtube.id, recording);
    await boardChat.idle();
    const voice = await h.board.voice(OWNER, (await h.board.boardChat(OWNER, youtube.id)).messages[0]!.voice!);

    const saved = await backup(h.db, h.files.root, join(h.dir, "backup"), 14);
    const db = await openEmbedded();
    const copy = new FileStore(join(h.dir, "restored"), 1_000_000);
    await restore(db, copy.root, saved);
    expect(await readFile(copy.path(voice.file))).toEqual(WEBM);

    const storage = new Storage({ board: h.board, files: h.files, reels: () => undefined, root: h.dir, freeBelow: 0, record: () => undefined, now: () => h.clock.now });
    await storage.sweep();
    expect((await stat(h.files.path(voice.file))).size).toBe(WEBM.length);
    h.clock.now += 31 * 86_400_000;
    await storage.sweep();
    await expect(stat(h.files.path(voice.file))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await messages(h, OWNER, youtube.id))[0]).toEqual(["person:owner@example.com", "Що застрягло?"]);
  });

  it("reaches a board that already ran the postponed background tasks as migration 12", async () => {
    const db = await openEmbedded();
    await migrate(db, 12);
    expect(await db.query("select table_name from information_schema.tables where table_name in ('tasks', 'voices')")).toEqual([{ table_name: "tasks" }]);
    await migrate(db);
    expect(await db.query("select id from voices")).toEqual([]);
    expect(await db.query("select voice, task_id from comments")).toEqual([]);
  });
});
