import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { openEmbedded } from "../../../src/modules/content/db/db.js";
import { migrate } from "../../../src/modules/content/db/schema.js";
import { ContentError } from "../../../src/modules/content/model/reasons.js";
import { agent, answering, harness, OWNER, SASHA, STRANGER, twoSpaces, type Harness } from "./helpers.js";

const PETRO = { kind: "person", email: "petro@example.com", name: "Petro" } as const;

const code = async (promise: Promise<unknown>): Promise<string> => {
  try { await promise; } catch (error) { if (error instanceof ContentError) return error.code; throw error; }
  return "OK";
};

async function draft(h: Harness, spaceId: string, account: string, by = agent("smm")) {
  const idea = await h.board.addIdea(by, { spaceId, title: "New reading room", proposed: [{ account, format: "post" }],
    checklist: [{ description: "photo of the new reading room", assignee: "sasha@example.com", expects: "photo" }] });
  const post = await h.board.createDraft(by, { ideaId: idea.id, texts: { [account]: "Draft text" } });
  return { idea, post };
}

async function upload(h: Harness, actor: typeof OWNER, ideaId: string, itemId?: string, name = "room.jpg") {
  const found = await h.board.idea(actor, ideaId);
  const stored = await h.files.write(found.idea.spaceId, name, Readable.from([Buffer.from("jpeg bytes")]));
  return h.board.addMaterial(actor, { ideaId, itemId, ...stored });
}

describe("spaces and access (US6, FR-005)", () => {
  it("shows people and agents only their spaces, by any route", async () => {
    const h = await harness();
    const { youtube, vernadsky } = await twoSpaces(h);
    const { post } = await draft(h, youtube.id, "tg-main", agent("beast"));
    expect((await h.board.spaces(SASHA)).map((s) => s.name)).toEqual(["Vernadsky"]);
    expect(await h.board.spaces(STRANGER)).toEqual([]);
    expect((await h.board.spaces(OWNER)).map((s) => s.name)).toEqual(["YouTube", "Vernadsky"]);
    expect(await code(h.board.post(SASHA, post.id))).toBe("CONTENT_DENIED");
    expect(await code(h.board.post(agent("smm"), post.id))).toBe("CONTENT_DENIED");
    expect(await code(h.board.addIdea(agent("beast"), { spaceId: vernadsky.id, title: "x" }))).toBe("CONTENT_DENIED");
    expect(await code(h.board.createSpace(SASHA, { name: "Mine", kind: "simple" }))).toBe("CONTENT_ROLE_REQUIRED");
  });

  it("keeps a removed member's past work under their name", async () => {
    const h = await harness();
    const { vernadsky } = await twoSpaces(h);
    const idea = await h.board.addIdea(SASHA, { spaceId: vernadsky.id, title: "Sasha's idea" });
    await h.board.setMember(OWNER, vernadsky.id, "sasha@example.com", null);
    expect(await h.board.spaces(SASHA)).toEqual([]);
    expect((await h.board.idea(OWNER, idea.id)).idea.author).toBe("person:sasha@example.com");
  });
});

describe("ideas and materials (US1, US2)", () => {
  it("shows what an idea waits on and who should provide it", async () => {
    const h = await harness();
    const { vernadsky } = await twoSpaces(h);
    const { post } = await draft(h, vernadsky.id, "fb-nbuv");
    expect(await h.board.waiting(SASHA)).toEqual([]); // drafts never wait on anyone
    await h.board.takeIntoWork(SASHA, post.id);
    const waiting = await h.board.waiting(SASHA);
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({ reason: "material", detail: "photo of the new reading room" });
  });

  it("ticks a checklist item when its material arrives and rejects the wrong type for a slot", async () => {
    const h = await harness();
    const { vernadsky } = await twoSpaces(h);
    const { idea } = await draft(h, vernadsky.id, "fb-nbuv");
    const [item] = await h.board.itemsOfIdea(idea.id);
    expect(await code(upload(h, SASHA, idea.id, item?.id, "clip.mp4"))).toBe("CONTENT_MEDIA_INVALID");
    await upload(h, SASHA, idea.id, item?.id);
    expect((await h.board.itemsOfIdea(idea.id))[0]?.done).toBe(true);
  });

  it("puts a slot's file into its post at the slot's place", async () => {
    const h = await harness();
    const { vernadsky } = await twoSpaces(h);
    const { idea, post } = await draft(h, vernadsky.id, "fb-nbuv");
    await h.board.takeIntoWork(SASHA, post.id);
    const slot = await h.board.addChecklistItem(agent("smm"), idea.id, { description: "cover photo", expects: "photo", postId: post.id, slot: 0 });
    const material = await upload(h, SASHA, idea.id, slot.id, "cover.jpg");
    const detail = await h.board.post(SASHA, post.id);
    expect(detail.current.media).toEqual([{ materialId: material.id }]);
    expect(detail.post.version).toBe(2);
  });

  it("sets ideas aside without deleting them", async () => {
    const h = await harness();
    const { vernadsky } = await twoSpaces(h);
    const idea = await h.board.addIdea(SASHA, { spaceId: vernadsky.id, title: "Meh" });
    await h.board.updateIdea(SASHA, idea.id, { state: "set_aside" });
    expect(await h.board.listIdeas(vernadsky.id)).toEqual([]);
    expect((await h.board.listIdeas(vernadsky.id, "set_aside")).map((i) => i.id)).toEqual([idea.id]);
  });

  it("deletes an idea with its drafts and materials, but not once a post went past In work", async () => {
    const h = await harness();
    const { vernadsky } = await twoSpaces(h);
    const { idea, post } = await draft(h, vernadsky.id, "fb-nbuv");
    const material = await upload(h, SASHA, idea.id);
    expect(await code(h.board.deleteIdea(STRANGER, idea.id))).toBe("CONTENT_DENIED");
    expect(await h.board.deleteIdea(SASHA, idea.id)).toEqual([material.file]);
    expect(await code(h.board.idea(OWNER, idea.id))).toBe("CONTENT_NOT_FOUND");
    expect(await h.board.postById(post.id)).toBeUndefined();
    const kept = await draft(h, vernadsky.id, "fb-nbuv");
    await h.board.takeIntoWork(SASHA, kept.post.id);
    await h.board.submit(SASHA, kept.post.id, true);
    expect(await code(h.board.deleteIdea(SASHA, kept.idea.id))).toBe("CONTENT_WRONG_COLUMN");
  });
});

describe("versions and editing (US2, FR-013)", () => {
  it("a person starts a post by hand: from a title or an idea, in Drafts or In work; it goes to review only with text", async () => {
    const h = await harness();
    const { vernadsky } = await twoSpaces(h);
    const fresh = await h.board.startPost(SASHA, { spaceId: vernadsky.id, title: " Night at the library ", accounts: ["fb-nbuv"], column: "work" });
    expect(fresh).toMatchObject({ title: "Night at the library", column: "work", version: 1, targets: [{ account: "fb-nbuv", on: true }] });
    expect((await h.board.idea(SASHA, fresh.ideaId)).idea).toMatchObject({ title: "Night at the library", author: "person:sasha@example.com" });
    expect(await code(h.board.submit(SASHA, fresh.id))).toBe("CONTENT_EMPTY_POST");
    await h.board.writeVersion(SASHA, fresh.id, { texts: { "fb-nbuv": "Come at night" }, expectedVersion: 1 });
    expect((await h.board.submit(SASHA, fresh.id)).column).toBe("ready");
    const { idea } = await draft(h, vernadsky.id, "fb-nbuv");
    const fromIdea = await h.board.startPost(SASHA, { ideaId: idea.id, accounts: ["fb-nbuv"], column: "drafts" });
    expect(fromIdea).toMatchObject({ ideaId: idea.id, title: "New reading room", column: "drafts" });
    expect(await code(h.board.startPost(SASHA, { accounts: ["fb-nbuv"], column: "work" }))).toBe("CONTENT_BAD_INPUT");
    const untitled = await h.board.startPost(SASHA, { spaceId: vernadsky.id, accounts: ["fb-nbuv"], column: "work" });
    expect(untitled.title).toBe("");
    const named = await h.board.writeVersion(SASHA, untitled.id, { texts: { "fb-nbuv": "  Tonight the reading room stays open until midnight\nCome" }, expectedVersion: 1 });
    expect(named.title).toBe("Tonight the reading room stays open…");
    expect((await h.board.idea(SASHA, untitled.ideaId)).idea.title).toBe("Tonight the reading room stays open…");
    const renamed = await h.board.writeVersion(SASHA, untitled.id, { texts: { "fb-nbuv": "Other words" }, expectedVersion: 2 });
    expect(renamed.title).toBe("Tonight the reading room stays open…"); // named once, then left alone
    expect(await code(h.board.startPost(SASHA, { spaceId: vernadsky.id, title: "x", accounts: ["nope"], column: "work" }))).toBe("CONTENT_ACCOUNT_UNKNOWN");
    expect((await h.board.listIdeas(vernadsky.id, null)).map((i) => i.title)).not.toContain("x"); // nothing half-made
    expect(await code(h.board.startPost(STRANGER, { spaceId: vernadsky.id, title: "x", accounts: ["fb-nbuv"], column: "work" }))).toBe("CONTENT_DENIED");
  });

  it("lets people edit only In work, with conflict detection", async () => {
    const h = await harness();
    const { vernadsky } = await twoSpaces(h);
    const { post } = await draft(h, vernadsky.id, "fb-nbuv");
    expect(await code(h.board.writeVersion(SASHA, post.id, { texts: { "fb-nbuv": "x" }, expectedVersion: 1 }))).toBe("CONTENT_WRONG_COLUMN");
    // the agent may revise a draft; it stays in Drafts
    expect((await h.board.writeVersion(agent("smm"), post.id, { texts: { "fb-nbuv": "Draft v2" } })).column).toBe("drafts");
    await h.board.takeIntoWork(SASHA, post.id);
    expect(await code(h.board.writeVersion(SASHA, post.id, { texts: { "fb-nbuv": "stale" }, expectedVersion: 1 }))).toBe("CONTENT_CONFLICT");
    await h.board.writeVersion(SASHA, post.id, { texts: { "fb-nbuv": "Edited by Sasha" }, expectedVersion: 2 });
    const detail = await h.board.post(OWNER, post.id);
    expect(detail.versions.map((v) => [v.n, v.author])).toEqual([[1, "agent:smm"], [2, "agent:smm"], [3, "person:sasha@example.com"]]);
    expect(detail.current.texts).toEqual({ "fb-nbuv": "Edited by Sasha" });
  });

  it("refuses Ready with missing materials unless forced", async () => {
    const h = await harness();
    const { vernadsky } = await twoSpaces(h);
    const { post } = await draft(h, vernadsky.id, "fb-nbuv");
    await h.board.takeIntoWork(SASHA, post.id);
    expect(await code(h.board.submit(SASHA, post.id))).toBe("CONTENT_MISSING_MATERIALS");
    expect((await h.board.submit(SASHA, post.id, true)).column).toBe("ready");
  });

  it("deletes posts only before review", async () => {
    const h = await harness();
    const { vernadsky } = await twoSpaces(h);
    const { post } = await draft(h, vernadsky.id, "fb-nbuv");
    await h.board.takeIntoWork(SASHA, post.id);
    await h.board.submit(SASHA, post.id, true);
    expect(await code(h.board.deletePost(SASHA, post.id))).toBe("CONTENT_WRONG_COLUMN");
  });
});

describe("approval (US3, US4, FR-014–FR-016, SC-005)", () => {
  async function ready(h: Harness, spaceId: string, account: string, by = agent("smm")) {
    const { idea, post } = await draft(h, spaceId, account, by);
    await h.board.takeIntoWork(OWNER, post.id);
    await h.board.submit(OWNER, post.id, true);
    return { idea, post: (await h.board.post(OWNER, post.id)).post };
  }

  it("team space: only an approver or the owner approves; the approval moves the post to the Planning queue", async () => {
    const h = await harness();
    const { vernadsky } = await twoSpaces(h);
    await h.board.setMember(OWNER, vernadsky.id, PETRO.email, "Petro");
    const { post } = await ready(h, vernadsky.id, "fb-nbuv");
    expect(await code(h.board.approve(agent("smm"), post.id, post.version))).toBe("CONTENT_OWNER_WORD_REQUIRED");
    expect(await code(h.board.approve(PETRO, post.id, post.version))).toBe("CONTENT_ROLE_REQUIRED");
    expect(await code(h.board.sendBack(PETRO, post.id, "No"))).toBe("CONTENT_ROLE_REQUIRED");
    expect(await code(h.board.schedule(PETRO, post.id, h.clock.now + 3_600_000))).toBe("CONTENT_WRONG_COLUMN");
    const queued = await h.board.approve(SASHA, post.id, post.version);
    expect(queued.column).toBe("approved");
    expect((await h.board.currentApprovals(queued)).map((a) => [a.step, a.by, a.version])).toEqual([["team", "person:sasha@example.com", post.version]]);
    expect(await code(h.board.approve(SASHA, post.id, post.version))).toBe("CONTENT_WRONG_COLUMN");
    expect((await h.board.schedule(PETRO, post.id, h.clock.now + 3_600_000)).column).toBe("scheduled");

    const { post: other } = await ready(h, vernadsky.id, "fb-nbuv");
    const byOwner = await h.board.approve(OWNER, other.id, other.version);
    expect(byOwner.column).toBe("approved");
    expect((await h.board.currentApprovals(byOwner)).map((a) => [a.step, a.by])).toEqual([["owner", "person:owner@example.com"]]);
  });

  it("the owner marks and unmarks approvers; past approvals stay", async () => {
    const h = await harness();
    const { vernadsky } = await twoSpaces(h);
    let space = await h.board.setMember(OWNER, vernadsky.id, PETRO.email, "Petro");
    expect(space.members.map((m) => [m.name, m.approver])).toEqual([["Sasha", true], ["Petro", false]]);
    expect(await code(h.board.setMember(SASHA, vernadsky.id, PETRO.email, "Petro", true))).toBe("CONTENT_ROLE_REQUIRED");
    space = await h.board.setMember(OWNER, vernadsky.id, PETRO.email, "Petro", true);
    expect(space.members.find((m) => m.email === PETRO.email)?.approver).toBe(true);
    const { post } = await ready(h, vernadsky.id, "fb-nbuv");
    const approved = await h.board.approve(PETRO, post.id, post.version);
    space = await h.board.setMember(OWNER, vernadsky.id, PETRO.email, "Petro P.");
    expect(space.members.find((m) => m.email === PETRO.email)).toMatchObject({ name: "Petro P.", approver: true });
    await h.board.setMember(OWNER, vernadsky.id, PETRO.email, "Petro P.", false);
    const { post: next } = await ready(h, vernadsky.id, "fb-nbuv");
    expect(await code(h.board.approve(PETRO, next.id, next.version))).toBe("CONTENT_ROLE_REQUIRED");
    expect(await h.board.currentApprovals(approved)).toHaveLength(1);
  });

  it("an approver sends back from Ready with a comment", async () => {
    const h = await harness();
    const { vernadsky } = await twoSpaces(h);
    const { post } = await ready(h, vernadsky.id, "fb-nbuv");
    const back = await h.board.sendBack(OWNER, post.id, "Shorter, please");
    expect(back.column).toBe("work");
    await h.chat.idle();
    expect((await h.board.post(SASHA, post.id)).comments.map((c) => c.text).sort()).toEqual(["Shorter, please", "Зроблено."]);
    expect(h.agents.asked.map((asked) => [asked.agentId, asked.conversation, asked.speaker, asked.text.split("\n")[0]]))
      .toEqual([["smm", `post:${post.id}`, "Owner", "Shorter, please"]]);
  });

  it("approval of an old version is refused; a new version clears approvals and returns to In work", async () => {
    const h = await harness();
    const { vernadsky } = await twoSpaces(h);
    const { post } = await ready(h, vernadsky.id, "fb-nbuv");
    await h.board.approve(SASHA, post.id, post.version);
    const revised = await h.board.writeVersion(agent("smm"), post.id, { texts: { "fb-nbuv": "Agent rewrite" } });
    expect(revised.column).toBe("work");
    expect(await h.board.currentApprovals(revised)).toEqual([]);
    await h.board.submit(SASHA, post.id, true);
    expect(await code(h.board.approve(SASHA, post.id, post.version))).toBe("CONTENT_CONFLICT");
  });

  it("a rename is not a version: the draft keeps its place, an approved post keeps its approvals", async () => {
    const h = await harness();
    const { vernadsky } = await twoSpaces(h);
    const { post } = await draft(h, vernadsky.id, "fb-nbuv");
    h.clock.now += 60_000;
    const renamed = await h.board.renamePost(SASHA, post.id, "  Reading room opens  ");
    expect(renamed).toMatchObject({ title: "Reading room opens", column: "drafts", version: 1, updatedAt: post.updatedAt });
    expect(await code(h.board.renamePost(SASHA, post.id, "   "))).toBe("CONTENT_BAD_INPUT");
    expect(await code(h.board.renamePost(STRANGER, post.id, "Mine"))).toBe("CONTENT_DENIED");
    const { post: waiting } = await ready(h, vernadsky.id, "fb-nbuv");
    await h.board.approve(SASHA, waiting.id, waiting.version);
    const approved = await h.board.renamePost(agent("smm"), waiting.id, "Agent's name");
    expect(approved).toMatchObject({ title: "Agent's name", column: "approved", version: waiting.version });
    expect(await h.board.currentApprovals(approved)).toHaveLength(1);
  });

  it("simple space: no approval column; the owner puts a post into the Planning queue, on the board or through his agent", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    expect((await h.board.readSpace(youtube.id, OWNER)).columns).toEqual(["drafts", "work", "approved", "scheduled", "comment", "published"]);
    const first = await draft(h, youtube.id, "tg-main", agent("beast"));
    await h.board.takeIntoWork(OWNER, first.post.id);
    const queued = await h.board.submit(OWNER, first.post.id, true);
    expect(queued.column).toBe("approved");
    expect((await h.board.currentApprovals(queued)).map((a) => [a.step, a.by, a.via, a.version])).toEqual([["owner", "person:owner@example.com", null, 1]]);
    expect(await code(h.board.approve(OWNER, queued.id, queued.version))).toBe("CONTENT_WRONG_COLUMN");

    const second = await draft(h, youtube.id, "tg-main", agent("beast"));
    await h.board.takeIntoWork(OWNER, second.post.id);
    expect(await code(h.board.submit(agent("beast"), second.post.id, true))).toBe("CONTENT_OWNER_WORD_REQUIRED");
    await h.board.setMember(OWNER, youtube.id, PETRO.email, "Petro");
    expect(await code(h.board.submit(PETRO, second.post.id, true))).toBe("CONTENT_ROLE_REQUIRED");
    const viaAgent = await h.board.submit(agent("beast", true), second.post.id, true);
    expect(viaAgent.column).toBe("approved");
    const [approval] = await h.board.currentApprovals(viaAgent);
    expect(approval).toMatchObject({ by: "person:owner@example.com", via: "agent:beast", step: "owner" });
    const revised = await h.board.writeVersion(agent("beast"), viaAgent.id, { texts: { "tg-main": "Agent rewrite" } });
    expect(revised.column).toBe("work");
    expect(await h.board.currentApprovals(revised)).toEqual([]);
  });
});

describe("post chat with the agent (FR-012, FR-016)", () => {
  it("sends a person's message to the post's own conversation and puts the agent's answer in the chat", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const { post } = await draft(h, youtube.id, "tg-main", agent("beast"));
    h.agents.reply = async () => {
      expect((await h.views.post(post.id, OWNER)).agentThinking).toBe(true);
      h.clock.now += 1_000;
      return { ok: true, text: "Скоротив другий абзац." };
    };
    await h.board.addComment(OWNER, post.id, "скороти другий абзац", true);
    await h.chat.idle();
    const [asked] = h.agents.asked;
    expect(asked).toMatchObject({ agentId: "beast", conversation: `post:${post.id}`, speaker: "Owner",
      place: "the chat of a post on the content board" });
    expect(asked!.text).toContain("скороти другий абзац");
    expect(asked!.text).toContain(`[Post ${post.id} "New reading room" for tg-main in content space "YouTube", column drafts, version 1.`);
    const detail = await h.board.post(OWNER, post.id);
    expect(detail.comments.map((c) => [c.author, c.text])).toEqual([
      ["person:owner@example.com", "скороти другий абзац"], ["agent:beast", "Скоротив другий абзац."]]);
    expect(detail.comments[0]!.seenAt).not.toBeNull();
    expect((await h.views.post(post.id, OWNER)).agentThinking).toBe(false);
    expect(await h.board.inbox(agent("beast"))).toEqual([]);
  });

  it("hands the agent what was on the writer's screen: network, unsaved text, what people changed, other posts (FR-034–FR-036)", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    await h.board.setAccount(OWNER, youtube.id, "li-main", { label: "LinkedIn", network: "linkedin" });
    const beast = agent("beast");
    const idea = await h.board.addIdea(beast, { spaceId: youtube.id, title: "Desk tour", proposed: [],
      checklist: [{ description: "photo of the desk", expects: "photo" }] });
    const post = await h.board.createDraft(beast, { ideaId: idea.id, title: "Desk tour", texts: { "tg-main": "TG draft", "li-main": "LI draft" } });
    const other = await h.board.createDraft(beast, { ideaId: idea.id, title: "Desk tour, short", texts: { "tg-main": "Short" } });
    await h.board.takeIntoWork(OWNER, post.id);
    await h.board.writeVersion(OWNER, post.id, { texts: { "tg-main": "TG edited by hand" }, expectedVersion: 1 });
    await h.board.addComment(OWNER, post.id, "згенеруй картинку", true, {
      network: "li-main", review: { position: 2, total: 3 },
      unsaved: { "li-main": "LI typed, not saved", "tg-main": "TG edited by hand", "fb-nbuv": "not this post" },
    });
    await h.chat.idle();
    const text = h.agents.asked[0]!.text;
    expect(text.startsWith("згенеруй картинку\n\n[Post ")).toBe(true);
    expect(text).toContain("On Owner's screen when they wrote this;");
    expect(text).toContain("Draft review: this is draft 2 of 3.");
    expect(text).toContain("Open network: li-main (linkedin). A request without a network is for this one.");
    expect(text).toContain("Networks: tg-main: changed by people since the last agent version (v1); li-main: has unsaved edits.");
    expect(text).toContain('Text of li-main on the screen, NOT SAVED yet.');
    expect(text).toContain('"""\nLI typed, not saved\n"""');
    expect(text).not.toContain("Text of tg-main");
    expect(text).not.toContain("not this post");
    expect(text).toContain('Still needed from people: "photo of the desk".');
    expect(text).toContain(`Other posts of this idea: ${other.id} "Desk tour, short" (drafts, the agent's version, untouched).`);
    // the screen goes to the agent only; the chat keeps the message as written
    const kept = (await h.board.post(OWNER, post.id)).comments.map((comment) => comment.text);
    expect(kept).toContain("згенеруй картинку");
    expect(kept.some((comment) => comment.includes("NOT SAVED") || comment.includes("LI typed"))).toBe(false);
  });

  it("without a screen the agent still gets the post with its first network open", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const { post } = await draft(h, youtube.id, "tg-main", agent("beast"));
    await h.board.addComment(OWNER, post.id, "скороти", true);
    await h.chat.idle();
    const text = h.agents.asked[0]!.text;
    expect(text).toContain("Open network: tg-main (telegram).");
    expect(text).toContain("Networks: tg-main: the agent's version, untouched.");
    expect(text).not.toContain("NOT SAVED");
  });

  it("answers one message at a time per post, says when the agent could not answer, and leaves it in the inbox", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const { post } = await draft(h, youtube.id, "tg-main", agent("beast"));
    const order: string[] = [];
    h.agents.reply = async (request) => {
      order.push(`start:${request.text.split("\n")[0]}`);
      await new Promise((done) => setTimeout(done, 20));
      order.push(`end:${request.text.split("\n")[0]}`);
      return request.text.startsWith("два") ? { ok: false, code: "MODULE_CONVERSATION_TIMEOUT" } : { ok: true, text: "так" };
    };
    await h.board.addComment(OWNER, post.id, "один", true);
    await h.board.addComment(OWNER, post.id, "два", true);
    await h.chat.idle();
    expect(order).toEqual(["start:один", "end:один", "start:два", "end:два"]);
    const notes = (await h.board.post(OWNER, post.id)).comments.filter((c) => c.author === "agent:beast").map((c) => c.text);
    expect(notes).toContain("⚠ Агент не встиг відповісти за 15 хвилин. Напишіть ще раз, коротше.");
    expect((await h.board.inbox(agent("beast"))).map((c) => c.text)).toEqual(["два"]);
  });

  it("an agent answering in a post's chat approves on that person's word, recorded under their name", async () => {
    const h = await harness();
    const { youtube, vernadsky } = await twoSpaces(h);
    const { post } = await draft(h, youtube.id, "tg-main", agent("beast"));
    await h.board.takeIntoWork(OWNER, post.id);
    const queued = await h.board.submit(answering("beast", OWNER), post.id, true);
    expect(queued.column).toBe("approved");
    expect((await h.board.currentApprovals(queued))[0]).toMatchObject({ by: "person:owner@example.com", via: "agent:beast" });

    const team = await draft(h, vernadsky.id, "fb-nbuv");
    await h.board.takeIntoWork(OWNER, team.post.id);
    const inReview = await h.board.submit(OWNER, team.post.id, true);
    const bySasha = await h.board.approve(answering("smm", SASHA), inReview.id, inReview.version);
    expect(bySasha.column).toBe("approved");
    expect((await h.board.currentApprovals(bySasha))[0]).toMatchObject({ step: "team", by: "person:sasha@example.com", via: "agent:smm" });
    const other = await draft(h, vernadsky.id, "fb-nbuv");
    await h.board.takeIntoWork(OWNER, other.post.id);
    const waiting = await h.board.submit(OWNER, other.post.id, true);
    await h.board.setMember(OWNER, vernadsky.id, PETRO.email, "Petro");
    expect(await code(h.board.approve(answering("smm", PETRO), waiting.id, waiting.version))).toBe("CONTENT_ROLE_REQUIRED");
    expect(await code(h.board.approve(answering("smm", STRANGER), waiting.id, waiting.version))).toBe("CONTENT_DENIED");
    expect(await code(h.board.approve(answering("beast", OWNER), waiting.id, waiting.version))).toBe("CONTENT_DENIED");
  });
});

describe("scheduling and publishing (US5, FR-018–FR-022)", () => {
  async function approved(h: Harness, space: "youtube" | "vernadsky") {
    const spaces = await twoSpaces(h);
    const spaceId = spaces[space].id;
    const account = space === "youtube" ? "tg-main" : "fb-nbuv";
    const by = space === "youtube" ? agent("beast") : agent("smm");
    const { idea, post } = await draft(h, spaceId, account, by);
    await h.board.takeIntoWork(OWNER, post.id);
    await h.board.submit(OWNER, post.id, true);
    if (space === "vernadsky") await h.board.approve(SASHA, post.id, 1);
    return { idea, post: (await h.board.post(OWNER, post.id)).post };
  }

  it("refuses to schedule outside the Planning queue or in the past", async () => {
    const h = await harness();
    const { vernadsky } = await twoSpaces(h);
    const { post } = await draft(h, vernadsky.id, "fb-nbuv");
    expect(await code(h.board.schedule(SASHA, post.id, h.clock.now + 60_000))).toBe("CONTENT_WRONG_COLUMN");
  });

  it("by hand: due at its time, marked published with a link, idea done", async () => {
    const h = await harness();
    const { post, idea } = await approved(h, "vernadsky");
    expect(await code(h.board.schedule(SASHA, post.id, h.clock.now - 1))).toBe("CONTENT_TIME_INVALID");
    const at = h.clock.now + 5 * 60_000;
    await h.board.schedule(SASHA, post.id, at);
    const job = h.schedule.take(`post:${post.id}`);
    expect(job.dueAt).toBe(at);
    h.clock.now = at;
    await h.publisher.due(job);
    expect((await h.board.postById(post.id))?.publishState).toBe("due");
    expect(h.notices).toHaveLength(1);
    expect((await h.board.waiting(SASHA)).map((w) => w.reason)).toEqual(["publish_by_hand"]);
    const published = await h.board.markPublished(SASHA, post.id, "fb-nbuv", "https://facebook.com/p/1");
    expect(published).toMatchObject({ column: "published", targets: [{ account: "fb-nbuv", state: "published", url: "https://facebook.com/p/1",
      publishedBy: "person:sasha@example.com" }] });
    expect((await h.board.idea(OWNER, idea.id)).idea.state).toBe("done");
    expect(await code(h.board.renamePost(OWNER, post.id, "Too late"))).toBe("CONTENT_WRONG_COLUMN");
  });

  it("with social: handed over a minute ahead and followed to its link", async () => {
    const h = await harness();
    const { post } = await approved(h, "youtube");
    const at = h.clock.now + 10 * 60_000;
    await h.board.schedule(OWNER, post.id, at);
    const job = h.schedule.take(`post:${post.id}`);
    expect(job.dueAt).toBe(at - 60_000);
    h.clock.now = job.dueAt;
    await h.publisher.due(job);
    expect(h.social.scheduled).toEqual([{ account: "tg-main", at, text: "Draft text", media: 0 }]);
    const handed = await h.board.postById(post.id);
    expect(handed?.publishState).toBe("handed");
    expect(await code(h.board.unschedule(OWNER, post.id))).toBe("CONTENT_WRONG_COLUMN");
    h.social.outcomesById.set("sp-1", { ...h.social.outcomesById.get("sp-1")!, state: "published", url: "https://t.me/c/1" });
    await h.publisher.pollOutcomes();
    expect(await h.board.postById(post.id)).toMatchObject({ column: "published", targets: [{ account: "tg-main", url: "https://t.me/c/1" }] });
  });

  it("social refusal at scheduling keeps the post in the Planning queue", async () => {
    const h = await harness();
    const { post } = await approved(h, "youtube");
    h.social.refuse = true;
    expect(await code(h.board.schedule(OWNER, post.id, h.clock.now + 600_000))).toBe("CONTENT_SOCIAL_REFUSED");
    expect((await h.board.postById(post.id))?.column).toBe("approved");
  });

  it("only the owner (or his word) schedules in a simple space; members schedule in a team space", async () => {
    const h = await harness();
    const { post } = await approved(h, "youtube");
    expect(await code(h.board.schedule(agent("beast"), post.id, h.clock.now + 600_000))).toBe("CONTENT_OWNER_WORD_REQUIRED");
    expect((await h.board.schedule(agent("beast", true), post.id, h.clock.now + 600_000)).column).toBe("scheduled");
  });

  it("cancel and reschedule before it goes out; a stale job does nothing", async () => {
    const h = await harness();
    const { post } = await approved(h, "vernadsky");
    await h.board.schedule(SASHA, post.id, h.clock.now + 600_000);
    const stale = h.schedule.take(`post:${post.id}`);
    await h.board.schedule(SASHA, post.id, h.clock.now + 1_200_000);
    expect(h.schedule.jobs.get(`post:${post.id}`)?.dueAt).toBe(h.clock.now + 1_200_000);
    await h.publisher.due(stale);
    expect((await h.board.postById(post.id))?.publishState).toBe("waiting");
    await h.board.unschedule(SASHA, post.id);
    expect(h.schedule.jobs.size).toBe(0);
    expect((await h.board.postById(post.id))?.column).toBe("approved");
  });

  it("a post due while the instance was off is shown as missed, not published", async () => {
    const h = await harness();
    const { post } = await approved(h, "youtube");
    await h.board.schedule(OWNER, post.id, h.clock.now + 600_000);
    await h.publisher.missed(h.schedule.take(`post:${post.id}`));
    expect(await h.board.postById(post.id)).toMatchObject({ column: "scheduled", publishState: "missed", code: "CONTENT_MISSED" });
    expect(h.social.scheduled).toEqual([]);
  });
});

describe("one post for several networks (mockup tabs)", () => {
  async function youtube3(h: Harness) {
    const { youtube } = await twoSpaces(h);
    await h.board.setAccount(OWNER, youtube.id, "threads-main", { label: "Threads", network: "threads" });
    await h.board.setAccount(OWNER, youtube.id, "yt-community", { label: "YouTube", network: "manual" });
    const idea = await h.board.addIdea(agent("beast"), { spaceId: youtube.id, title: "Podcast to reels" });
    const post = await h.board.createDraft(agent("beast"), { ideaId: idea.id, title: "Година подкасту → 5 рілсів", why: "Було → стало",
      texts: { "tg-main": "Telegram text", "threads-main": "Threads text", "yt-community": "Community text" } });
    return { youtube, idea, post };
  }

  it("keeps a text per network with shared versions; a person edits one tab In work", async () => {
    const h = await harness();
    const { post } = await youtube3(h);
    expect(post).toMatchObject({ title: "Година подкасту → 5 рілсів", why: "Було → стало", column: "drafts",
      targets: [{ account: "tg-main", on: true }, { account: "threads-main", on: true }, { account: "yt-community", on: true }] });
    await h.board.takeIntoWork(OWNER, post.id);
    await h.board.writeVersion(OWNER, post.id, { texts: { "threads-main": "Threads, shorter" }, expectedVersion: 1 });
    const detail = await h.board.post(OWNER, post.id);
    expect(detail.current.texts).toEqual({ "tg-main": "Telegram text", "threads-main": "Threads, shorter", "yt-community": "Community text" });
    const view = await h.views.post(post.id, OWNER);
    expect(view.nets.map((net) => [net.account, net.network, net.text])).toEqual([
      ["tg-main", "telegram", "Telegram text"], ["threads-main", "threads", "Threads, shorter"], ["yt-community", "manual", "Community text"]]);
    expect(await code(h.board.writeVersion(OWNER, post.id, { texts: { "nope": "x" }, expectedVersion: 2 }))).toBe("CONTENT_ACCOUNT_UNKNOWN");
    const off = await h.board.writeVersion(OWNER, post.id, { on: { "yt-community": false }, expectedVersion: 2 });
    expect(off.targets.find((target) => target.account === "yt-community")?.on).toBe(false);
    expect(await code(h.board.writeVersion(OWNER, post.id, { on: { "tg-main": false, "threads-main": false }, expectedVersion: 3 }))).toBe("CONTENT_BAD_INPUT");
  });

  it("goes out at one time: social networks are handed over, manual ones become due, the post is published when all are", async () => {
    const h = await harness();
    const { post } = await youtube3(h);
    await h.board.takeIntoWork(OWNER, post.id);
    await h.board.submit(OWNER, post.id, true);
    const at = h.clock.now + 3_600_000;
    await h.board.schedule(OWNER, post.id, at);
    const job = h.schedule.take(`post:${post.id}`);
    expect(job.dueAt).toBe(at - 60_000);
    h.clock.now = job.dueAt;
    await h.publisher.due(job);
    expect(h.social.scheduled.map((item) => [item.account, item.text])).toEqual([["tg-main", "Telegram text"], ["threads-main", "Threads text"]]);
    let current = (await h.board.postById(post.id))!;
    expect(current.targets.map((target) => target.state)).toEqual(["handed", "handed", "due"]);
    expect(current.publishState).toBe("due");
    expect(h.notices).toEqual([expect.stringContaining("вручну: YouTube")]);
    await h.board.markPublished(OWNER, post.id, "yt-community");
    expect((await h.board.postById(post.id))!.column).toBe("scheduled");
    for (const id of ["sp-1", "sp-2"]) h.social.outcomesById.set(id, { ...h.social.outcomesById.get(id)!, state: "published", url: `https://x/${id}` });
    await h.publisher.pollOutcomes();
    current = (await h.board.postById(post.id))!;
    expect(current.column).toBe("published");
    expect(current.targets.map((target) => target.url)).toEqual(["https://x/sp-1", "https://x/sp-2", null]);
  });

  it("returns to work from review or planning without a comment, clearing approvals and the time", async () => {
    const h = await harness();
    const { post } = await youtube3(h);
    await h.board.takeIntoWork(OWNER, post.id);
    await h.board.submit(OWNER, post.id, true);
    await h.board.schedule(OWNER, post.id, h.clock.now + 3_600_000);
    const back = await h.board.returnToWork(OWNER, post.id);
    expect(back).toMatchObject({ column: "work", at: null });
    expect(back.targets.every((target) => target.state === null)).toBe(true);
    expect(await h.board.currentApprovals(back)).toEqual([]);
    expect(h.schedule.jobs.has(`post:${post.id}`)).toBe(false);
  });

  it("sends a text-only network without the post's media; switching it is a version that clears approvals (FR-040–FR-042)", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    await h.board.setAccount(OWNER, youtube.id, "threads-main", { label: "Threads", network: "threads" });
    const idea = await h.board.addIdea(agent("beast"), { spaceId: youtube.id, title: "Podcast to reels" });
    const photo = await upload(h, OWNER, idea.id);
    const texts = { "tg-main": "Telegram text", "threads-main": "Threads text" };
    expect(await code(h.board.createDraft(agent("beast"), { ideaId: idea.id, texts, textOnly: { "nope": true } }))).toBe("CONTENT_BAD_INPUT");
    const post = await h.board.createDraft(agent("beast"), { ideaId: idea.id, texts, media: [{ materialId: photo.id }], textOnly: { "threads-main": true } });
    expect((await h.board.post(OWNER, post.id)).current).toMatchObject({ media: [{ materialId: photo.id }], textOnly: ["threads-main"] });
    expect((await h.views.post(post.id, OWNER)).nets.map((net) => [net.account, net.textOnly])).toEqual([["tg-main", false], ["threads-main", true]]);
    expect(await code(h.board.writeVersion(OWNER, post.id, { textOnly: { "threads-main": false }, expectedVersion: 1 }))).toBe("CONTENT_WRONG_COLUMN");
    await h.board.takeIntoWork(OWNER, post.id);
    const on = await h.board.writeVersion(OWNER, post.id, { textOnly: { "threads-main": false }, expectedVersion: 1 });
    expect(on.version).toBe(2);
    expect((await h.board.writeVersion(OWNER, post.id, { textOnly: { "threads-main": false }, expectedVersion: 2 })).version).toBe(2);
    await h.board.writeVersion(OWNER, post.id, { textOnly: { "threads-main": true }, expectedVersion: 2 });
    await h.board.submit(OWNER, post.id, true);
    const back = await h.board.writeVersion(agent("beast"), post.id, { textOnly: { "tg-main": true } });
    expect(back).toMatchObject({ column: "work", version: 4 });
    expect(await h.board.currentApprovals(back)).toEqual([]);
    await h.board.writeVersion(agent("beast"), post.id, { textOnly: { "tg-main": false } });
    await h.board.submit(OWNER, post.id, true);
    const at = h.clock.now + 3_600_000;
    await h.board.schedule(OWNER, post.id, at);
    const job = h.schedule.take(`post:${post.id}`);
    h.clock.now = job.dueAt;
    await h.publisher.due(job);
    expect(h.social.scheduled.map((item) => [item.account, item.media])).toEqual([["tg-main", 1], ["threads-main", 0]]);
  });

  it("upgrades posts of the first schema to one network each, keeping text, state and link", async () => {
    const db = await openEmbedded();
    await migrate(db, 1);
    await db.query("insert into spaces (id, name, kind, final_review, created_at) values ('s-1', 'YouTube', 'simple', true, 1)");
    await db.query("insert into ideas (id, space_id, title, author, created_at, updated_at) values ('i-1', 's-1', 'Idea', 'agent:beast', 1, 1)");
    await db.query(`insert into posts (id, space_id, idea_id, account, col, version, url, published_at, published_by, created_at, updated_at)
      values ('p-1', 's-1', 'i-1', 'tg-main', 'published', 2, 'https://t.me/1', 5, 'social', 1, 5)`);
    await db.query("insert into post_versions (post_id, n, text, author, created_at) values ('p-1', 1, 'First line\nmore', 'agent:beast', 1), ('p-1', 2, 'Second', 'agent:beast', 2)");
    await migrate(db);
    const [targets] = await db.query("select * from post_targets");
    expect(targets).toMatchObject({ post_id: "p-1", account: "tg-main", on: true, state: "published", url: "https://t.me/1", published_by: "social" });
    const versions = await db.query<{ texts: unknown }>("select texts from post_versions order by n");
    expect(versions.map((row) => row.texts)).toEqual([{ "tg-main": "First line\nmore" }, { "tg-main": "Second" }]);
    const media = await db.query<{ text_only: unknown }>("select text_only from post_versions order by n");
    expect(media.map((row) => row.text_only)).toEqual([[], []]); // every network keeps its media
    const [post] = await db.query<{ title: string }>("select title from posts");
    expect(post!.title).toBe("First line");
  });
});

describe("meme suggestions (FR-031, FR-032)", () => {
  it("keeps memes beside the post: no version, approvals stay, never in media until dragged in", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const { idea, post } = await draft(h, youtube.id, "tg-main", agent("beast"));
    const best = await upload(h, OWNER, idea.id, undefined, "best.jpg");
    const other = await upload(h, OWNER, idea.id, undefined, "other.jpg");
    await h.board.writeVersion(agent("beast"), post.id, { media: [{ materialId: best.id }] });
    const template = "https://imgflip.com/memegenerator/Drake-Hotline-Bling";
    const set = await h.board.setMemes(agent("beast"), post.id, [{ materialId: best.id }, { materialId: other.id, template }, { materialId: other.id, template }]);
    expect(set.version).toBe(2);
    expect(set.memes).toEqual([{ materialId: best.id }, { materialId: other.id, template }]);
    const view = await h.views.post(post.id, OWNER);
    expect(view.media.map((m) => m.id)).toEqual([best.id]);
    expect(view.memes.map((m) => [m.id, m.template, m.inMedia])).toEqual([[best.id, null, true], [other.id, template, false]]);

    await h.board.takeIntoWork(OWNER, post.id);
    await h.board.submit(OWNER, post.id, true);
    const approved = await h.board.setMemes(agent("beast"), post.id, []);
    expect(approved).toMatchObject({ column: "approved", version: 2, memes: [] });
    expect(await h.board.currentApprovals(approved)).toHaveLength(1);
  });

  it("takes only photos of the post's idea, in the agent's spaces, and not on a published post", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const { post } = await draft(h, youtube.id, "tg-main", agent("beast"));
    const { idea: otherIdea } = await draft(h, youtube.id, "tg-main", agent("beast"));
    const foreign = await upload(h, OWNER, otherIdea.id, undefined, "foreign.jpg");
    const clip = await upload(h, OWNER, post.ideaId, undefined, "clip.mp4");
    expect(await code(h.board.setMemes(agent("beast"), post.id, [{ materialId: foreign.id }]))).toBe("CONTENT_NOT_FOUND");
    expect(await code(h.board.setMemes(agent("beast"), post.id, [{ materialId: clip.id }]))).toBe("CONTENT_MEDIA_INVALID");
    expect(await code(h.board.setMemes(agent("smm"), post.id, []))).toBe("CONTENT_DENIED");
  });
});

describe("quick commands (FR-044–FR-048)", () => {
  const DEFAULTS = ["Адаптуй під інші соцмережі", "Додай необхідні посилання"];

  it("starts with the defaults, replaces one set at a time and keeps an emptied set empty", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    expect(youtube.commands).toEqual({ all: DEFAULTS, networks: {} });
    const linkedin = await h.board.setCommands(OWNER, youtube.id, { network: "LinkedIn", commands: [" Адаптуй під інші соцмережі ", "Адаптуй під інші соцмережі"] });
    expect(linkedin.commands).toEqual({ all: DEFAULTS, networks: { linkedin: ["Адаптуй під інші соцмережі"] } });
    const shared = await h.board.setCommands(OWNER, youtube.id, { commands: [] });
    expect(shared.commands).toEqual({ all: [], networks: { linkedin: ["Адаптуй під інші соцмережі"] } });
    const dropped = await h.board.setCommands(OWNER, youtube.id, { network: "linkedin", commands: [] });
    expect((await h.board.space(dropped.id)).commands).toEqual({ all: [], networks: {} });
    expect(await code(h.board.setCommands(OWNER, youtube.id, { commands: Array.from({ length: 13 }, (_, i) => `c${i}`) }))).toBe("CONTENT_BAD_INPUT");
    expect(await code(h.board.setCommands(OWNER, youtube.id, { commands: ["x".repeat(81)] }))).toBe("CONTENT_BAD_INPUT");
    expect(await code(h.board.setCommands(OWNER, youtube.id, { network: "Linked In", commands: ["x"] }))).toBe("CONTENT_BAD_INPUT");
  });

  it("people of the space change them; an agent only on a person's word", async () => {
    const h = await harness();
    const { youtube, vernadsky } = await twoSpaces(h);
    expect((await h.board.setCommands(SASHA, vernadsky.id, { commands: ["Коротше"] })).commands.all).toEqual(["Коротше"]);
    expect(await code(h.board.setCommands(SASHA, youtube.id, { commands: ["x"] }))).toBe("CONTENT_DENIED");
    expect(await code(h.board.setCommands(STRANGER, vernadsky.id, { commands: ["x"] }))).toBe("CONTENT_DENIED");
    expect(await code(h.board.setCommands(agent("smm"), vernadsky.id, { commands: ["x"] }))).toBe("CONTENT_OWNER_WORD_REQUIRED");
    expect(await code(h.board.setCommands(agent("beast", true), vernadsky.id, { commands: ["x"] }))).toBe("CONTENT_DENIED");
    expect((await h.board.setCommands(agent("beast", true), youtube.id, { commands: ["Хук"] })).commands.all).toEqual(["Хук"]);
    expect((await h.board.setCommands(answering("smm", SASHA), vernadsky.id, { commands: ["Від Саші"] })).commands.all).toEqual(["Від Саші"]);
    expect(await code(h.board.setCommands(answering("smm", STRANGER), vernadsky.id, { commands: ["x"] }))).toBe("CONTENT_DENIED");
  });

  it("moves posts to the planning queue workflow: simple spaces lose approval columns, team spaces lose final review", async () => {
    const db = await openEmbedded();
    await migrate(db, 6);
    await db.query(`insert into spaces (id, name, kind, final_review, created_at) values
      ('s-1', 'YouTube', 'simple', true, 1), ('s-2', 'Vernadsky', 'team', true, 1)`);
    await db.query("insert into members (space_id, email, name, added_at) values ('s-2', 'sasha@example.com', 'Sasha', 1)");
    await db.query("insert into ideas (id, space_id, title, author, created_at, updated_at) values ('i-1', 's-1', 'A', 'x', 1, 1), ('i-2', 's-2', 'B', 'x', 1, 1)");
    await db.query(`insert into posts (id, space_id, idea_id, col, created_at, updated_at) values
      ('p-1', 's-1', 'i-1', 'ready', 1, 1), ('p-2', 's-1', 'i-1', 'approved', 1, 1),
      ('p-3', 's-2', 'i-2', 'ready', 1, 1), ('p-4', 's-2', 'i-2', 'final', 1, 1)`);
    await migrate(db);
    const cols = await db.query<{ id: string; col: string }>("select id, col from posts order by id");
    expect(cols.map((row) => [row.id, row.col])).toEqual([["p-1", "work"], ["p-2", "approved"], ["p-3", "ready"], ["p-4", "approved"]]);
    const [member] = await db.query("select approver from members");
    expect(member!.approver).toBe(true); // a team member could approve before: kept as an approver
  });

  it("gives spaces from before the commands the defaults", async () => {
    const db = await openEmbedded();
    await migrate(db, 4);
    await db.query("insert into spaces (id, name, kind, final_review, created_at) values ('s-1', 'YouTube', 'simple', true, 1)");
    await migrate(db);
    const [row] = await db.query("select commands from spaces");
    expect(row!.commands).toBeNull();
    const h = await harness();
    await h.db.query("insert into spaces (id, name, kind, created_at) values ('s-old', 'Old', 'simple', 1)");
    expect((await h.board.space("s-old")).commands).toEqual({ all: DEFAULTS, networks: {} });
  });
});
