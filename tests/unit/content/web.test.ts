import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { invokeAbility } from "../../../src/modules/content/abilities.js";
import { backup, restore } from "../../../src/modules/content/core/backup.js";
import { openEmbedded } from "../../../src/modules/content/db/db.js";
import type { AbilityCall } from "../../../src/modules/core-api.js";
import { WebServer } from "../../../src/modules/content/web/server.js";
import { harness, OWNER, twoSpaces, type Harness } from "./helpers.js";

const KEY = "k".repeat(43);
let server: WebServer | undefined;
afterEach(async () => { await server?.stop(); server = undefined; });

async function start(h: Harness): Promise<{ origin: string; cookie: string }> {
  const uiPath = join(h.dir, "ui.html");
  await writeFile(uiPath, "<!doctype html><title>Board</title>");
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  server = new WebServer({ host: "127.0.0.1", port, owner: OWNER, key: KEY, db: h.db, board: h.board, views: h.views, files: h.files,
    publisher: h.publisher, uiPath, record: () => undefined,
    postModel: (space, post) => h.chat.model(space, post), setPostModel: (space, post, model) => h.chat.setModel(space, post, model),
    stopPost: (postId) => h.chat.stop(postId) });
  await server.start();
  const origin = `http://127.0.0.1:${port}`;
  const login = await fetch(`${origin}/?key=${KEY}`, { redirect: "manual" });
  expect(login.status).toBe(303);
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] as string;
  return { origin, cookie };
}

describe("web board", () => {
  it("needs the key, the right Host and the board's Origin", async () => {
    const h = await harness();
    const { origin, cookie } = await start(h);
    expect((await fetch(`${origin}/api/me`)).status).toBe(401);
    expect((await fetch(`${origin}/?key=wrong`, { redirect: "manual" })).status).toBe(401);
    const me = await (await fetch(`${origin}/api/me`, { headers: { cookie } })).json();
    expect(me).toMatchObject({ ok: true, owner: true, spaces: [] });
    const foreign = await fetch(`${origin}/api/spaces`, { method: "POST", headers: { cookie, origin: "https://evil.example", "content-type": "application/json" },
      body: JSON.stringify({ name: "X", kind: "simple" }) });
    expect(foreign.status).toBe(403);
    const created = await fetch(`${origin}/api/spaces`, { method: "POST", headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({ name: "YouTube", kind: "simple" }) });
    expect(await created.json()).toMatchObject({ ok: true, space: { name: "YouTube", kind: "simple", role: "owner" } });
  });

  it("runs a post from upload to approval over HTTP", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const { origin, cookie } = await start(h);
    const json = (path: string, body: unknown) => fetch(`${origin}${path}`, { method: "POST",
      headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json() as Promise<any>);
    const idea = (await json("/api/ideas", { space: youtube.id, title: "Desk tour" })).idea;
    const item = (await json(`/api/ideas/${idea.id}/checklist`, { description: "photo of the desk", expects: "photo" })).item;
    const uploaded = await (await fetch(`${origin}/api/upload?idea=${idea.id}&item=${item.id}&name=desk.jpg`, { method: "POST",
      headers: { cookie, origin, "content-type": "image/jpeg" }, body: Buffer.from("jpeg") })).json() as any;
    expect(uploaded.material).toMatchObject({ kind: "photo", bytes: 4 });
    const file = await fetch(`${origin}${uploaded.material.url}`, { headers: { cookie, range: "bytes=1-2" } });
    expect(file.status).toBe(206);
    expect(await file.text()).toBe("pe");
    const post = await h.board.createDraft({ kind: "agent", agentId: "beast", ownerWord: false }, { ideaId: idea.id, texts: { "tg-main": "Hello" } });
    let view = await json(`/api/posts/${post.id}/action`, { action: "work" });
    expect(view.allowed).toMatchObject({ edit: true, ready: true, approve: false });
    view = await json(`/api/posts/${post.id}/version`, { texts: { "tg-main": "Hello!" }, media: [{ materialId: uploaded.material.id }], expectedVersion: 1 });
    expect(view.post).toMatchObject({ version: 2, cover: { kind: "photo" }, column: "work" });
    const stale = await json(`/api/posts/${post.id}/version`, { texts: { "tg-main": "late" }, media: [], expectedVersion: 1 });
    expect(stale).toMatchObject({ ok: false, code: "CONTENT_CONFLICT" });
    view = await json(`/api/posts/${post.id}/action`, { action: "ready" });
    expect(view.post).toMatchObject({ column: "approved", waits: { reason: "schedule" } });
    expect(view.allowed).toMatchObject({ approve: false, schedule: true });
    expect(view.allowed.rename).toBe(true);
    view = await json(`/api/posts/${post.id}/title`, { title: "Desk tour, renamed" });
    expect(view.post).toMatchObject({ title: "Desk tour, renamed", column: "approved", version: 2 });
    expect(await json(`/api/posts/${post.id}/title`, { title: " " })).toMatchObject({ ok: false });
    const mine = await json("/api/posts", { space: youtube.id, title: "My own post", accounts: ["tg-main"], column: "work" });
    expect(mine).toMatchObject({ ok: true, post: { title: "My own post", column: "work" }, allowed: { edit: true } });
    expect(await json(`/api/posts/${mine.post.id}/action`, { action: "ready" })).toMatchObject({ ok: false, code: "CONTENT_EMPTY_POST" });
    expect(await json("/api/posts", { idea: idea.id, accounts: ["tg-main"], column: "drafts" })).toMatchObject({ ok: true, post: { column: "drafts", ideaId: idea.id } });
    expect(await json(`/api/ideas/${idea.id}/delete`, {})).toMatchObject({ ok: false, code: "CONTENT_WRONG_COLUMN" }); // its post is approved
    const spare = (await json("/api/ideas", { space: youtube.id, title: "Spare" })).idea;
    expect(await json(`/api/ideas/${spare.id}`, { title: "Spare, edited", body: "Details" })).toMatchObject({ ok: true, idea: { title: "Spare, edited", body: "Details" } });
    const sparePhoto = await (await fetch(`${origin}/api/upload?idea=${spare.id}&name=spare.jpg`, { method: "POST",
      headers: { cookie, origin, "content-type": "image/jpeg" }, body: Buffer.from("jpeg") })).json() as any;
    expect((await fetch(`${origin}${sparePhoto.material.url}`, { headers: { cookie } })).status).toBe(200);
    expect(await json(`/api/ideas/${spare.id}/delete`, {})).toMatchObject({ ok: true, deleted: true });
    expect((await fetch(`${origin}${sparePhoto.material.url}`, { headers: { cookie } })).status).toBe(404);
    const [stored] = await h.db.query<{ n: number }>("select count(*)::int as n from materials where idea_id = $1", [spare.id]);
    expect(stored?.n).toBe(0);
    const board = await (await fetch(`${origin}/api/board?space=${youtube.id}`, { headers: { cookie } })).json() as any;
    expect(board.posts.map((p: { column: string }) => p.column).sort()).toEqual(["approved", "drafts", "work"]);
  });
});

describe("agent model in a post's chat (FR-029)", () => {
  it("shows the default, switches one post's model for its next messages and refuses a model not offered", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const { origin, cookie } = await start(h);
    const json = (path: string, body?: unknown) => fetch(`${origin}${path}`, body === undefined ? { headers: { cookie } } : { method: "POST",
      headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json() as Promise<any>);
    const beast = { kind: "agent" as const, agentId: "beast", ownerWord: false };
    const idea = await h.board.addIdea(OWNER, { spaceId: youtube.id, title: "Desk tour", source: "board" });
    const post = await h.board.createDraft(beast, { ideaId: idea.id, texts: { "tg-main": "Hello" } });
    const other = await h.board.createDraft(beast, { ideaId: idea.id, texts: { "tg-main": "Other" } });

    expect(await json(`/api/posts/${post.id}/model`)).toEqual({ ok: true, available: true, canChange: true, agentId: "beast",
      current: "model-default", models: h.agents.offered });
    expect(await json(`/api/posts/${post.id}/model`, { model: "model-strong" })).toMatchObject({ ok: true, current: "model-strong" });
    expect(await json(`/api/posts/${post.id}/model`, { model: "model-x" })).toMatchObject({ ok: false, code: "CONTENT_MODEL_UNKNOWN" });
    expect(await json(`/api/posts/${other.id}/model`)).toMatchObject({ current: "model-default" });

    await json(`/api/posts/${post.id}/comments`, { text: "скороти", forAgent: true });
    await json(`/api/posts/${other.id}/comments`, { text: "скороти", forAgent: true });
    await h.chat.idle();
    expect(h.agents.answeredWith).toEqual(["model-strong", "model-default"]);
  });
});

describe("chat commands, as in Telegram (FR-029, FR-030)", () => {
  async function setup() {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const { origin, cookie } = await start(h);
    const say = (postId: string, text: string) => fetch(`${origin}/api/posts/${postId}/comments`, { method: "POST",
      headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify({ text, forAgent: true }) }).then((r) => r.json() as Promise<any>);
    const idea = await h.board.addIdea(OWNER, { spaceId: youtube.id, title: "Desk tour", source: "board" });
    const post = await h.board.createDraft({ kind: "agent", agentId: "beast", ownerWord: false }, { ideaId: idea.id, texts: { "tg-main": "Hello" } });
    return { h, say, post, origin, cookie };
  }

  it("/stop stops the answer and drops queued messages; nothing is left for the agent's inbox", async () => {
    const { h, say, post } = await setup();
    h.agents.hold = true;
    await say(post.id, "перепиши");
    await say(post.id, "і ще заголовок");
    expect(h.chat.thinking(post.id)).toBe(true);
    const stopped = await say(post.id, "/stop");
    expect(stopped.notice).toBe("Агента зупинено.");
    await h.chat.idle();
    expect(h.agents.asked.map((asked) => asked.text.split("\n")[0])).toEqual(["перепиши"]);
    const view = (await h.board.post(OWNER, post.id)).comments.map((comment) => comment.text);
    expect(view.sort()).toEqual(["⏹ Зупинено.", "і ще заголовок", "перепиши"].sort());
    expect(await h.board.inbox({ kind: "agent", agentId: "beast", ownerWord: false })).toEqual([]);
    expect((await say(post.id, "/stop")).notice).toBe("Агент зараз нічого не пише.");

    h.agents.hold = false;
    await say(post.id, "а тепер скороти");
    await h.chat.idle();
    expect(h.agents.asked.map((asked) => asked.text.split("\n")[0])).toEqual(["перепиши", "а тепер скороти"]);
  });

  it("passes what is on the writer's screen to the agent with a message, and rejects a malformed screen", async () => {
    const { h, post, origin, cookie } = await setup();
    const send = (body: unknown) => fetch(`${origin}/api/posts/${post.id}/comments`, { method: "POST",
      headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await send({ text: "підбери мем", forAgent: true, screen: { network: "tg-main", unsaved: { "tg-main": "Hello, world" } } })).status).toBe(200);
    await h.chat.idle();
    expect(h.agents.asked[0]!.text).toContain('"""\nHello, world\n"""');
    expect((await send({ text: "x", forAgent: true, screen: { network: "tg-main", secret: 1 } })).status).toBe(400);
  });

  it("/model shows the model and switches it by a short name", async () => {
    const { h, say, post } = await setup();
    expect((await say(post.id, "/model")).notice).toContain("Модель: Default.");
    expect((await say(post.id, "/model strong")).notice).toBe("Модель змінено: Strong. Діє з наступного повідомлення.");
    expect((await say(post.id, "/model Strong")).notice).toBe("Агент уже відповідає моделлю Strong.");
    expect((await say(post.id, "/model opus")).notice).toContain("Моделі «opus» немає.");
    h.agents.offered = [...h.agents.offered, { id: "model-stronger", name: "Stronger" }];
    expect((await say(post.id, "/model stro")).notice).toContain("підходить кільком моделям");
    expect((await h.board.post(OWNER, post.id)).comments).toEqual([]);
    expect(h.agents.asked).toEqual([]);
  });
});

describe("agent abilities", () => {
  const call = (h: Harness, agentId: string, owner: boolean): AbilityCall => ({
    scope: { ownerId: 1, botId: "b", chatId: 1, topicId: null }, agentId, userId: 1, owner, workspace: h.dir, signal: new AbortController().signal,
  });

  it("adds an idea with a checklist, attaches a workspace file and writes a draft", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const deps = { db: h.db, board: h.board, views: h.views, files: h.files, link: () => "http://127.0.0.1/?key=x" };
    const added = await invokeAbility(deps, "content_idea_add", { space: youtube.id, title: "Why Densemble", source: "chat 12.12",
      proposed: [{ account: "tg-main", format: "post" }], checklist: [{ description: "30 seconds at the desk", expects: "video" }] }, call(h, "beast", false));
    expect(added).toMatchObject({ ok: true });
    await mkdir(join(h.dir, "clips"), { recursive: true });
    await writeFile(join(h.dir, "clips", "desk.mp4"), "mp4");
    const idea = String((added as unknown as { id: string }).id);
    const [item] = await h.board.itemsOfIdea(idea);
    const attached = await invokeAbility(deps, "content_material_attach", { idea, path: "clips/desk.mp4", item: item?.id }, call(h, "beast", false));
    expect(attached).toMatchObject({ ok: true, kind: "video" });
    expect(await invokeAbility(deps, "content_material_attach", { idea, path: "/etc/hosts" }, call(h, "beast", false))).toMatchObject({ ok: false, code: "CONTENT_MEDIA_INVALID" });
    const written = await invokeAbility(deps, "content_post_write", { idea, texts: { "tg-main": "Draft" } }, call(h, "beast", false));
    expect(written).toMatchObject({ ok: true, column: "drafts", version: 1 });
    const renamed = await invokeAbility(deps, "content_post_write", { post: String((written as unknown as { id: string }).id), title: "Why Densemble, shorter" },
      call(h, "beast", false));
    expect(renamed).toMatchObject({ ok: true, title: "Why Densemble, shorter", column: "drafts", version: 1 });
    const memeFile = join(h.dir, "clips", "meme.jpg");
    await writeFile(memeFile, "jpeg");
    const meme = await invokeAbility(deps, "content_material_attach", { idea, path: "clips/meme.jpg" }, call(h, "beast", false));
    const post = String((written as unknown as { id: string }).id), materialId = String((meme as unknown as { id: string }).id);
    expect(await invokeAbility(deps, "content_post_memes", { post, memes: [{ materialId, template: "javascript:alert(1)" }] }, call(h, "beast", false)))
      .toMatchObject({ ok: false, code: "CONTENT_BAD_INPUT" });
    expect(await invokeAbility(deps, "content_post_memes", { post, memes: [{ materialId, template: "https://imgflip.com/memegenerator/Two-Buttons" }] },
      call(h, "beast", false))).toMatchObject({ ok: true, memes: 1 });
    expect(await invokeAbility(deps, "content_board_link", {}, call(h, "beast", false))).toMatchObject({ ok: false, code: "CONTENT_OWNER_WORD_REQUIRED" });
    expect(await invokeAbility(deps, "content_spaces", {}, call(h, "smm", false))).toMatchObject({ ok: true, spaces: [{ name: "Vernadsky" }] });
  });
});

describe("setting the board up (agent on the owner's word)", () => {
  it("creates the space with itself and the social accounts, then works in it", async () => {
    const h = await harness();
    const deps = { db: h.db, board: h.board, views: h.views, files: h.files, link: () => "http://127.0.0.1/?key=x",
      socialAccounts: () => [{ id: "tg-main", network: "telegram", displayName: "Telegram", permittedAgents: ["beast"] },
        { id: "li-main", network: "linkedin", displayName: "LinkedIn", permittedAgents: [] }] };
    const call = (owner: boolean): AbilityCall => ({ scope: { ownerId: 1, botId: "b", chatId: 1, topicId: null }, agentId: "beast", userId: 1,
      owner, workspace: h.dir, signal: new AbortController().signal });
    expect(await invokeAbility(deps, "content_spaces", {}, call(true))).toMatchObject({ ok: true, spaces: [],
      socialAccounts: [{ id: "tg-main", yours: true }, { id: "li-main", yours: false }], message: expect.stringContaining("content_space_setup") });
    expect(await invokeAbility(deps, "content_space_setup", { name: "YouTube" }, call(false))).toMatchObject({ ok: false, code: "CONTENT_OWNER_WORD_REQUIRED" });
    expect(await invokeAbility(deps, "content_space_setup", { name: "YouTube", accounts: ["nope"] }, call(true))).toMatchObject({ ok: false, code: "CONTENT_ACCOUNT_UNKNOWN" });
    const made = await invokeAbility(deps, "content_space_setup", { name: "YouTube", accounts: ["tg-main", { account: "yt", label: "YouTube", network: "manual" }] }, call(true));
    expect(made).toMatchObject({ ok: true, created: true, space: { name: "YouTube", kind: "simple", agents: ["beast"],
      accounts: expect.arrayContaining([{ account: "tg-main", label: "Telegram", network: "telegram" }, { account: "yt", label: "YouTube", network: "manual" }]) } });
    const again = await invokeAbility(deps, "content_space_setup", { name: "youtube", accounts: ["li-main"] }, call(true));
    expect(again).toMatchObject({ ok: true, created: false });
    expect((await h.board.allSpaces(OWNER))).toHaveLength(1);
    const space = String((made as any).space.id);
    expect(await invokeAbility(deps, "content_idea_add", { space, title: "First", proposed: [{ account: "tg-main" }] }, call(false))).toMatchObject({ ok: true });
  });
});

describe("approvers of a team space over HTTP (FR-002a)", () => {
  it("the owner marks a member an approver and back, keeping the name; the board shows columns without final review", async () => {
    const h = await harness();
    const { youtube, vernadsky } = await twoSpaces(h);
    const { origin, cookie } = await start(h);
    const json = (path: string, body: unknown) => fetch(`${origin}${path}`, { method: "POST",
      headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json() as Promise<any>);
    let reply = await json(`/api/spaces/${vernadsky.id}/members`, { email: "petro@example.com", name: "Petro" });
    expect(reply.space.members).toEqual([{ email: "sasha@example.com", name: "Sasha", approver: true }, { email: "petro@example.com", name: "Petro", approver: false }]);
    expect(reply.space.columns).toEqual(["drafts", "work", "ready", "approved", "scheduled", "comment", "published"]);
    reply = await json(`/api/spaces/${vernadsky.id}/members`, { email: "petro@example.com", approver: true });
    expect(reply.space.members[1]).toEqual({ email: "petro@example.com", name: "Petro", approver: true });
    reply = await json(`/api/spaces/${vernadsky.id}/members`, { email: "sasha@example.com", approver: false });
    expect(reply.space.members[0]).toEqual({ email: "sasha@example.com", name: "Sasha", approver: false });
    expect(await json(`/api/spaces/${vernadsky.id}`, { finalReview: true })).toMatchObject({ ok: false });
    const board = await (await fetch(`${origin}/api/board?space=${youtube.id}`, { headers: { cookie } })).json() as any;
    expect(board.space.columns).toEqual(["drafts", "work", "approved", "scheduled", "comment", "published"]);
  });
});

describe("abilities from a post's chat", () => {
  it("act on the word of the person who wrote in the chat, not on the owner's chat", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const idea = await h.board.addIdea(OWNER, { spaceId: youtube.id, title: "Chat approval" });
    const post = await h.board.createDraft({ kind: "agent", agentId: "beast", ownerWord: false }, { ideaId: idea.id, texts: { "tg-main": "Hi" } });
    await h.board.takeIntoWork(OWNER, post.id);
    const speakers = new Map<string, typeof OWNER>();
    const deps = { db: h.db, board: h.board, views: h.views, files: h.files, link: () => "http://127.0.0.1/?key=x",
      speakerOf: (conversation: string) => speakers.get(conversation) as any };
    const call: AbilityCall = { scope: { ownerId: 1, botId: "b", chatId: -8e15 - 1, topicId: null }, agentId: "beast", userId: 1, owner: true,
      workspace: h.dir, signal: new AbortController().signal, conversation: `post:${post.id}` };
    expect(await invokeAbility(deps, "content_post_move", { id: post.id, to: "ready", force: true }, call))
      .toMatchObject({ ok: false, code: "CONTENT_OWNER_WORD_REQUIRED" });
    speakers.set(`post:${post.id}`, OWNER);
    expect(await invokeAbility(deps, "content_post_move", { id: post.id, to: "ready", force: true }, call)).toMatchObject({ ok: true });
    const queued = (await h.board.post(OWNER, post.id)).post;
    expect(queued.column).toBe("approved");
    const [approval] = await h.board.currentApprovals(queued);
    expect(approval).toMatchObject({ by: "person:owner@example.com", via: "agent:beast" });
  });
});

describe("quick commands (FR-046, FR-047)", () => {
  it("are changed on the board by people of the space and by an agent on the word of whoever wrote in the chat", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const { origin, cookie } = await start(h);
    const set = (body: unknown) => fetch(`${origin}/api/spaces/${youtube.id}/commands`, { method: "POST",
      headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => [r.status, await r.json()] as [number, any]);
    const [status, done] = await set({ network: "linkedin", commands: ["Адаптуй під інші соцмережі"] });
    expect(status).toBe(200);
    expect(done.space).toMatchObject({ role: "owner", commands: { networks: { linkedin: ["Адаптуй під інші соцмережі"] } } });
    expect((await set({ commands: ["x".repeat(81)] }))[0]).toBe(400);

    const speakers = new Map<string, typeof OWNER>();
    const deps = { db: h.db, board: h.board, views: h.views, files: h.files, link: () => "http://127.0.0.1/?key=x",
      speakerOf: (conversation: string) => speakers.get(conversation) as any };
    const call: AbilityCall = { scope: { ownerId: 1, botId: "b", chatId: -8e15 - 1, topicId: null }, agentId: "beast", userId: 1, owner: true,
      workspace: h.dir, signal: new AbortController().signal, conversation: "post:p-1" };
    const input = { space: youtube.id, commands: ["Скороти", "Хук"] };
    expect(await invokeAbility(deps, "content_space_commands", input, call)).toMatchObject({ ok: false, code: "CONTENT_OWNER_WORD_REQUIRED" });
    speakers.set("post:p-1", OWNER);
    expect(await invokeAbility(deps, "content_space_commands", input, call))
      .toMatchObject({ ok: true, commands: { all: ["Скороти", "Хук"], networks: { linkedin: ["Адаптуй під інші соцмережі"] } } });
    const listed = await invokeAbility(deps, "content_spaces", {}, call) as any;
    expect(listed.spaces.find((space: any) => space.id === youtube.id).commands.all).toEqual(["Скороти", "Хук"]);
  });
});

describe("elephants and directions (spec 015)", () => {
  it("are managed over HTTP and shown on the board, on ideas and on cards", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const { origin, cookie } = await start(h);
    const json = (path: string, body?: unknown) => fetch(`${origin}${path}`, { method: "POST",
      headers: { cookie, origin, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      .then((r) => r.json() as Promise<any>);
    const zoo = await json(`/api/spaces/${youtube.id}/directions`, { name: "Career" });
    expect(zoo).toMatchObject({ ok: true, directions: [{ name: "Career", color: "#7A5C9E", position: 0 }], elephants: [] });
    const direction = zoo.directions[0].id;
    const added = await json(`/api/spaces/${youtube.id}/elephants`, { name: "Interviews", direction });
    expect(added).toMatchObject({ ok: true, elephant: { name: "Interviews", direction, archived: false, favourite: null },
      elephants: [{ name: "Interviews" }] });
    const second = (await json(`/api/spaces/${youtube.id}/elephants`, { name: "Hiring" })).elephant;
    expect(await json(`/api/elephants/${second.id}`, { state: "favourite" })).toMatchObject({ elephants: [{ name: "Hiring", favourite: 0 }, { name: "Interviews" }] });
    expect(await json(`/api/elephants/${second.id}`, { colour: "x" })).toMatchObject({ ok: false, code: "CONTENT_BAD_INPUT" });
    expect(await json(`/api/directions/${direction}`, { name: "Career growth", color: "#548A83" })).toMatchObject({ directions: [{ name: "Career growth", color: "#548A83" }] });
    const idea = (await json("/api/ideas", { space: youtube.id, title: "Mock interview", elephants: [added.elephant.id, second.id] })).idea;
    expect(idea.elephants).toEqual([added.elephant.id, second.id]);
    expect((await json(`/api/ideas/${idea.id}/elephants`, { elephants: [second.id, second.id] })).idea.elephants).toEqual([second.id]);
    expect(await json(`/api/ideas/${idea.id}/elephants`, { elephants: ["e-missing"] })).toMatchObject({ ok: false, code: "CONTENT_ELEPHANT_UNKNOWN" });
    await h.board.createDraft({ kind: "agent", agentId: "beast", ownerWord: false }, { ideaId: idea.id, texts: { "tg-main": "Hi" } });
    const board = await (await fetch(`${origin}/api/board?space=${youtube.id}`, { headers: { cookie } })).json() as any;
    expect(board.directions).toEqual([{ id: direction, name: "Career growth", color: "#548A83", position: 0 }]);
    expect(board.elephants).toHaveLength(2);
    expect(board.elephants[0]).toEqual({ id: second.id, name: "Hiring", direction: null, archived: false, favourite: 0,
      createdAt: expect.any(Number), updatedAt: expect.any(Number) });
    expect(board.ideas[0].elephants).toEqual([second.id]);
    expect(board.posts[0]).toMatchObject({ elephants: [second.id], publishedAt: null });
    expect(await json(`/api/directions/${direction}/delete`)).toMatchObject({ ok: true, directions: [], elephants: [{ name: "Hiring" }, { name: "Interviews", direction: null }] });
    expect(await json(`/api/elephants/${second.id}/delete`, {})).toMatchObject({ ok: true, elephants: [{ name: "Interviews" }] });
    expect((await h.board.ideaElephants([idea.id])).has(idea.id)).toBe(false);
    expect(await json(`/api/elephants/${second.id}`, { name: "Gone" })).toMatchObject({ ok: false, code: "CONTENT_ELEPHANT_UNKNOWN" });
  });

  it("are filtered, attached and managed by agents", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const deps = { db: h.db, board: h.board, views: h.views, files: h.files, link: () => "http://127.0.0.1/?key=x" };
    const call: AbilityCall = { scope: { ownerId: 1, botId: "b", chatId: 1, topicId: null }, agentId: "beast", userId: 1, owner: false,
      workspace: h.dir, signal: new AbortController().signal };
    const ask = (name: string, args: unknown) => invokeAbility(deps, name, args, call) as Promise<any>;
    expect(await ask("content_elephant_manage", { space: youtube.id, action: "direction_add", name: "Career" })).toMatchObject({ ok: true });
    const managed = await ask("content_elephant_manage", { space: youtube.id, action: "elephant_add", name: "Interviews", direction: "career" });
    expect(managed.elephants).toEqual([expect.objectContaining({ name: "Interviews", direction: { id: expect.any(String), name: "Career" }, state: "active" })]);
    await ask("content_elephant_manage", { space: youtube.id, action: "elephant_add", name: "Hiring" });
    const tagged = await ask("content_idea_add", { space: youtube.id, title: "Mock interview", elephants: ["interviews", "Hiring"] });
    expect(tagged).toMatchObject({ ok: true });
    const plain = await ask("content_idea_add", { space: youtube.id, title: "Plain" });
    expect(await ask("content_idea_add", { space: youtube.id, title: "x", elephants: ["Unknown"] })).toMatchObject({ ok: false, code: "CONTENT_ELEPHANT_UNKNOWN" });
    const byName = await ask("content_list", { space: youtube.id, elephant: "INTERVIEWS" });
    expect(byName.ideas.map((idea: any) => idea.id)).toEqual([tagged.id]);
    expect(byName.ideas[0].elephants.map((e: any) => e.name)).toEqual(["Interviews", "Hiring"]);
    expect((await ask("content_list", { space: youtube.id, elephant: "none" })).ideas.map((idea: any) => idea.id)).toEqual([plain.id]);
    expect((await ask("content_list", { space: youtube.id, direction: "Career" })).ideas.map((idea: any) => idea.id)).toEqual([tagged.id]);
    expect(await ask("content_idea_update", { id: plain.id, elephants: ["Hiring"] })).toMatchObject({ ok: true });
    expect((await ask("content_get", { id: plain.id })).idea.elephants).toEqual([{ id: expect.any(String), name: "Hiring" }]);
    const zoo = await ask("content_elephants", { space: youtube.id });
    expect(zoo.elephants.find((e: any) => e.name === "Hiring")).toMatchObject({ cards: 2, lastAt: expect.any(String) });
    expect(await ask("content_elephant_manage", { space: youtube.id, action: "elephant_update", id: "Hiring", state: "archived" }))
      .toMatchObject({ ok: true, elephants: expect.arrayContaining([expect.objectContaining({ name: "Hiring", state: "archived" })]) });
    expect(await invokeAbility(deps, "content_elephants", { space: youtube.id }, { ...call, agentId: "smm" })).toMatchObject({ ok: false, code: "CONTENT_DENIED" });
  });
});

describe("backup (FR-026, SC-007)", () => {
  it("restores the board and its files into an empty instance", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const idea = await h.board.addIdea(OWNER, { spaceId: youtube.id, title: "Keep me" });
    const { Readable } = await import("node:stream");
    const stored = await h.files.write(youtube.id, "a.jpg", Readable.from([Buffer.from("img")]));
    await h.board.addMaterial(OWNER, { ideaId: idea.id, ...stored });
    const file = await backup(h.db, h.files.root, join(h.dir, "backup"), 14);
    const fresh = await openEmbedded();
    const result = await restore(fresh, join(h.dir, "restored"), file);
    expect(result.files).toBe(1);
    const [row] = await fresh.query<{ title: string }>("select title from ideas");
    expect(row?.title).toBe("Keep me");
    await expect(restore(fresh, join(h.dir, "restored"), file)).rejects.toThrow("not empty");
  });

  it("restores a backup made before the planning queue in today's workflow", async () => {
    const h = await harness();
    await mkdir(join(h.dir, "old"), { recursive: true });
    const file = join(h.dir, "old", "content-backup-2026-12-20.json");
    await writeFile(file, JSON.stringify({ format: "densemble-content-backup/2", createdAt: 1, tables: {
      spaces: [{ id: "s-1", name: "YouTube", kind: "simple", final_review: true, created_at: 1 }, { id: "s-2", name: "Vernadsky", kind: "team", final_review: true, created_at: 1 }],
      members: [{ space_id: "s-2", email: "sasha@example.com", name: "Sasha", added_at: 1, removed_at: null }],
      ideas: [{ id: "i-1", space_id: "s-1", title: "A", author: "x", created_at: 1, updated_at: 1 }, { id: "i-2", space_id: "s-2", title: "B", author: "x", created_at: 1, updated_at: 1 }],
      posts: [{ id: "p-1", space_id: "s-1", idea_id: "i-1", col: "ready", created_at: 1, updated_at: 1 },
        { id: "p-2", space_id: "s-2", idea_id: "i-2", col: "final", created_at: 1, updated_at: 1 },
        { id: "p-3", space_id: "s-2", idea_id: "i-2", col: "ready", created_at: 1, updated_at: 1 }],
    } }));
    const fresh = await openEmbedded();
    await restore(fresh, join(h.dir, "restored"), file);
    const cols = await fresh.query<{ id: string; col: string }>("select id, col from posts order by id");
    expect(cols.map((row) => [row.id, row.col])).toEqual([["p-1", "work"], ["p-2", "approved"], ["p-3", "ready"]]);
    const [member] = await fresh.query("select approver from members");
    expect(member!.approver).toBe(true);
  });
});
