import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { invokeAbility } from "../../../src/modules/content/abilities.js";
import { Editor } from "../../../src/modules/content/core/editor.js";
import { openEmbedded } from "../../../src/modules/content/db/db.js";
import { migrate } from "../../../src/modules/content/db/schema.js";
import { ContentError } from "../../../src/modules/content/model/reasons.js";
import type { Actor } from "../../../src/modules/content/model/types.js";
import { textProblem, videoWarnings } from "../../../src/modules/content/model/video.js";
import type { ComposeRequest, ReelsApi } from "../../../src/modules/content/reels.js";
import type { ComposeHooks } from "../../../src/modules/reels/api.js";
import type { AbilityCall } from "../../../src/modules/core-api.js";
import { WebServer } from "../../../src/modules/content/web/server.js";
import { agent, answering, harness, OWNER, SASHA, type Harness } from "./helpers.js";

const code = async (promise: Promise<unknown>): Promise<string> => {
  try { await promise; } catch (error) { if (error instanceof ContentError) return error.code; throw error; }
  return "OK";
};

/** The owner's simple space with YouTube, Instagram, TikTok and Telegram accounts; `beast` is its agent. */
async function videoSpace(h: Harness, kind: "simple" | "team" = "simple") {
  const space = await h.board.createSpace(OWNER, { name: "Shorts", kind });
  await h.board.setAgent(OWNER, space.id, "beast", true);
  if (kind === "team") await h.board.setMember(OWNER, space.id, SASHA.kind === "person" ? SASHA.email : "", "Sasha", true);
  await h.board.setAccount(OWNER, space.id, "yt", { label: "@oleh", network: "youtube" });
  await h.board.setAccount(OWNER, space.id, "ig", { label: "oleh.ig", network: "instagram" });
  await h.board.setAccount(OWNER, space.id, "tt", { label: "@oleh.tt", network: "tiktok" });
  await h.board.setAccount(OWNER, space.id, "tg-main", { label: "Telegram", network: "telegram" });
  return h.board.space(space.id);
}

async function verticalDraft(h: Harness, spaceId: string) {
  const idea = await h.board.addIdea(agent("beast"), { spaceId, title: "How my agent writes scripts",
    checklist: [{ description: "face to camera hook" }, { description: "screen recording of the board" }] });
  const post = await h.board.createDraft(agent("beast"), { ideaId: idea.id, format: "vertical", script: "Hook: …\nShots: …",
    texts: { yt: "Description", ig: "Caption IG", tt: "Caption TT" }, titles: { yt: "My agent writes my scripts" } });
  return { idea, post };
}

async function upload(h: Harness, actor: Actor, ideaId: string, name = "final.mp4", shape?: { width: number; height: number; duration: number }) {
  const found = await h.board.idea(actor, ideaId);
  const stored = await h.files.write(found.idea.spaceId, name, Readable.from([Buffer.from("video bytes")]));
  return h.board.addMaterial(actor, { ideaId, ...stored, ...(shape === undefined ? {} : { shape }) });
}

/** `reels` as `content` sees it: records requests and lets the test finish them. */
class FakeReels implements ReelsApi {
  jobs: { id: string; request: ComposeRequest; hooks: ComposeHooks; cancelled: boolean }[] = [];
  refuse: string | undefined;
  async probe() { return { width: 1080, height: 1920, durationSeconds: 44, audio: true }; }
  async compose(request: ComposeRequest, hooks: ComposeHooks): Promise<string> {
    if (this.refuse !== undefined) throw Object.assign(new Error(this.refuse), { code: this.refuse });
    const id = `j${this.jobs.length + 1}`;
    this.jobs.push({ id, request, hooks, cancelled: false });
    return id;
  }
  cancel(jobId: string): boolean {
    const job = this.jobs.find((item) => item.id === jobId);
    if (job === undefined || job.cancelled) return false;
    job.cancelled = true;
    job.hooks.onFailed?.("REELS_CANCELLED");
    return true;
  }
  async download(): Promise<string> { throw Object.assign(new Error("REELS_FETCH_FAILED"), { code: "REELS_FETCH_FAILED" }); }
  /** Writes the rendered file and reports it done. */
  async finish(index: number): Promise<void> {
    const job = this.jobs[index]!;
    await writeFile(job.request.target, "rendered");
    job.hooks.onDone?.({ bytes: 8, durationSeconds: 44 });
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe("vertical video rules (spec 018)", () => {
  it("goes only to the space's video networks, with one video and titles for YouTube", async () => {
    const h = await harness();
    const space = await videoSpace(h);
    const idea = await h.board.addIdea(agent("beast"), { spaceId: space.id, title: "Short" });
    const draft = (input: object) => h.board.createDraft(agent("beast"), { ideaId: idea.id, format: "vertical", texts: { yt: "d" }, ...input });
    expect(await code(draft({ texts: { yt: "d", "tg-main": "x" } }))).toBe("CONTENT_NETWORK_NOT_VIDEO");
    expect(await code(draft({ textOnly: { yt: true } }))).toBe("CONTENT_BAD_INPUT");
    expect(await code(draft({ texts: { ig: "c" }, titles: { ig: "no titles on Instagram" } }))).toBe("CONTENT_BAD_INPUT");
    expect(await code(draft({ titles: { yt: "x".repeat(101) } }))).toBe("CONTENT_TEXT_TOO_LONG");
    const photo = await upload(h, agent("beast"), idea.id, "cover.jpg");
    expect(await code(draft({ media: [{ materialId: photo.id }] }))).toBe("CONTENT_MEDIA_INVALID");
    expect(await code(h.board.createDraft(agent("beast"), { ideaId: idea.id, texts: { yt: "d" }, titles: { yt: "t" } }))).toBe("CONTENT_BAD_INPUT");
    expect(await code(h.board.startPost(OWNER, { spaceId: space.id, accounts: ["tg-main"], column: "work", format: "vertical" })))
      .toBe("CONTENT_NETWORK_NOT_VIDEO");
    const telegramOnly = await h.board.createSpace(OWNER, { name: "Text", kind: "simple" });
    await h.board.setAccount(OWNER, telegramOnly.id, "tg", { label: "Telegram", network: "telegram" });
    expect(await code(h.board.startPost(OWNER, { spaceId: telegramOnly.id, accounts: ["tg"], column: "drafts", format: "vertical" })))
      .toBe("CONTENT_NETWORK_NOT_VIDEO");
    const post = await draft({ titles: { yt: "Title" } });
    expect(post).toMatchObject({ format: "vertical", column: "drafts" });
    expect((await h.board.currentVersion(post)).titles).toEqual({ yt: "Title" });
    expect(await code(h.board.writeVersion(agent("beast"), post.id, { texts: { "tg-main": "x" } }))).toBe("CONTENT_NETWORK_NOT_VIDEO");
    expect((await h.board.post(OWNER, post.id)).post.targets.map((target) => target.account)).toEqual(["yt"]);
  });

  it("never leaves In work without the video, a title and texts within limits, even with force", async () => {
    const h = await harness();
    const space = await videoSpace(h);
    const { idea, post } = await verticalDraft(h, space.id);
    await h.board.takeIntoWork(OWNER, post.id);
    expect(await code(h.board.submit(OWNER, post.id, true))).toBe("CONTENT_VIDEO_MISSING");
    expect((await h.board.waiting(OWNER)).find((item) => item.post.id === post.id)).toMatchObject({ reason: "material", detail: "немає відео" });
    const video = await upload(h, OWNER, idea.id, "final.mp4", { width: 1080, height: 1920, duration: 44 });
    let current = await h.board.writeVersion(OWNER, post.id, { media: [{ materialId: video.id }], titles: { yt: "" }, expectedVersion: 1 });
    expect(await code(h.board.submit(OWNER, post.id, true))).toBe("CONTENT_TITLE_MISSING");
    current = await h.board.writeVersion(OWNER, post.id, { titles: { yt: "Title" }, texts: { ig: "x".repeat(2_201) }, expectedVersion: current.version });
    expect(await code(h.board.submit(OWNER, post.id, true))).toBe("CONTENT_TEXT_TOO_LONG");
    current = await h.board.writeVersion(OWNER, post.id, { on: { ig: false }, expectedVersion: current.version });
    const queued = await h.board.submit(OWNER, post.id, true);
    expect(queued.column).toBe("approved");
    expect(await code(h.board.writeVersion(OWNER, post.id, { on: { yt: false, tt: false }, expectedVersion: queued.version }))).toBe("CONTENT_WRONG_COLUMN");
  });

  it("keeps approvals, the version and the column when the script changes", async () => {
    const h = await harness();
    const space = await videoSpace(h, "team");
    const { idea, post } = await verticalDraft(h, space.id);
    expect(await code(h.board.setScript(SASHA, post.id, "people wait for work"))).toBe("CONTENT_WRONG_COLUMN");
    await h.board.setScript(agent("beast"), post.id, "agent revises the draft");
    await h.board.takeIntoWork(SASHA, post.id);
    await h.board.setScript(SASHA, post.id, "Sasha's script");
    const video = await upload(h, SASHA, idea.id);
    await h.board.writeVersion(SASHA, post.id, { media: [{ materialId: video.id }], expectedVersion: 1 });
    await h.board.submit(SASHA, post.id, true);
    const approved = await h.board.approve(SASHA, post.id, 2);
    await h.board.setScript(agent("beast"), post.id, "after approval");
    const after = (await h.board.post(OWNER, post.id));
    expect(after.post).toMatchObject({ column: "approved", version: approved.version, script: "after approval" });
    expect(after.approvals.filter((item) => item.clearedAt === null)).toHaveLength(1);
    await h.board.schedule(SASHA, post.id, h.clock.now + 3_600_000);
    expect(await code(h.board.setScript(agent("beast"), post.id, "too late"))).toBe("CONTENT_WRONG_COLUMN");
  });

  it("lets people edit the checklist and materials only once a vertical video is In work", async () => {
    const h = await harness();
    const space = await videoSpace(h, "team");
    const { idea, post } = await verticalDraft(h, space.id);
    const [first, second] = (await h.board.idea(OWNER, idea.id)).checklist;
    expect(await code(h.board.updateChecklistItem(SASHA, first!.id, { done: true }))).toBe("CONTENT_WRONG_COLUMN");
    expect(await code(h.board.addChecklistItem(SASHA, idea.id, { description: "extra" }))).toBe("CONTENT_WRONG_COLUMN");
    expect(await code(upload(h, SASHA, idea.id))).toBe("CONTENT_WRONG_COLUMN");
    await h.board.updateChecklistItem(agent("beast"), first!.id, { description: "hook, face to camera, 3 s" });
    await h.board.takeIntoWork(SASHA, post.id);
    await h.board.updateChecklistItem(SASHA, first!.id, { done: true });
    await h.board.updateChecklistItem(SASHA, second!.id, { remove: true });
    await h.board.addChecklistItem(SASHA, idea.id, { description: "b-roll of books", postId: post.id });
    expect(await code(h.board.updateChecklistItem(SASHA, first!.id, { description: " " }))).toBe("CONTENT_BAD_INPUT");
    const items = (await h.board.post(SASHA, post.id)).checklist;
    expect(items.map((item) => [item.description, item.done])).toEqual([["hook, face to camera, 3 s", true], ["b-roll of books", false]]);
    expect((await h.board.post(SASHA, post.id)).post.version).toBe(1); // FR-025: no version
    const clip = await upload(h, SASHA, idea.id, "clip.mov");
    const final = await upload(h, SASHA, idea.id, "final.mp4");
    await h.board.writeVersion(SASHA, post.id, { media: [{ materialId: final.id }], expectedVersion: 1 });
    await h.board.writeVersion(SASHA, post.id, { media: [], expectedVersion: 2 });
    expect(await code(h.board.removeMaterial(SASHA, final.id))).toBe("CONTENT_MATERIAL_IN_USE"); // in version 2
    await h.board.removeMaterial(SASHA, clip.id);
    expect((await h.board.post(SASHA, post.id)).materials.map((material) => material.name)).toEqual(["final.mp4"]);
  });

  it("goes through social on the networks social has, and by hand on the others", async () => {
    const h = await harness();
    const space = await videoSpace(h);
    const account = (id: string, network: string) => ({ id, network, displayName: id, permittedAgents: [], firstComment: false });
    // `ig` in social is another network: the names alone do not connect them.
    h.social.accountList = [account("yt", "youtube"), account("tt", "tiktok"), account("ig", "telegram")];
    const { idea, post } = await verticalDraft(h, space.id);
    await h.board.takeIntoWork(OWNER, post.id);
    const video = await upload(h, OWNER, idea.id, "final.mp4", { width: 1080, height: 1920, duration: 44 });
    await h.board.writeVersion(OWNER, post.id, { media: [{ materialId: video.id }], expectedVersion: 1 });
    await h.board.submit(OWNER, post.id, true);
    await h.board.schedule(OWNER, post.id, h.clock.now + 3_600_000);
    expect(h.social.checked.map((item) => [item.account, item.post.title, item.post.text, item.post.media[0]?.durationSeconds])).toEqual([
      ["yt", "My agent writes my scripts", "Description", 44], ["tt", undefined, "Caption TT", 44]]);
    const job = h.schedule.take(`post:${post.id}`);
    h.clock.now = job.dueAt;
    await h.publisher.due(job);
    const states = async () => (await h.board.post(OWNER, post.id)).post.targets.map((target) => [target.account, target.state, target.code]);
    expect(await states()).toEqual([["yt", "handed", null], ["ig", "due", null], ["tt", "handed", null]]);
    await h.deliver();
    h.sent.length = 0;
    // TikTok holds the draft: a person finishes in the app, and the board says so once.
    h.social.outcomesById.set("sp-1", { ...h.social.outcomesById.get("sp-1")!, state: "published", url: "https://youtu.be/x" });
    h.social.outcomesById.set("sp-2", { ...h.social.outcomesById.get("sp-2")!, state: "handed_over", code: "SOCIAL_TIKTOK_IN_INBOX" });
    await h.publisher.pollOutcomes();
    await h.publisher.pollOutcomes();
    await h.deliver();
    expect(await states()).toEqual([["yt", "published", null], ["ig", "due", null], ["tt", "due", "CONTENT_HANDED_OVER"]]);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.text).toMatch(/застосунку мережі/);
    await h.board.markPublished(OWNER, post.id, "tt");
    expect((await h.board.markPublished(OWNER, post.id, "ig")).column).toBe("published");
  });

  it("hands nothing to social without its accounts: every network of a vertical video is published by hand", async () => {
    const h = await harness();
    const space = await videoSpace(h);
    const { idea, post } = await verticalDraft(h, space.id);
    await h.board.takeIntoWork(OWNER, post.id);
    const video = await upload(h, OWNER, idea.id);
    await h.board.writeVersion(OWNER, post.id, { media: [{ materialId: video.id }], on: { tt: false }, expectedVersion: 1 });
    await h.board.submit(OWNER, post.id, true);
    await h.board.schedule(OWNER, post.id, h.clock.now + 3_600_000);
    h.clock.now += 3_600_000;
    await h.publisher.due(h.schedule.take(`post:${post.id}`));
    expect(h.social.scheduled).toEqual([]);
    expect(h.social.checked).toEqual([]);
    let current = (await h.board.post(OWNER, post.id)).post;
    expect(current.targets.map((target) => [target.account, target.state])).toEqual([["yt", "due"], ["ig", "due"], ["tt", null]]);
    await h.board.markPublished(OWNER, post.id, "yt", "https://youtube.com/shorts/x");
    current = (await h.board.post(OWNER, post.id)).post;
    expect(current.column).toBe("scheduled");
    current = await h.board.markPublished(OWNER, post.id, "ig");
    expect(current.column).toBe("published");
  });

  it("checks texts and videos against each network", () => {
    expect(textProblem("youtube", "", "d")).toMatchObject({ code: "CONTENT_TITLE_MISSING" });
    expect(textProblem("tiktok", "", "x".repeat(2_200))).toBeNull();
    expect(videoWarnings({ width: 1920, height: 1080, duration: 300 }, ["youtube", "tiktok"])).toHaveLength(2);
    expect(videoWarnings({ width: null, height: null, duration: null }, ["youtube"])).toEqual([]);
  });

  it("upgrades a board from migration 9 without touching posts", async () => {
    const db = await openEmbedded();
    await migrate(db, 9);
    await db.query("insert into spaces (id, name, kind, created_at) values ('s-1', 'S', 'simple', 1)");
    await db.query("insert into ideas (id, space_id, title, author, created_at, updated_at) values ('i-1', 's-1', 'I', 'x', 1, 1)");
    await db.query("insert into posts (id, space_id, idea_id, col, created_at, updated_at) values ('p-1', 's-1', 'i-1', 'work', 1, 1)");
    await db.query("insert into post_versions (post_id, n, author, created_at) values ('p-1', 1, 'x', 1)");
    await migrate(db);
    const [post] = await db.query("select format, script from posts where id = 'p-1'");
    expect(post).toEqual({ format: "post", script: "" });
    expect(await db.query("select titles from post_versions")).toEqual([{ titles: {} }]);
    expect(await db.query("select count(*)::int as n from variants")).toEqual([{ n: 0 }]);
  });
});

describe("variants (spec 018 FR-026–FR-031)", () => {
  async function inWork(h: Harness, kind: "simple" | "team" = "simple") {
    const space = await videoSpace(h, kind);
    const { idea, post } = await verticalDraft(h, space.id);
    await h.board.takeIntoWork(OWNER, post.id);
    const clip = await upload(h, OWNER, idea.id, "face.mov", { width: 1080, height: 1920, duration: 30 });
    const reels = new FakeReels();
    const notes: string[] = [];
    const editor = new Editor(h.board, h.files, () => reels, h.dir, (record) => notes.push(record));
    return { space, idea, post, clip, reels, editor };
  }

  it("renders a variant in the background, stores it and lets a person choose it", async () => {
    const h = await harness();
    const { idea, post, clip, reels, editor } = await inWork(h);
    const beast = answering("beast", OWNER);
    const variant = await editor.edit(beast, post.id, { segments: [{ material: clip.id, from: 0, to: 4.5, text: "Hook" }, { material: clip.id, from: 10, to: 20 }] });
    expect(variant).toMatchObject({ n: 1, state: "rendering" });
    expect(reels.jobs[0]!.request).toMatchObject({ root: h.dir, segments: [{ from: 0, to: 4.5, text: "Hook" }, { from: 10, to: 20 }] });
    expect(reels.jobs[0]!.request.target.startsWith(h.files.root)).toBe(true);
    reels.jobs[0]!.hooks.onProgress?.(40);
    expect(editor.percent(variant.id)).toBe(40);
    expect((await h.views.post(post.id, OWNER)).variants).toMatchObject([{ n: 1, state: "rendering" }]);
    await reels.finish(0);
    await settle();
    const ready = await h.board.variant(variant.id);
    expect(ready).toMatchObject({ state: "ready" });
    const material = (await h.board.idea(OWNER, idea.id)).materials.find((item) => item.id === ready.materialId);
    expect(material).toMatchObject({ kind: "video", width: 1080, height: 1920, duration: 44, addedBy: "agent:beast" });
    const second = await editor.edit(beast, post.id, { segments: [{ material: clip.id, from: 1, to: 9 }] });
    expect(second.n).toBe(2);
    let view = await h.views.post(post.id, OWNER);
    expect(view.materials?.map((item) => item.name)).toEqual(["face.mov"]); // variants show in the chat, not among materials
    const chosen = await h.board.chooseVariant(OWNER, post.id, variant.id);
    expect(chosen.version).toBe(2);
    view = await h.views.post(post.id, OWNER);
    expect(view.video).toMatchObject({ id: ready.materialId, warnings: [] });
    expect(view.variants).toMatchObject([{ n: 1, chosen: true }, { n: 2, state: "rendering", chosen: false }]);
    expect(view.current).toMatchObject({ author: "person:owner@example.com", note: "variant 1" });
    expect(await code(h.board.chooseVariant(OWNER, post.id, second.id))).toBe("CONTENT_WRONG_COLUMN"); // not ready
    expect(await code(h.board.removeMaterial(OWNER, ready.materialId!))).toBe("CONTENT_MATERIAL_IN_USE");
  });

  it("reports failures, cancels on /stop and delete, and refuses what it cannot edit", async () => {
    const h = await harness();
    const { idea, post, clip, reels, editor } = await inWork(h);
    const beast = answering("beast", OWNER);
    const failing = await editor.edit(beast, post.id, { segments: [{ material: clip.id, from: 0, to: 5 }] });
    reels.jobs[0]!.hooks.onFailed?.("REELS_DISK_FULL");
    await settle();
    expect(await h.board.variant(failing.id)).toMatchObject({ state: "failed", code: "REELS_DISK_FULL" });
    expect((await h.board.post(OWNER, post.id)).comments.at(-1)?.text).toContain("Варіант 1 не змонтувався");
    const running = await editor.edit(beast, post.id, { segments: [{ material: clip.id, from: 0, to: 5 }] });
    expect(editor.cancelPost(post.id)).toBe(1);
    await settle();
    expect(await h.board.variant(running.id)).toMatchObject({ state: "failed", code: "REELS_CANCELLED" });
    const photo = await upload(h, OWNER, idea.id, "still.jpg");
    expect(await code(editor.edit(beast, post.id, { segments: [{ material: photo.id, from: 0, to: 5 }] }))).toBe("CONTENT_MEDIA_INVALID");
    expect(await code(editor.edit(beast, post.id, { segments: [{ material: clip.id, from: 5, to: 5 }] }))).toBe("CONTENT_BAD_INPUT");
    reels.refuse = "REELS_COMPOSE_INVALID";
    expect(await code(editor.edit(beast, post.id, { segments: [{ material: clip.id, from: 0, to: 500 }] }))).toBe("CONTENT_MEDIA_INVALID");
    expect((await h.board.variantsOf(post.id)).map((item) => item.n)).toEqual([1, 2]); // a refused request leaves no variant
    const without = new Editor(h.board, h.files, () => undefined, h.dir, () => undefined);
    expect(await code(without.edit(beast, post.id, { segments: [{ material: clip.id, from: 0, to: 5 }] }))).toBe("CONTENT_REELS_UNAVAILABLE");
    expect(await without.probe(clip.file)).toBeUndefined();
    await h.board.backToDrafts(OWNER, post.id);
    expect(await code(editor.edit(beast, post.id, { segments: [{ material: clip.id, from: 0, to: 5 }] }))).toBe("CONTENT_WRONG_COLUMN");
  });

  it("deletes an idea with a rendered variant and records a choice on the owner's own word under him", async () => {
    const h = await harness();
    const { idea, post, clip, reels, editor } = await inWork(h);
    const variant = await editor.edit(answering("beast", OWNER), post.id, { segments: [{ material: clip.id, from: 0, to: 5 }] });
    await reels.finish(0);
    await settle();
    await h.board.chooseVariant(agent("beast", true), post.id, variant.id);
    expect((await h.board.post(OWNER, post.id)).current.author).toBe("person:owner@example.com");
    expect((await h.board.deleteIdea(OWNER, idea.id)).length).toBeGreaterThan(1);
    expect(await code(h.board.post(OWNER, post.id))).toBe("CONTENT_NOT_FOUND");
  });

  it("fails variants cut off by a restart", async () => {
    const h = await harness();
    const { post, clip, editor } = await inWork(h);
    const variant = await editor.edit(answering("beast", OWNER), post.id, { segments: [{ material: clip.id, from: 0, to: 5 }] });
    expect(await h.board.interruptVariants()).toHaveLength(1);
    expect(await h.board.variant(variant.id)).toMatchObject({ state: "failed", code: "CONTENT_EDIT_INTERRUPTED" });
  });

  it("lets an agent choose only on a person's word, returning a queued post to In work", async () => {
    const h = await harness();
    const { post, clip, reels, editor } = await inWork(h, "team");
    const variant = await editor.edit(answering("beast", SASHA), post.id, { segments: [{ material: clip.id, from: 0, to: 5 }] });
    await reels.finish(0);
    await settle();
    expect(await code(h.board.chooseVariant(agent("beast"), post.id, variant.id))).toBe("CONTENT_PERSON_WORD_REQUIRED");
    await h.board.chooseVariant(answering("beast", SASHA), post.id, variant.id);
    await h.board.submit(SASHA, post.id, true);
    const approved = await h.board.approve(SASHA, post.id, 2);
    expect(approved.column).toBe("approved");
    const again = await editor.edit(answering("beast", SASHA), post.id, { segments: [{ material: clip.id, from: 0, to: 5 }] }).catch((error) => error);
    expect(again).toBeInstanceOf(ContentError); // editing is only In work
    await h.board.returnToWork(SASHA, post.id);
    const other = await editor.edit(answering("beast", SASHA), post.id, { segments: [{ material: clip.id, from: 2, to: 8 }] });
    await reels.finish(1);
    await settle();
    await h.board.submit(SASHA, post.id, true);
    await h.board.approve(SASHA, post.id, 2);
    const back = await h.board.chooseVariant(answering("beast", SASHA), post.id, other.id);
    expect(back).toMatchObject({ column: "work", version: 3 });
    const detail = await h.board.post(OWNER, post.id);
    expect(detail.current.author).toBe("person:sasha@example.com");
    expect(detail.approvals.filter((item) => item.clearedAt === null)).toEqual([]);
  });
});

describe("vertical video for agents, the chat and HTTP (spec 018)", () => {
  let server: WebServer | undefined;
  afterEach(async () => { await server?.stop(); server = undefined; });
  const call = (): AbilityCall => ({ scope: { ownerId: 1, botId: "b", chatId: 1, topicId: null }, agentId: "beast", userId: 1,
    owner: true, workspace: "/tmp", signal: new AbortController().signal });

  it("writes a script and texts, edits the checklist, edits and chooses a variant", async () => {
    const h = await harness();
    const space = await videoSpace(h);
    const reels = new FakeReels();
    const editor = new Editor(h.board, h.files, () => reels, h.dir, () => undefined);
    const deps = { db: h.db, board: h.board, views: h.views, files: h.files, link: () => "x", editor, speakerOf: () => OWNER };
    const idea = await h.board.addIdea(agent("beast"), { spaceId: space.id, title: "Short" });
    const run = (name: string, args: object) => invokeAbility(deps, name, args, { ...call(), conversation: "post:x" }) as Promise<any>;
    const draft = await run("content_post_write", { idea: idea.id, format: "vertical", script: "Hook", texts: { yt: "Desc", tt: "Cap" },
      titles: { yt: "Title" } });
    expect(draft).toMatchObject({ ok: true, column: "drafts", version: 1 });
    expect(await run("content_post_write", { post: draft.id, script: "Better hook" })).toMatchObject({ ok: true, version: 1 });
    const read = await run("content_get", { id: draft.id });
    expect(read.post).toMatchObject({ script: "Better hook", video: null, variants: [] });
    expect(read.post.nets.find((net: any) => net.account === "yt")).toMatchObject({ title: "Title", text: "Desc", video: { title: 100 } });
    const list = await run("content_checklist", { post: draft.id, add: ["hook take", "screen recording"] });
    const [hook, screen] = list.checklist;
    const changed = await run("content_checklist", { post: draft.id, rename: { [hook.id]: "hook take, 3 s" }, done: { [screen.id]: true } });
    expect(changed.checklist).toMatchObject([{ description: "hook take, 3 s", done: false }, { description: "screen recording", done: true }]);
    await h.board.takeIntoWork(OWNER, draft.id);
    const clip = await upload(h, OWNER, idea.id, "face.mov");
    const edited = await run("content_video_edit", { post: draft.id, segments: [{ material: clip.id, from: "0:01.5", to: "00:00:09" }] });
    expect(edited).toMatchObject({ ok: true, n: 1 });
    expect(reels.jobs[0]!.request.segments[0]).toMatchObject({ from: 1.5, to: 9 });
    await reels.finish(0);
    await settle();
    expect(await run("content_video_choose", { post: draft.id, variant: 1 })).toMatchObject({ ok: true, version: 2, column: "work" });
    expect(await invokeAbility({ ...deps, editor: undefined }, "content_video_edit", { post: draft.id, segments: [{ material: clip.id, from: 0, to: 5 }] }, call()))
      .toMatchObject({ ok: false, code: "CONTENT_REELS_UNAVAILABLE" });
  });

  it("starts a vertical video's chat with Opus 5.5 unless the owner picked a model", async () => {
    const h = await harness();
    const space = await videoSpace(h);
    h.agents.offered.push({ id: "claude-opus-5-5", name: "Opus 5.5" });
    const { post } = await verticalDraft(h, space.id);
    expect(await h.chat.model(space, post)).toMatchObject({ ok: true, current: "claude-opus-5-5" });
    await h.board.addComment(OWNER, post.id, "Змонтуй", true, { network: "ig", script: "unsaved script", titles: { yt: "Unsaved title" } });
    await h.chat.idle();
    expect(h.agents.answeredWith).toEqual(["claude-opus-5-5"]);
    expect(h.agents.asked[0]!.text).toContain("unsaved script");
    expect(h.agents.asked[0]!.text).toContain("Unsaved title");
    expect(h.agents.asked[0]!.text).toContain("Video: none yet");
    const other = await verticalDraft(h, space.id);
    await h.chat.setModel(space, other.post, "model-strong");
    await h.board.addComment(OWNER, other.post.id, "Привіт", true);
    await h.chat.idle();
    expect(h.agents.answeredWith.at(-1)).toBe("model-strong");
  });

  it("serves the script, rename, material removal and ✓ over HTTP", async () => {
    const h = await harness();
    const space = await videoSpace(h);
    const reels = new FakeReels();
    const editor = new Editor(h.board, h.files, () => reels, h.dir, () => undefined);
    const uiPath = join(h.dir, "ui.html");
    await writeFile(uiPath, "<!doctype html>");
    const key = "k".repeat(43);
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    server = new WebServer({ host: "127.0.0.1", port, owner: OWNER, key, db: h.db, board: h.board, views: h.views, files: h.files,
      publisher: h.publisher, uiPath, record: () => undefined, cancelEdits: (postId) => editor.cancelPost(postId),
      probe: (file) => editor.probe(file), stopPost: () => false,
      postModel: (s, p) => h.chat.model(s, p), setPostModel: (s, p, m) => h.chat.setModel(s, p, m) });
    await server.start();
    const origin = `http://127.0.0.1:${port}`;
    const cookie = ((await fetch(`${origin}/?key=${key}`, { redirect: "manual" })).headers.get("set-cookie") ?? "").split(";")[0] as string;
    const json = (path: string, body: unknown) => fetch(`${origin}${path}`, { method: "POST",
      headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json() as Promise<any>);
    let view = await json("/api/posts", { space: space.id, title: "Short", accounts: ["yt", "ig"], column: "work", format: "vertical" });
    expect(view).toMatchObject({ ok: true, post: { format: "vertical", noVideo: true }, allowed: { script: true, checklist: true, choose: true }, script: "" });
    const postId = view.post.id;
    expect((await json(`/api/posts/${postId}/script`, { script: "Hook first" })).script).toBe("Hook first");
    const uploaded = await (await fetch(`${origin}/api/upload?idea=${view.post.ideaId}&name=final.mp4`, { method: "POST",
      headers: { cookie, origin, "content-type": "video/mp4" }, body: Buffer.from("mp4") })).json() as any;
    expect(uploaded.material).toMatchObject({ kind: "video", width: 1080, height: 1920, duration: 44 });
    view = await json(`/api/posts/${postId}/version`, { media: [{ materialId: uploaded.material.id }], titles: { yt: "Title" }, expectedVersion: 1 });
    expect(view).toMatchObject({ post: { noVideo: false, version: 2 }, video: { id: uploaded.material.id } });
    expect(view.nets.find((net: any) => net.account === "yt").title).toBe("Title");
    expect(await json(`/api/materials/${uploaded.material.id}/delete`, {})).toMatchObject({ ok: false, code: "CONTENT_MATERIAL_IN_USE" });
    const item = (await json(`/api/ideas/${view.post.ideaId}/checklist`, { description: "hook", postId })).item;
    await json(`/api/checklist/${item.id}`, { description: "hook take" });
    expect((await json(`/api/posts/${postId}/script`, { script: "x" })).checklist[0].description).toBe("hook take");
    const variant = await editor.edit(answering("beast", OWNER), postId, { segments: [{ material: uploaded.material.id, from: 0, to: 5 }] });
    const stop = await json(`/api/posts/${postId}/comments`, { text: "/stop", forAgent: true });
    expect(stop.notice).toBe("Монтаж зупинено.");
    await settle();
    expect(await json(`/api/posts/${postId}/variants/${variant.id}/choose`, {})).toMatchObject({ ok: false, code: "CONTENT_WRONG_COLUMN" });
  });
});
