import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { invokeAbility } from "../../../src/modules/content/abilities.js";
import { BoardChat } from "../../../src/modules/content/core/chat.js";
import { Storage } from "../../../src/modules/content/core/storage.js";
import { WebServer } from "../../../src/modules/content/web/server.js";
import type { ReelsApi } from "../../../src/modules/content/reels.js";
import type { AbilityCall } from "../../../src/modules/core-api.js";
import { agent, harness, OWNER, SASHA, twoSpaces, type Harness } from "./helpers.js";

const DAY = 86_400_000;
const KEY = "k".repeat(43);
let server: WebServer | undefined;
afterEach(async () => { await server?.stop(); server = undefined; });

class FakeReels implements ReelsApi {
  downloads: string[] = [];
  async probe() { return { width: 1920, height: 1080, durationSeconds: 3600, audio: true }; }
  async compose(): Promise<string> { return "j1"; }
  cancel(): boolean { return false; }
  async download(link: string, options: { root: string; directory: string }): Promise<string> {
    this.downloads.push(link);
    const path = join(options.directory, "source.mp4");
    await writeFile(path, "podcast again");
    return path;
  }
}

function storageOf(h: Harness, reels?: FakeReels, disk = { free: 500, total: 1_000 }) {
  const storage = new Storage({ board: h.board, files: h.files, reels: () => reels, root: h.dir, freeBelow: 0.15, record: () => undefined,
    now: () => h.clock.now });
  storage.disk = async () => ({ ...disk });
  return { storage, disk };
}

async function store(h: Harness, spaceId: string, name: string, body: string, storage?: Storage) {
  const written = await h.files.write(spaceId, name, Readable.from(Buffer.from(body)));
  return storage === undefined ? written : storage.keepOne(spaceId, written);
}

const exists = (h: Harness, file: string) => stat(h.files.path(file)).then(() => true, () => false);

/** A space with a manual account and an elephant «Подкаст з Дмитром». */
async function podcast(h: Harness) {
  const { youtube } = await twoSpaces(h);
  await h.board.setAccount(OWNER, youtube.id, "site", { label: "Сайт", network: "manual" });
  const elephant = await h.board.addElephant(OWNER, youtube.id, { name: "Подкаст з Дмитром" });
  return { space: youtube, elephant };
}

/** An idea of the elephant with one published post (on the manual account) carrying `media` as its media. */
async function published(h: Harness, spaceId: string, elephantId: string, mediaIds: (ideaId: string) => Promise<string[]>) {
  const idea = await h.board.addIdea(OWNER, { spaceId, title: "Ріл з подкасту", elephants: [elephantId] });
  const media = (await mediaIds(idea.id)).map((materialId) => ({ materialId }));
  const post = await h.board.createDraft(agent("beast"), { ideaId: idea.id, texts: { site: "Текст" }, media });
  await h.board.takeIntoWork(OWNER, post.id);
  await h.board.submit(OWNER, post.id, true);
  await h.board.schedule(OWNER, post.id, h.clock.now + 3_600_000);
  await h.board.markPublished(OWNER, post.id);
  return { idea, post: (await h.board.postById(post.id))! };
}

describe("elephant files (spec 021)", () => {
  it("keeps files in an elephant, once per content, renames them, sets a source and deletes them (FR-001–FR-007)", async () => {
    const h = await harness();
    const { space, elephant } = await podcast(h);
    const { storage } = storageOf(h);
    const video = await store(h, space.id, "podcast-dmytro.mp4", "the podcast", storage);
    const first = await h.board.addFile(OWNER, { spaceId: space.id, elephantId: elephant.id, ...video, source: "https://youtu.be/abcdefghijk" });
    expect(first).toMatchObject({ existing: false, material: { kind: "video", elephantId: elephant.id, ideaId: null, source: "https://youtu.be/abcdefghijk" } });
    const again = await h.board.addFile(SASHA, { spaceId: space.id, elephantId: elephant.id, ...(await store(h, space.id, "copy.mp4", "the podcast", storage)) })
      .catch((error: { code: string }) => error.code);
    expect(again).toBe("CONTENT_DENIED");
    const twice = await h.board.addFile(OWNER, { spaceId: space.id, elephantId: elephant.id, ...(await store(h, space.id, "copy.mp4", "the podcast", storage)) });
    expect(twice).toMatchObject({ existing: true, material: { id: first.material.id } });
    expect(await readdir(join(h.files.root, space.id))).toHaveLength(1);

    const renamed = await h.board.updateFile(OWNER, first.material.id, { name: "Подкаст з Дмитром, повний", source: "" });
    expect(renamed).toMatchObject({ name: "Подкаст з Дмитром, повний", source: "" });
    expect(await h.board.updateFile(OWNER, first.material.id, { source: "ftp://x" }).catch((error: { code: string }) => error.code)).toBe("CONTENT_BAD_INPUT");
    expect((await h.board.filesOf(OWNER, space.id, { elephantId: elephant.id })).map((file) => file.name)).toEqual(["Подкаст з Дмитром, повний"]);

    await storage.release([await h.board.deleteFile(OWNER, first.material.id)]);
    expect(await h.board.filesOf(OWNER, space.id, { elephantId: elephant.id })).toEqual([]);
    expect(await exists(h, video.file)).toBe(false);
  });

  it("shares one stored file with posts, so deleting the elephant keeps the post's media (FR-008, FR-060, FR-061)", async () => {
    const h = await harness();
    const { space, elephant } = await podcast(h);
    const { storage } = storageOf(h);
    const photo = await store(h, space.id, "logo.png", "logo", storage);
    const { material } = await h.board.addFile(OWNER, { spaceId: space.id, elephantId: elephant.id, ...photo });
    const idea = await h.board.addIdea(OWNER, { spaceId: space.id, title: "Пост" });
    const used = await h.board.useFile(OWNER, material.id, idea.id);
    expect(used).toMatchObject({ ideaId: idea.id, file: material.file, elephantId: null });
    expect(await h.board.useFile(OWNER, material.id, idea.id)).toMatchObject({ id: used.id });

    const files = await h.board.deleteElephant(OWNER, elephant.id);
    expect(await storage.release(files)).toBe(0);
    expect(await exists(h, photo.file)).toBe(true);
    expect((await h.board.idea(OWNER, idea.id)).materials.map((item) => item.id)).toEqual([used.id]);
  });

  it("removes a done post's files 7 days later, unless kept, set aside or used elsewhere (FR-080, FR-086)", async () => {
    const h = await harness();
    const { space, elephant } = await podcast(h);
    const { storage } = storageOf(h);
    const kept = await h.board.addFile(OWNER, { spaceId: space.id, elephantId: elephant.id, ...(await store(h, space.id, "podcast.mp4", "podcast", storage)) });
    let own = "";
    const { idea, post } = await published(h, space.id, elephant.id, async (ideaId) => {
      const cut = await h.board.addMaterial(OWNER, { ideaId, ...(await store(h, space.id, "cut.mp4", "cut", storage)) });
      own = cut.file;
      return [cut.id, (await h.board.useFile(OWNER, kept.material.id, ideaId)).id];
    });
    expect(post).toMatchObject({ column: "published", doneAt: h.clock.now });
    expect(await h.views.files(post, (await h.board.idea(OWNER, idea.id)).idea, (await h.board.idea(OWNER, idea.id)).materials))
      .toEqual({ keep: false, gone: false, removeAt: h.clock.now + 7 * DAY });

    h.clock.now += 6 * DAY;
    await storage.sweep();
    expect(await exists(h, own)).toBe(true);

    await h.board.keepFiles(OWNER, idea.id, true);
    h.clock.now += 2 * DAY;
    await storage.sweep();
    expect(await exists(h, own)).toBe(true);

    await h.board.keepFiles(OWNER, idea.id, false);
    await storage.sweep();
    expect(await exists(h, own)).toBe(false);
    expect(await exists(h, kept.material.file)).toBe(true);
    const found = await h.board.idea(OWNER, idea.id);
    expect(found.materials.every((material) => material.freedAt !== null)).toBe(true);
    expect(await h.views.files((await h.board.postById(post.id))!, found.idea, found.materials)).toEqual({ keep: false, gone: true, removeAt: null });
    const card = await h.views.card((await h.board.postById(post.id))!, await h.board.space(space.id), OWNER, "owner");
    expect(card.cover).toBeNull();
  });

  it("frees files with a source by hand and when the disk runs low, then fetches them back once (FR-083–FR-085)", async () => {
    const h = await harness();
    const { space, elephant } = await podcast(h);
    const reels = new FakeReels();
    const { storage } = storageOf(h, reels);
    const old = await h.board.addFile(OWNER, { spaceId: space.id, elephantId: elephant.id, source: "https://www.youtube.com/watch?v=abcdefghijk",
      ...(await store(h, space.id, "old.mp4", "old podcast", storage)) });
    h.clock.now += 1_000;
    const plain = await h.board.addFile(OWNER, { spaceId: space.id, elephantId: elephant.id, ...(await store(h, space.id, "mine.mp4", "no source", storage)) });
    const logo = await h.board.addFile(OWNER, { spaceId: space.id, library: true, ...(await store(h, space.id, "logo.svg", "<svg/>", storage)) });
    expect(await storage.free(OWNER, plain.material.id).catch((error: { code: string }) => error.code)).toBe("CONTENT_FILE_NO_SOURCE");

    let calls = 0;
    storage.disk = async () => (calls++ === 0 ? { free: 100, total: 1_000 } : { free: 400, total: 1_000 });
    await storage.sweep();
    expect(await exists(h, old.material.file)).toBe(false);
    expect(await exists(h, plain.material.file)).toBe(true);
    expect(await exists(h, logo.material.file)).toBe(true);
    await h.deliver();
    expect(h.notices).toEqual([expect.stringContaining("звільнено «old.mp4»")]);
    expect(h.views.material(await h.board.material(OWNER, old.material.id), await h.board.space(space.id))).toMatchObject({ freed: true });

    await storage.fetchBack(OWNER, old.material.id);
    await storage.fetchBack(OWNER, old.material.id);
    await storage.idle();
    expect(reels.downloads).toEqual(["https://www.youtube.com/watch?v=abcdefghijk"]);
    const back = await h.board.material(OWNER, old.material.id);
    expect(back).toMatchObject({ freedAt: null, name: "old.mp4" });
    expect(await exists(h, back.file)).toBe(true);
    expect((await readdir(join(h.files.root, space.id))).filter((name) => name.startsWith(".fetch-"))).toEqual([]);
  });

  it("shows «Сховище»: totals by place, what goes soon and the biggest files (FR-083)", async () => {
    const h = await harness();
    const { space, elephant } = await podcast(h);
    const { storage } = storageOf(h);
    await h.board.addFile(OWNER, { spaceId: space.id, elephantId: elephant.id, source: "https://youtu.be/abcdefghijk",
      ...(await store(h, space.id, "podcast.mp4", "x".repeat(300), storage)) });
    await h.board.addFile(OWNER, { spaceId: space.id, library: true, ...(await store(h, space.id, "logo.png", "x".repeat(20), storage)) });
    await published(h, space.id, elephant.id, async (ideaId) =>
      [(await h.board.addMaterial(OWNER, { ideaId, ...(await store(h, space.id, "cut.mp4", "y".repeat(50), storage)) })).id]);
    const stats = await storage.stats(OWNER, space.id);
    expect(stats).toMatchObject({ total: 370, totals: { elephant: 300, library: 20, working: 50, chat: 0 }, soon: 50, soonAt: h.clock.now + 7 * DAY,
      disk: { free: 500, total: 1_000 } });
    expect(stats.biggest.map((file) => [file.name, file.freeable, file.uses])).toEqual([
      ["podcast.mp4", true, ["🐘 Подкаст з Дмитром"]], ["cut.mp4", false, ["Ріл з подкасту"]], ["logo.png", false, ["Постійні файли"]]]);
    expect(await storage.stats(SASHA, space.id).catch((error: { code: string }) => error.code)).toBe("CONTENT_DENIED");
  });
});

describe("files for agents (spec 021 FR-020–FR-027)", () => {
  it("lists files by elephant and source, keeps a workspace file in an elephant and uses it in an idea without a copy", async () => {
    const h = await harness();
    const { space, elephant } = await podcast(h);
    const { storage } = storageOf(h, new FakeReels());
    const workspace = join(h.dir, "ws");
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "podcast.mp4"), "the podcast");
    const deps = { db: h.db, board: h.board, views: h.views, files: h.files, storage, link: () => "http://x" };
    const call: AbilityCall = { scope: { ownerId: 1, botId: "b", chatId: 1, topicId: null }, agentId: "beast", userId: 1, owner: true,
      workspace, signal: new AbortController().signal };
    const added = await invokeAbility(deps, "content_file_add", { space: space.id, elephant: "Подкаст з Дмитром", path: "podcast.mp4",
      source: "https://www.youtube.com/watch?v=abcdefghijk&t=10" }, call) as { ok: true; file: { id: string } };
    expect(added).toMatchObject({ ok: true, file: { name: "podcast.mp4", kind: "video", elephant: { id: elephant.id, name: "Подкаст з Дмитром" } } });
    const again = await invokeAbility(deps, "content_file_add", { space: space.id, elephant: elephant.id, path: "podcast.mp4" }, call);
    expect(again).toMatchObject({ ok: true, message: "This file is there already." });

    const bySource = await invokeAbility(deps, "content_files", { space: space.id, source: "https://youtu.be/abcdefghijk" }, call);
    expect(bySource).toMatchObject({ ok: true, files: [{ id: added.file.id, source: "https://www.youtube.com/watch?v=abcdefghijk&t=10" }] });
    expect(await invokeAbility(deps, "content_files", { space: space.id, source: "https://youtu.be/zzzzzzzzzzz" }, call)).toMatchObject({ files: [] });
    expect(await invokeAbility(deps, "content_elephants", { space: space.id }, call)).toMatchObject({ elephants: [{ name: "Подкаст з Дмитром", files: 1 }] });

    const idea = await h.board.addIdea(OWNER, { spaceId: space.id, title: "Ріли" });
    const used = await invokeAbility(deps, "content_material_attach", { idea: idea.id, from: added.file.id }, call) as { ok: true; id: string };
    const [material] = (await h.board.idea(OWNER, idea.id)).materials;
    expect(material).toMatchObject({ id: used.id, file: (await h.board.material(OWNER, added.file.id)).file });

    const fetched = await invokeAbility(deps, "content_material_fetch", { id: added.file.id }, call) as { ok: true; path: string };
    expect(fetched.path).toContain("content-materials");
    await invokeAbility(deps, "content_file_update", { id: added.file.id, free: true }, call);
    expect(await invokeAbility(deps, "content_material_fetch", { id: added.file.id }, call)).toMatchObject({ ok: false, code: "CONTENT_FILE_FREED" });
    await storage.idle();
    expect(await invokeAbility(deps, "content_material_fetch", { id: added.file.id }, call)).toMatchObject({ ok: true });
  });
});

describe("chat attachments over HTTP (spec 021 FR-040–FR-045)", () => {
  async function start(h: Harness, chats: BoardChat, storage: Storage) {
    const uiPath = join(h.dir, "ui.html");
    await writeFile(uiPath, "<!doctype html><title>Board</title>");
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    server = new WebServer({ host: "127.0.0.1", port, owner: OWNER, key: KEY, db: h.db, board: h.board, views: h.views, files: h.files,
      publisher: h.publisher, uiPath, record: () => undefined, boardChat: chats, storage });
    await server.start();
    const origin = `http://127.0.0.1:${port}`;
    const login = await fetch(`${origin}/?key=${KEY}`, { redirect: "manual" });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] as string;
    return {
      json: (path: string, body?: unknown) => fetch(`${origin}${path}`, body === undefined ? { headers: { cookie } } : { method: "POST",
        headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json() as Promise<any>),
      upload: (path: string, body: string) => fetch(`${origin}${path}`, { method: "POST", headers: { cookie, origin, "content-type": "application/octet-stream" },
        body }).then((r) => r.json() as Promise<any>),
      raw: (path: string) => fetch(`${origin}${path}`, { headers: { cookie } }),
    };
  }

  it("sends board chat files to the agent, lists elephant files, frees and keeps a post's files", async () => {
    const h = await harness();
    const { space, elephant } = await podcast(h);
    const { storage } = storageOf(h);
    const chats = new BoardChat(h.board, h.agents, () => undefined);
    const web = await start(h, chats, storage);

    const photo = await web.upload(`/api/upload?chat=${space.id}&name=event.jpg`, "jpeg bytes");
    expect(photo).toMatchObject({ ok: true, material: { kind: "photo", name: "event.jpg" } });
    const sent = await web.json(`/api/board-chat?space=${space.id}`, { text: "", attachments: [photo.material.id] });
    await chats.idle();
    expect(h.agents.asked[0]!.text).toContain(`Attached: ${photo.material.id} "event.jpg" (photo, 10 bytes)`);
    expect(sent.messages[0]).toMatchObject({ text: "", attachments: [{ id: photo.material.id }] });
    expect((await web.raw(`/files/${photo.material.id}`)).status).toBe(200);
    const vernadsky = (await h.board.spaces(OWNER)).find((item) => item.name === "Vernadsky")!;
    const mine = await h.board.addFile(OWNER, { spaceId: vernadsky.id, chatId: (await h.board.boardChat(OWNER, vernadsky.id)).chat.id,
      ...(await store(h, vernadsky.id, "private.jpg", "mine")) });
    expect(await h.board.material(SASHA, mine.material.id).catch((error: { code: string }) => error.code)).toBe("CONTENT_NOT_FOUND");
    expect(await h.board.material(OWNER, mine.material.id)).toMatchObject({ id: mine.material.id });

    const file = await web.upload(`/api/upload?elephant=${elephant.id}&name=podcast.mp4`, "podcast");
    expect(await web.upload(`/api/upload?elephant=${elephant.id}&name=same.mp4`, "podcast")).toMatchObject({ existing: true, material: { id: file.material.id } });
    expect(await web.json(`/api/files/${file.material.id}`, { source: "https://youtu.be/abcdefghijk" })).toMatchObject({ material: { source: "https://youtu.be/abcdefghijk" } });
    expect(await web.json(`/api/files?space=${space.id}&elephant=${elephant.id}`)).toMatchObject({ files: [{ id: file.material.id }] });
    expect(await web.json(`/api/files/${file.material.id}/free`, {})).toMatchObject({ material: { freed: true } });
    expect((await web.raw(`/files/${file.material.id}`)).status).toBe(410);
    expect(await web.json(`/api/storage?space=${space.id}`)).toMatchObject({ ok: true, total: 10, totals: { elephant: 0, chat: 10 } });

    const idea = await h.board.addIdea(OWNER, { spaceId: space.id, title: "Пост" });
    expect(await web.json(`/api/ideas/${idea.id}/keep`, { keep: true })).toMatchObject({ ok: true });
    expect((await h.board.idea(OWNER, idea.id)).idea.keepFiles).toBe(true);

    await chats.newSession(await h.board.space(space.id), (await h.board.boardChat(OWNER, space.id)).chat);
    h.clock.now += 2 * 3_600_000;
    await storage.sweep();
    expect(await h.board.material(OWNER, photo.material.id).catch((error: { code: string }) => error.code)).toBe("CONTENT_NOT_FOUND");
  });

  it("carries post chat attachments to the agent with the post (FR-045)", async () => {
    const h = await harness();
    const { space } = await podcast(h);
    const idea = await h.board.addIdea(OWNER, { spaceId: space.id, title: "Пост" });
    const post = await h.board.createDraft(agent("beast"), { ideaId: idea.id, texts: { site: "Текст" } });
    const shot = await h.board.addMaterial(OWNER, { ideaId: idea.id, attachment: true, ...(await store(h, space.id, "shot.png", "png")) });
    await h.board.addComment(OWNER, post.id, "Додай це фото", true, undefined, [shot.id]);
    await h.chat.idle();
    expect(h.agents.asked[0]!.text).toContain(`Attached: ${shot.id} "shot.png" (photo, 3 bytes)`);
    const view = await h.views.post(post.id, OWNER);
    expect(view.comments.find((comment) => comment.author === "person:owner@example.com")).toMatchObject({ attachments: [{ id: shot.id }] });
    expect(await h.board.addComment(OWNER, post.id, "x", true, undefined, ["m-unknown"]).catch((error: { code: string }) => error.code))
      .toBe("CONTENT_NOT_FOUND");
  });
});
