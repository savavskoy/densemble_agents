import { describe, expect, it } from "vitest";
import { createApi } from "../../../../src/modules/social/index.js";
import { createHarness } from "../support/harness.js";

const commenting = { caps: { firstComment: { maxChars: 50 } } };

describe("first comment (spec 017 FR-008)", () => {
  it("is added once, right after the post, and shown in the post's outcome", async () => {
    const h = createHarness({ behaviours: { main: commenting } });
    const r = await h.invoke("social_schedule", { account: "main", post: { text: "post", firstComment: "  link: https://x.example  " }, at: h.inMinutes(1) });
    expect(r.ok).toBe(true);
    await h.schedule.advance(61_000);
    const connector = h.connectors.get("main")!;
    expect(connector.commentCalls).toEqual([{ remoteId: "r1", text: "link: https://x.example", key: expect.stringMatching(/:comment$/) }]);
    expect(h.service.get(r.post.id)!.comment).toEqual({ state: "added", id: "c1", code: null });
    expect(createApi(h.service).outcomes({ ids: [r.post.id] })[0]!.comment).toEqual({ state: "added", code: null });
    await h.service.publish(r.post.id);
    expect(connector.commentCalls).toHaveLength(1);
    expect(h.notices).toHaveLength(0);
  });

  it("a blank comment is none: nothing is sent and the outcome has no comment", async () => {
    const h = createHarness({ behaviours: { main: commenting } });
    const r = await h.invoke("social_schedule", { account: "main", post: { text: "post", firstComment: "   " }, at: h.inMinutes(1) });
    await h.schedule.advance(61_000);
    expect(h.connectors.get("main")!.commentCalls).toHaveLength(0);
    expect(h.service.get(r.post.id)!.comment).toBeNull();
  });

  it("is refused at the check on a network that does not add it, and when too long", async () => {
    const plain = createHarness();
    expect(await plain.invoke("social_schedule", { account: "main", post: { text: "post", firstComment: "hi" }, at: plain.inMinutes(1) }))
      .toMatchObject({ ok: false, code: "SOCIAL_POST_INVALID" });
    const check = await plain.service.check("main", { text: "post", formats: [], links: [], media: [], firstComment: "hi" }, plain.workspace);
    expect(check.violations.map((item) => item.code)).toEqual(["SOCIAL_FIRST_COMMENT_UNSUPPORTED"]);
    const h = createHarness({ behaviours: { main: commenting } });
    const long = await h.service.check("main", { text: "post", formats: [], links: [], media: [], firstComment: "x".repeat(51) }, h.workspace);
    expect(long.violations).toMatchObject([{ code: "SOCIAL_FIRST_COMMENT_TOO_LONG", detail: "51/50" }]);
  });

  it("a refused comment fails with its code and the owner gets the text to paste; the post stays published", async () => {
    const h = createHarness({ behaviours: { main: { ...commenting, comment: async () => ({ status: "rejected", code: "SOCIAL_PUBLISH_REJECTED" }) } } });
    const r = await h.invoke("social_schedule", { account: "main", post: { text: "post", firstComment: "paste me" }, at: h.inMinutes(1) });
    await h.schedule.advance(61_000);
    expect(h.service.get(r.post.id)).toMatchObject({ state: "published", comment: { state: "failed", code: "SOCIAL_PUBLISH_REJECTED" } });
    expect(h.chat.map((item) => item.text).join("\n")).toContain("paste me");
  });

  it("an unanswered comment is unknown and never retried", async () => {
    const h = createHarness({ behaviours: { main: { ...commenting, comment: async () => { throw new Error("socket"); } } } });
    const r = await h.invoke("social_schedule", { account: "main", post: { text: "post", firstComment: "c" }, at: h.inMinutes(1) });
    await h.schedule.advance(61_000);
    expect(h.service.get(r.post.id)!.comment).toMatchObject({ state: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" });
    h.restart();
    expect(h.connectors.get("main")!.commentCalls).toHaveLength(1);
  });

  it("a restart while the comment is being sent makes it unknown, never sent again", async () => {
    const h = createHarness({ behaviours: { main: { ...commenting, comment: () => new Promise(() => undefined) } } });
    const r = await h.invoke("social_schedule", { account: "main", post: { text: "post", firstComment: "c" }, at: h.inMinutes(1) });
    h.clock.t += 61_000;
    void h.service.publish(r.post.id);
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(h.service.get(r.post.id)!.comment?.state).toBe("sending");
    const fresh = h.restart();
    expect(fresh.get(r.post.id)!.comment).toMatchObject({ state: "unknown", code: "SOCIAL_INTERRUPTED" });
    await fresh.publish(r.post.id);
    expect(h.connectors.get("main")!.commentCalls).toHaveLength(1);
  });

  it("module posts are quiet; the public API tells modules which accounts add the comment", async () => {
    const h = createHarness({ behaviours: { main: { ...commenting, comment: async () => ({ status: "rejected", code: "SOCIAL_PUBLISH_REJECTED" }) } } });
    const api = createApi(h.service);
    expect(api.accounts()[0]!.firstComment).toBe(true);
    const scheduled = await api.schedule({ account: "main", post: { text: "post", formats: [], links: [], media: [], firstComment: "c" },
      at: h.clock.t + 60_000, by: "content", workspace: h.workspace });
    await h.schedule.advance(61_000);
    expect(api.outcomes({ ids: [scheduled.id] })[0]!.comment).toEqual({ state: "failed", code: "SOCIAL_PUBLISH_REJECTED" });
    expect([...h.notices, ...h.chat]).toHaveLength(0);
    expect(createApi(createHarness().service).accounts()[0]!.firstComment).toBe(false);
  });

  it("the first comment is part of the duplicate key, while posts without one keep their old key", async () => {
    const h = createHarness({ behaviours: { main: commenting } });
    const at = h.inMinutes(5);
    const a = await h.invoke("social_schedule", { account: "main", post: { text: "same" }, at });
    const b = await h.invoke("social_schedule", { account: "main", post: { text: "same", firstComment: "c" }, at });
    expect(b.post.id).not.toBe(a.post.id);
  });
});

describe("first comment after a stop between the post and its comment", () => {
  it("is never sent late: it fails with SOCIAL_INTERRUPTED and the owner gets the text", async () => {
    const h = createHarness({ behaviours: { main: commenting } });
    const r = await h.invoke("social_schedule", { account: "main", post: { text: "post", firstComment: "paste me" }, at: h.inMinutes(1) });
    // As if the process stopped right after the post went out: published, comment never attempted.
    h.service.store.transition(r.post.id, ["scheduled"], "published", h.clock.t, { remoteId: "r9" });
    h.schedule.jobs.delete(r.post.id);
    const fresh = h.restart();
    expect(fresh.get(r.post.id)!.comment).toMatchObject({ state: "failed", code: "SOCIAL_INTERRUPTED" });
    expect(h.connectors.get("main")?.commentCalls ?? []).toHaveLength(0);
    expect(h.chat.map((item) => item.text).join("\n")).toContain("paste me");
  });
});

describe("first comment in the public outcome", () => {
  it("is pending from scheduling on, so a module knows social was given one", async () => {
    const h = createHarness({ behaviours: { main: { ...commenting, publish: () => new Promise(() => undefined) } } });
    const api = createApi(h.service);
    const withComment = await api.schedule({ account: "main", post: { text: "a", formats: [], links: [], media: [], firstComment: "c" },
      at: h.clock.t + 60_000, by: "content", workspace: h.workspace });
    const without = await api.schedule({ account: "main", post: { text: "b", formats: [], links: [], media: [] },
      at: h.clock.t + 60_000, by: "content", workspace: h.workspace });
    expect(api.outcomes({ ids: [withComment.id, without.id] }).map((item) => item.comment)).toEqual([{ state: "pending", code: null }, null]);
  });
});
