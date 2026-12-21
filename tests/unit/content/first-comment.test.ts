import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { invokeAbility } from "../../../src/modules/content/abilities.js";
import { Notices } from "../../../src/modules/content/core/notices.js";
import { openEmbedded } from "../../../src/modules/content/db/db.js";
import { migrate } from "../../../src/modules/content/db/schema.js";
import { ContentError } from "../../../src/modules/content/model/reasons.js";
import type { AbilityCall } from "../../../src/modules/core-api.js";
import { WebServer } from "../../../src/modules/content/web/server.js";
import { agent, answering, harness, OWNER, SASHA, twoSpaces, type Harness } from "./helpers.js";

const code = async (promise: Promise<unknown>): Promise<string> => {
  try { await promise; } catch (error) { if (error instanceof ContentError) return error.code; throw error; }
  return "OK";
};

const LINK = "Повний випуск тут: https://youtu.be/abc";

/** The YouTube space with Telegram (via social), Threads (via social) and LinkedIn (by hand); Mr. Beast is its agent. */
async function announcement(h: Harness, comments: Record<string, string> = { "li-main": LINK, "threads-main": LINK }) {
  const { youtube, vernadsky } = await twoSpaces(h);
  await h.board.setAccount(OWNER, youtube.id, "threads-main", { label: "Threads", network: "threads" });
  await h.board.setAccount(OWNER, youtube.id, "li-main", { label: "LinkedIn", network: "manual" });
  const idea = await h.board.addIdea(agent("beast"), { spaceId: youtube.id, title: "Episode 12" });
  const post = await h.board.createDraft(agent("beast"), { ideaId: idea.id, title: "Випуск 12",
    texts: { "tg-main": "Telegram, link inside: https://youtu.be/abc", "threads-main": "Threads text", "li-main": "LinkedIn text" },
    firstComments: comments });
  return { youtube, vernadsky, idea, post };
}

/** Queued and scheduled; social got its networks, LinkedIn is due by hand. */
async function outNow(h: Harness, comments?: Record<string, string>) {
  const made = await announcement(h, comments);
  await h.board.takeIntoWork(OWNER, made.post.id);
  await h.board.submit(OWNER, made.post.id, true);
  const at = h.clock.now + 3_600_000;
  await h.board.schedule(OWNER, made.post.id, at);
  const job = h.schedule.take(`post:${made.post.id}`);
  h.clock.now = job.dueAt;
  await h.publisher.due(job);
  await h.deliver();
  h.sent.length = 0;
  h.notices.length = 0;
  return made;
}

async function socialPublished(h: Harness) {
  for (const id of ["sp-1", "sp-2"]) h.social.outcomesById.set(id, { ...h.social.outcomesById.get(id)!, state: "published", url: `https://x/${id}` });
  await h.publisher.pollOutcomes();
  await h.deliver();
}

describe("first comment on the board (spec 014 US1, FR-001–FR-003)", () => {
  it("keeps a comment per network in the version; a blank one is none; a change is a version that clears approvals", async () => {
    const h = await harness();
    const { post } = await announcement(h, { "li-main": LINK, "threads-main": "   " });
    const first = await h.board.currentVersion(post);
    expect(first.firstComments).toEqual({ "li-main": LINK });
    await h.board.takeIntoWork(OWNER, post.id);
    await h.board.submit(OWNER, post.id, true);
    expect((await h.board.postById(post.id))!.column).toBe("approved");
    // An agent's change of a comment is a version like a text change: back to In work.
    const changed = await h.board.writeVersion(agent("beast"), post.id, { firstComments: { "threads-main": "Посилання: https://youtu.be/abc" } });
    expect(changed).toMatchObject({ column: "work", version: 2 });
    expect((await h.board.currentVersion(changed)).firstComments).toEqual({ "li-main": LINK, "threads-main": "Посилання: https://youtu.be/abc" });
    const cleared = await h.board.writeVersion(OWNER, post.id, { firstComments: { "li-main": "" }, expectedVersion: 2 });
    expect((await h.board.currentVersion(cleared)).firstComments).toEqual({ "threads-main": "Посилання: https://youtu.be/abc" });
    // The same comments again are no new version.
    expect((await h.board.writeVersion(OWNER, post.id, { firstComments: { "li-main": " " }, expectedVersion: 3 })).version).toBe(3);
  });

  it("refuses a comment over the network's limit or for a network the post does not have, never cutting it", async () => {
    const h = await harness();
    const { post } = await announcement(h);
    expect(await code(h.board.writeVersion(agent("beast"), post.id, { firstComments: { "threads-main": "x".repeat(501) } })))
      .toBe("CONTENT_COMMENT_TOO_LONG");
    expect(await code(h.board.writeVersion(agent("beast"), post.id, { firstComments: { "tg-main": "x".repeat(4_097) } })))
      .toBe("CONTENT_COMMENT_TOO_LONG");
    expect((await h.board.writeVersion(agent("beast"), post.id, { firstComments: { "threads-main": "x".repeat(500) } })).version).toBe(2);
    expect(await code(h.board.writeVersion(agent("beast"), post.id, { firstComments: { "fb-nbuv": "x" } }))).toBe("CONTENT_BAD_INPUT");
  });

  it("shows each network's comment, its limit and state in the post view", async () => {
    const h = await harness();
    const { post } = await announcement(h);
    const view = await h.views.post(post.id, OWNER);
    expect(view.nets.map((net) => [net.account, net.firstComment, net.commentLimit, net.comment])).toEqual([
      ["tg-main", "", 4_096, null], ["threads-main", LINK, 500, null], ["li-main", LINK, 4_096, null]]);
    expect(view.current.firstComments).toEqual({ "li-main": LINK, "threads-main": LINK });
  });
});

describe("the post is out: messages from the space's agent (spec 014 US2, FR-004)", () => {
  it("sends, per network with a comment, its link and then the comment alone; nothing for a network without one", async () => {
    const h = await harness();
    const { post } = await outNow(h);
    await socialPublished(h);
    expect(h.sent).toEqual([
      { agent: "beast", key: `comment:${post.id}:threads-main:head`,
        text: "«Випуск 12» вийшов у Threads: https://x/sp-2. Додайте перший коментар — він наступним повідомленням." },
      { agent: "beast", key: `comment:${post.id}:threads-main:text`, text: LINK },
    ]);
    // LinkedIn goes out by hand without a link.
    await h.board.markPublished(OWNER, post.id, "li-main");
    await h.deliver();
    expect(h.sent.slice(2).map((item) => item.text)).toEqual([
      "«Випуск 12» вийшов у LinkedIn: посилання невідоме. Додайте перший коментар — він наступним повідомленням.", LINK]);
    // Polling again sends nothing twice.
    await h.publisher.pollOutcomes();
    await h.deliver();
    expect(h.sent).toHaveLength(4);
  });

  it("keeps undelivered messages and delivers them once, in order, after a restart", async () => {
    const h = await harness();
    const { post } = await outNow(h);
    h.delivery.ok = false;
    await socialPublished(h);
    expect(h.sent).toEqual([]);
    h.delivery.ok = true;
    // A new delivery loop over the same database, as after a restart.
    const sent: string[] = [];
    await new Notices(h.board, (_agent, text, key) => { sent.push(key); return text !== ""; }).flush();
    expect(sent).toEqual([`comment:${post.id}:threads-main:head`, `comment:${post.id}:threads-main:text`]);
    await h.deliver();
    expect(h.sent).toEqual([]);
  });

  it("stops at a refused message, so the comment never arrives before its post", async () => {
    const h = await harness();
    await outNow(h);
    let refuseHead = true;
    const sent: string[] = [];
    const outbox = new Notices(h.board, (_agent, text, key) => {
      if (refuseHead && key.endsWith(":head")) return false;
      sent.push(text);
      return true;
    });
    h.delivery.ok = false;
    await socialPublished(h);
    await outbox.flush();
    expect(sent).toEqual([]);
    refuseHead = false;
    await outbox.flush();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(LINK);
  });
});

describe("«Потребують першого коментаря» (spec 014 US3, FR-005–FR-007)", () => {
  it("holds a published post until every comment is marked added, then publishes it; undo while there", async () => {
    const h = await harness();
    const { post, idea } = await outNow(h);
    await socialPublished(h);
    // LinkedIn is still due: Telegram messages went, the post waits in Scheduled.
    expect((await h.board.postById(post.id))!.column).toBe("scheduled");
    await h.board.markPublished(OWNER, post.id, "li-main", "https://linkedin.com/p/1");
    let current = (await h.board.postById(post.id))!;
    expect(current.column).toBe("comment");
    expect(current.publishedAt).not.toBeNull();
    expect(current.targets.map((target) => target.comment)).toEqual([null, "owed", "owed"]);
    const card = await h.views.card(current, (await h.board.space(current.spaceId)), OWNER, "owner");
    expect(card.commentsOwed).toBe(2);
    expect((await h.board.waiting(OWNER)).map((wait) => wait.reason)).toEqual(["first_comment"]);
    expect((await h.views.post(post.id, OWNER)).allowed.comment_added).toBe(true);

    current = await h.board.markComment(OWNER, post.id, "li-main");
    expect(current.column).toBe("comment");
    current = await h.board.markComment(OWNER, post.id, "li-main", false);
    expect(current.targets.find((target) => target.account === "li-main")?.comment).toBe("owed");
    expect(await code(h.board.markComment(OWNER, post.id, "tg-main"))).toBe("CONTENT_COMMENT_NOT_OWED");
    await h.board.markComment(OWNER, post.id, "li-main");
    expect((await h.board.idea(OWNER, idea.id)).idea.state).toBe("open");
    current = await h.board.markComment(OWNER, post.id, "threads-main");
    expect(current.column).toBe("published");
    expect((await h.board.idea(OWNER, idea.id)).idea.state).toBe("done");
    expect(await code(h.board.markComment(OWNER, post.id, "threads-main", false))).toBe("CONTENT_WRONG_COLUMN");
    // The post is out: no new versions.
    expect(await code(h.board.writeVersion(agent("beast"), post.id, { firstComments: { "li-main": "x" } }))).toBe("CONTENT_WRONG_COLUMN");
  });

  it("refuses a new version while the post waits for comments", async () => {
    const h = await harness();
    const { post } = await outNow(h);
    await socialPublished(h);
    await h.board.markPublished(OWNER, post.id, "li-main");
    expect(await code(h.board.writeVersion(agent("beast"), post.id, { texts: { "tg-main": "x" } }))).toBe("CONTENT_WRONG_COLUMN");
    expect(await code(h.board.setMemes(agent("beast"), post.id, []))).toBe("CONTENT_WRONG_COLUMN");
  });

  it("an agent marks a comment added only on the word of the owner or a member", async () => {
    const h = await harness();
    const { post } = await outNow(h);
    await socialPublished(h);
    await h.board.markPublished(OWNER, post.id, "li-main");
    expect(await code(h.board.markComment(agent("beast"), post.id, "li-main"))).toBe("CONTENT_OWNER_WORD_REQUIRED");
    expect(await code(h.board.markComment(answering("beast", SASHA), post.id, "li-main"))).toBe("CONTENT_DENIED");
    expect(await code(h.board.markComment(SASHA, post.id, "li-main"))).toBe("CONTENT_DENIED");
    expect((await h.board.markComment(agent("beast", true), post.id, "li-main")).targets.find((t) => t.account === "li-main")?.comment).toBe("added");
    expect((await h.board.markComment(answering("beast", OWNER), post.id, "threads-main")).column).toBe("published");
  });

  it("a post without first comments goes straight to Published and sends nothing", async () => {
    const h = await harness();
    const { post } = await outNow(h, {});
    await socialPublished(h);
    await h.board.markPublished(OWNER, post.id, "li-main");
    expect((await h.board.postById(post.id))!.column).toBe("published");
    await h.deliver();
    expect(h.sent).toEqual([]);
  });

  it("a network switched off owes nothing", async () => {
    const h = await harness();
    const { post } = await announcement(h);
    await h.board.takeIntoWork(OWNER, post.id);
    await h.board.writeVersion(OWNER, post.id, { on: { "threads-main": false }, expectedVersion: 1 });
    await h.board.submit(OWNER, post.id, true);
    await h.board.schedule(OWNER, post.id, h.clock.now + 3_600_000);
    const done = await h.board.markPublished(OWNER, post.id);
    expect(done.column).toBe("comment");
    expect(done.targets.map((target) => [target.account, target.comment])).toEqual([["tg-main", null], ["threads-main", null], ["li-main", "owed"]]);
  });
});

describe("failures come from the space's agent (spec 014 US4, FR-009, FR-010)", () => {
  it("reports a post social could not publish, once, with the reason and the fix", async () => {
    const h = await harness();
    const { post } = await outNow(h);
    h.social.outcomesById.set("sp-1", { ...h.social.outcomesById.get("sp-1")!, state: "failed", code: "SOCIAL_PUBLISH_REJECTED" });
    h.social.outcomesById.set("sp-2", { ...h.social.outcomesById.get("sp-2")!, state: "outcome_unknown", code: "SOCIAL_OUTCOME_UNKNOWN" });
    await h.publisher.pollOutcomes();
    await h.publisher.pollOutcomes();
    await h.deliver();
    expect(h.sent.map((item) => [item.agent, item.key])).toEqual([
      ["beast", `content:outcome:${post.id}:tg-main:sp-1`], ["beast", `content:outcome:${post.id}:threads-main:sp-2`]]);
    expect(h.sent[0]!.text).toContain("«Випуск 12» не вийшов у Telegram. SOCIAL_PUBLISH_REJECTED.");
    expect(h.sent[0]!.text).toContain("Опублікуйте вручну");
    expect(h.sent[1]!.text).toContain("невідомо, чи вийшов «Випуск 12» у Threads");
  });

  it("reports a post missed while Densemble was off", async () => {
    const h = await harness();
    const { post } = await announcement(h);
    await h.board.takeIntoWork(OWNER, post.id);
    await h.board.submit(OWNER, post.id, true);
    await h.board.schedule(OWNER, post.id, h.clock.now + 3_600_000);
    await h.publisher.missed(h.schedule.take(`post:${post.id}`));
    await h.deliver();
    expect(h.sent).toEqual([expect.objectContaining({ agent: "beast", text: expect.stringContaining("не вийшов у Telegram, Threads, LinkedIn") })]);
  });

  it("a space without an agent leaves the notice to the coordinator", async () => {
    const h = await harness();
    const { vernadsky } = await twoSpaces(h);
    await h.board.setAgent(OWNER, vernadsky.id, "smm", false);
    await h.board.notice(vernadsky.id, "k-1", "Щось сталося.");
    await h.deliver();
    expect(h.sent).toEqual([{ agent: null, key: "k-1", text: "Щось сталося." }]);
  });
});

describe("HTTP and abilities (spec 014 FR-002, FR-006, FR-007)", () => {
  let server: WebServer | undefined;
  afterEach(async () => { await server?.stop(); server = undefined; });

  it("saves comments with the version and marks them added over HTTP", async () => {
    const h = await harness();
    const { post } = await announcement(h);
    const uiPath = join(h.dir, "ui.html");
    await writeFile(uiPath, "<!doctype html><title>Board</title>");
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    const key = "k".repeat(43);
    server = new WebServer({ host: "127.0.0.1", port, owner: OWNER, key, db: h.db, board: h.board, views: h.views, files: h.files,
      publisher: h.publisher, uiPath, record: () => undefined,
      postModel: (space, p) => h.chat.model(space, p), setPostModel: (space, p, model) => h.chat.setModel(space, p, model),
      stopPost: (postId) => h.chat.stop(postId) });
    await server.start();
    const origin = `http://127.0.0.1:${port}`;
    const cookie = ((await fetch(`${origin}/?key=${key}`, { redirect: "manual" })).headers.get("set-cookie") ?? "").split(";")[0] as string;
    const json = (path: string, body: unknown) => fetch(`${origin}${path}`, { method: "POST",
      headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json() as Promise<any>);
    await h.board.takeIntoWork(OWNER, post.id);
    let view = await json(`/api/posts/${post.id}/version`, { firstComments: { "tg-main": "Коментар у Telegram" }, expectedVersion: 1 });
    expect(view.post.version).toBe(2);
    expect(view.nets.find((net: any) => net.account === "tg-main").firstComment).toBe("Коментар у Telegram");
    await h.board.submit(OWNER, post.id, true);
    await h.board.schedule(OWNER, post.id, h.clock.now + 3_600_000);
    await h.board.markPublished(OWNER, post.id);
    view = await json(`/api/posts/${post.id}/comment-added`, { account: "tg-main" });
    expect(view.post).toMatchObject({ column: "comment", commentsOwed: 2 });
    view = await json(`/api/posts/${post.id}/comment-added`, { account: "tg-main", added: false });
    expect(view.post.commentsOwed).toBe(3);
  });

  it("lets an agent write comments, read them, list the column and mark them added", async () => {
    const h = await harness();
    const { youtube, post } = await announcement(h, {});
    const deps = { db: h.db, board: h.board, views: h.views, files: h.files, link: () => "http://127.0.0.1/?key=x" };
    const call = (owner: boolean): AbilityCall => ({ scope: { ownerId: 1, botId: "b", chatId: 1, topicId: null }, agentId: "beast", userId: 1,
      owner, workspace: h.dir, signal: new AbortController().signal });
    expect(await invokeAbility(deps, "content_post_write", { post: post.id, firstComments: { "li-main": LINK } }, call(false)))
      .toMatchObject({ ok: true, version: 2 });
    const read = await invokeAbility(deps, "content_get", { id: post.id }, call(false)) as any;
    expect(read.post.nets.find((net: any) => net.account === "li-main").firstComment).toBe(LINK);
    await h.board.takeIntoWork(OWNER, post.id);
    await h.board.submit(OWNER, post.id, true);
    await h.board.schedule(OWNER, post.id, h.clock.now + 3_600_000);
    await h.board.markPublished(OWNER, post.id);
    const listed = await invokeAbility(deps, "content_list", { space: youtube.id, column: "comment" }, call(false)) as any;
    expect(listed.posts.map((item: any) => [item.id, item.commentsOwed])).toEqual([[post.id, 1]]);
    expect(await invokeAbility(deps, "content_comment_added", { id: post.id, account: "li-main" }, call(false)))
      .toMatchObject({ ok: false, code: "CONTENT_OWNER_WORD_REQUIRED" });
    expect(await invokeAbility(deps, "content_comment_added", { id: post.id, account: "li-main" }, call(true)))
      .toMatchObject({ ok: true, column: "published" });
  });
});

describe("upgrade (spec 014 migration 6)", () => {
  it("keeps old versions and posts, adds the column and an empty outbox", async () => {
    const db = await openEmbedded();
    await migrate(db, 5);
    await db.query("insert into spaces (id, name, kind, final_review, created_at) values ('s-1', 'YouTube', 'simple', true, 1)");
    await db.query("insert into ideas (id, space_id, title, author, created_at, updated_at) values ('i-1', 's-1', 'Idea', 'x', 1, 1)");
    await db.query("insert into posts (id, space_id, idea_id, col, created_at, updated_at) values ('p-1', 's-1', 'i-1', 'published', 1, 1)");
    await db.query("insert into post_versions (post_id, n, texts, author, created_at) values ('p-1', 1, '{\"tg\":\"t\"}', 'x', 1)");
    await migrate(db);
    const [version] = await db.query("select first_comments from post_versions");
    expect(version!.first_comments).toEqual({});
    await db.query("update posts set col = 'comment' where id = 'p-1'");
    expect(await db.query("select * from notices")).toEqual([]);
    await expect(db.query("update posts set col = 'nowhere' where id = 'p-1'")).rejects.toThrow();
  });
});
