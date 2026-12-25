import { describe, expect, it } from "vitest";
import { Views } from "../../../src/modules/content/core/views.js";
import { ContentError } from "../../../src/modules/content/model/reasons.js";
import { agent, harness, OWNER, twoSpaces, type Harness } from "./helpers.js";

const code = async (promise: Promise<unknown>): Promise<string> => {
  try { await promise; } catch (error) { if (error instanceof ContentError) return error.code; throw error; }
  return "OK";
};

const LINK = "Повний випуск тут: https://youtu.be/abc";

/** The YouTube space with Telegram and Instagram via social; social adds the first comment itself on Instagram only. */
async function feed(h: Harness, comments: Record<string, string> = { "ig-main": LINK, "tg-main": LINK }) {
  const { youtube, vernadsky } = await twoSpaces(h);
  await h.board.setAccount(OWNER, youtube.id, "ig-main", { label: "Instagram", network: "instagram" });
  h.social.accountList = [
    { id: "tg-main", network: "telegram", displayName: "Telegram", permittedAgents: [], firstComment: false },
    { id: "ig-main", network: "instagram", displayName: "Instagram", permittedAgents: [], firstComment: true },
  ];
  const idea = await h.board.addIdea(agent("beast"), { spaceId: youtube.id, title: "Episode 12" });
  const post = await h.board.createDraft(agent("beast"), { ideaId: idea.id, title: "Випуск 12",
    texts: { "tg-main": "Telegram text", "ig-main": "Instagram caption" }, firstComments: comments });
  return { youtube, vernadsky, idea, post };
}

/** Scheduled and handed to social: Telegram is sp-1, Instagram sp-2. */
async function handed(h: Harness, comments?: Record<string, string>) {
  const made = await feed(h, comments);
  await h.board.takeIntoWork(OWNER, made.post.id);
  await h.board.submit(OWNER, made.post.id, true);
  await h.board.schedule(OWNER, made.post.id, h.clock.now + 3_600_000);
  const job = h.schedule.take(`post:${made.post.id}`);
  h.clock.now = job.dueAt;
  await h.publisher.due(job);
  await h.deliver();
  h.sent.length = 0;
  return made;
}

async function out(h: Harness, id: string, comment: { state: "pending" | "sending" | "added" | "failed" | "unknown"; code: string | null } | null) {
  h.social.outcomesById.set(id, { ...h.social.outcomesById.get(id)!, state: "published", url: `https://x/${id}`, comment });
  await h.publisher.pollOutcomes();
  await h.deliver();
}

describe("first comment through social (spec 017 FR-014)", () => {
  it("passes the first comment only for a network that adds it itself, at check and at the post's time alike", async () => {
    const h = await harness();
    await handed(h);
    expect(h.social.checked.map((item) => [item.account, item.post.firstComment])).toEqual([["tg-main", undefined], ["ig-main", LINK]]);
    expect(h.social.scheduled.map((item) => [item.account, item.firstComment])).toEqual([["tg-main", undefined], ["ig-main", LINK]]);
  });

  it("passes no blank or missing comment", async () => {
    const h = await harness();
    await handed(h, { "tg-main": LINK });
    expect(h.social.scheduled.some((item) => item.firstComment !== undefined)).toBe(false);
  });

  it("an added comment publishes the post with no messages; the post waits while the comment is being added", async () => {
    const h = await harness();
    const { post, idea } = await handed(h, { "ig-main": LINK });
    await out(h, "sp-1", null);
    await out(h, "sp-2", { state: "pending", code: null });
    expect((await h.board.postById(post.id))!.targets.find((target) => target.account === "ig-main")?.state).toBe("handed");
    await out(h, "sp-2", { state: "sending", code: null });
    let current = (await h.board.postById(post.id))!;
    expect(current.column).toBe("scheduled");
    expect(current.targets.find((target) => target.account === "ig-main")?.state).toBe("handed");
    await out(h, "sp-2", { state: "added", code: null });
    current = (await h.board.postById(post.id))!;
    expect(current.column).toBe("published");
    expect(current.targets.map((target) => [target.account, target.state, target.comment])).toEqual([
      ["tg-main", "published", null], ["ig-main", "published", "added"]]);
    expect((await h.board.idea(OWNER, idea.id)).idea.state).toBe("done");
    expect(h.sent).toEqual([]);
  });

  it("a comment social could not add is owed, with two messages saying why, then the comment alone", async () => {
    const h = await harness();
    const { post } = await handed(h, { "ig-main": LINK });
    await out(h, "sp-1", null);
    await out(h, "sp-2", { state: "failed", code: "SOCIAL_PUBLISH_REJECTED" });
    const current = (await h.board.postById(post.id))!;
    expect(current.column).toBe("comment");
    expect(current.targets.find((target) => target.account === "ig-main")?.comment).toBe("owed");
    expect(h.sent).toEqual([
      { agent: "beast", key: `comment:${post.id}:ig-main:head`, text: "«Випуск 12» вийшов у Instagram: https://x/sp-2. " +
        "Перший коментар не вдалося додати автоматично (SOCIAL_PUBLISH_REJECTED). Додайте його — він наступним повідомленням." },
      { agent: "beast", key: `comment:${post.id}:ig-main:text`, text: LINK },
    ]);
    // Polling again sends nothing twice.
    await h.publisher.pollOutcomes();
    await h.deliver();
    expect(h.sent).toHaveLength(2);
    expect((await h.board.markComment(OWNER, post.id, "ig-main")).column).toBe("published");
  });

  it("an unknown comment outcome is owed too, with its code", async () => {
    const h = await harness();
    await handed(h, { "ig-main": LINK });
    await out(h, "sp-1", null);
    await out(h, "sp-2", { state: "unknown", code: "SOCIAL_INTERRUPTED" });
    expect(h.sent[0]!.text).toContain("Перший коментар не вдалося додати автоматично (SOCIAL_INTERRUPTED).");
  });

  it("a network that does not add comments keeps the manual path of spec 014", async () => {
    const h = await harness();
    const { post } = await handed(h, { "tg-main": LINK });
    await out(h, "sp-2", null);
    await out(h, "sp-1", null);
    expect((await h.board.postById(post.id))!.column).toBe("comment");
    expect(h.sent.map((item) => item.text)).toEqual([
      "«Випуск 12» вийшов у Telegram: https://x/sp-1. Додайте перший коментар — він наступним повідомленням.", LINK]);
  });

  it("refuses an Instagram comment over 2200 characters", async () => {
    const h = await harness();
    const { post } = await feed(h, {});
    expect(await code(h.board.writeVersion(agent("beast"), post.id, { firstComments: { "ig-main": "x".repeat(2_201) } })))
      .toBe("CONTENT_COMMENT_TOO_LONG");
    expect((await h.board.writeVersion(agent("beast"), post.id, { firstComments: { "ig-main": "x".repeat(2_200) } })).version).toBe(2);
  });

  it("tells the board page which networks add the comment themselves", async () => {
    const h = await harness();
    const { post } = await feed(h);
    const views = new Views(h.board, OWNER.email, "Owner", () => false,
      (account) => h.social.accountList.some((item) => item.id === account && item.firstComment));
    expect((await views.post(post.id, OWNER)).nets.map((net) => [net.account, net.commentAuto])).toEqual([
      ["tg-main", false], ["ig-main", true]]);
  });
});

describe("only the space's own networks (spec 017 FR-002, SC-001)", () => {
  it("a space without an Instagram account cannot propose or write a post for it", async () => {
    const h = await harness();
    const { youtube, vernadsky } = await feed(h);
    // Vernadsky has no Instagram account, even though social has one and YouTube uses it.
    expect(await code(h.board.addIdea(agent("smm"), { spaceId: vernadsky.id, title: "Reading room", proposed: [{ account: "ig-main", format: "post" }] })))
      .toBe("CONTENT_ACCOUNT_UNKNOWN");
    const idea = await h.board.addIdea(agent("smm"), { spaceId: vernadsky.id, title: "Reading room" });
    expect(await code(h.board.updateIdea(agent("smm"), idea.id, { proposed: [{ account: "ig-main", format: "post" }] }))).toBe("CONTENT_ACCOUNT_UNKNOWN");
    expect(await code(h.board.createDraft(agent("smm"), { ideaId: idea.id, title: "Зала", texts: { "ig-main": "caption" } })))
      .toBe("CONTENT_ACCOUNT_UNKNOWN");
    expect((await h.board.space(youtube.id)).accounts.map((item) => item.account)).toContain("ig-main");
  });
});
