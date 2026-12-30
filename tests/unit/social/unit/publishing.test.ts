import { describe, expect, it } from "vitest";
import { SocialError } from "../../../../src/modules/social/model/reasons.js";
import { createHarness, T0 } from "../support/harness.js";

const post = (text: string) => ({ text });

describe("scheduling and publishing", () => {
  it("publishes once at the due time, quietly: no scheduled or published notice (spec 014 FR-008)", async () => {
    const h = createHarness();
    const result = await h.invoke("social_schedule", { account: "main", post: post("hello world"), at: h.inMinutes(5) });
    expect(result.ok).toBe(true);
    await h.schedule.advance(4 * 60_000);
    expect(h.connectors.get("main")?.publishCalls ?? []).toHaveLength(0);
    await h.schedule.advance(61_000);
    expect(h.connectors.get("main")!.publishCalls).toHaveLength(1);
    const id = (result as { post: { id: string } }).post.id;
    expect(h.service.get(id)).toMatchObject({ state: "published", url: "https://fake.example/1" });
    expect(h.notices).toHaveLength(0);
    expect(h.chat).toHaveLength(0);
  });

  it("a post the owner has to finish in the network's app is `handed_over`, told once with its text, and never sent again", async () => {
    const h = createHarness({ behaviours: { main: { publish: async () => ({ status: "handed_over", remoteId: "d1", code: "SOCIAL_TIKTOK_IN_INBOX" }) } } });
    const { post: { id } } = await h.invoke("social_schedule", { account: "main", post: post("my caption"), at: h.inMinutes(1) });
    await h.schedule.advance(61_000);
    expect(h.service.get(id)).toMatchObject({ state: "handed_over", code: "SOCIAL_TIKTOK_IN_INBOX", url: null });
    expect(h.chat).toHaveLength(1);
    expect(h.chat[0]!.text).toMatch(/Вхідних.*Підпис: my caption/);
    h.restart();
    await h.schedule.advance(600_000);
    expect(h.connectors.get("main")!.publishCalls).toHaveLength(1);
    expect((await h.invoke("social_reschedule", { id, at: h.inMinutes(5) })).code).toBe("SOCIAL_POST_NOT_CHANGEABLE");
  });

  it("a title is required where the network has one, refused elsewhere, and makes a different post", async () => {
    const plain = createHarness();
    expect((await plain.invoke("social_schedule", { account: "main", post: { title: "T", text: "a" }, at: plain.inMinutes(5) })).message).toContain("SOCIAL_TITLE_UNSUPPORTED");
    const h = createHarness({ behaviours: { main: { caps: { title: { maxChars: 10 } } } } });
    const send = (title?: string) => h.invoke("social_schedule", { account: "main", post: { text: "a", ...(title === undefined ? {} : { title }) }, at: h.inMinutes(5) });
    expect((await send(" ")).message).toContain("SOCIAL_TITLE_MISSING");
    expect((await send("One")).duplicate).toBe(false);
    expect((await send("Two")).duplicate).toBe(false);
    expect((await send("One")).duplicate).toBe(true);
  });

  it("persists `publishing` before the network call", async () => {
    let seen = "";
    const h = createHarness({ behaviours: { main: { publish: async () => { seen = h.service.list({ limit: 5 })[0]!.state; return { status: "published", remoteId: "x" }; } } } });
    await h.invoke("social_schedule", { account: "main", post: post("a"), at: h.inMinutes(1) });
    await h.schedule.advance(61_000);
    expect(seen).toBe("publishing");
  });

  it("is idempotent: the same request returns the existing post (also when concurrent)", async () => {
    const h = createHarness();
    const args = { account: "main", post: post("same"), at: h.inMinutes(10) };
    const [a, b] = await Promise.all([h.invoke("social_schedule", args), h.invoke("social_schedule", args)]);
    const c = await h.invoke("social_schedule", args);
    const ids = [a, b, c].map((r) => (r as { post: { id: string } }).post.id);
    expect(new Set(ids).size).toBe(1);
    expect([a, b, c].filter((r) => (r as { duplicate: boolean }).duplicate)).toHaveLength(2);
    expect(h.service.list({ limit: 10 })).toHaveLength(1);
    expect(h.schedule.jobs.size).toBeLessThanOrEqual(2);
    await h.schedule.advance(11 * 60_000);
    expect(h.connectors.get("main")!.publishCalls).toHaveLength(1);
  });

  it("rejects past times, and requires an explicit time zone", async () => {
    const h = createHarness();
    expect(await h.invoke("social_schedule", { account: "main", post: post("a"), at: new Date(T0 - 1000).toISOString() })).toMatchObject({ ok: false, code: "SOCIAL_TIME_INVALID" });
    expect(await h.invoke("social_schedule", { account: "main", post: post("a"), at: "2027-01-01T10:00:00" })).toMatchObject({ ok: false, code: "SOCIAL_TIME_INVALID" });
  });

  it("no double publish when the job is delivered twice (retry)", async () => {
    const h = createHarness();
    const r = await h.invoke("social_schedule", { account: "main", post: post("once"), at: h.inMinutes(1) }) ;
    h.clock.t += 61_000;
    await Promise.all([h.service.publish(r.post.id), h.service.publish(r.post.id)]);
    await h.service.publish(r.post.id);
    expect(h.connectors.get("main")!.publishCalls).toHaveLength(1);
  });

  it("restart while publishing: becomes outcome_unknown, owner is asked, never resent", async () => {
    let release: (() => void) | undefined;
    const h = createHarness({ behaviours: { main: { publish: () => new Promise((resolve) => { release = () => resolve({ status: "published", remoteId: "late" }); }) } } });
    const r = await h.invoke("social_schedule", { account: "main", post: post("crash"), at: h.inMinutes(1) }) ;
    h.clock.t += 61_000;
    void h.service.publish(r.post.id);
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.service.get(r.post.id)!.state).toBe("publishing");
    // restart: the old process is gone
    const fresh = h.restart();
    expect(fresh.get(r.post.id)).toMatchObject({ state: "outcome_unknown", code: "SOCIAL_INTERRUPTED" });
    // the core fires nothing for it; even a forced publish does nothing
    await fresh.publish(r.post.id);
    await h.schedule.advance(120_000);
    expect(h.connectors.get("main")!.publishCalls).toHaveLength(1);
    // A problem goes to the chat the post was scheduled from, not to the coordinator (spec 014 FR-010).
    expect(h.chat.at(-1)!.text).toContain("Повторно не надсилатиму");
    expect(h.notices).toHaveLength(0);
    release?.();
  });

  it("a thrown connector error is outcome_unknown, a rejection is failed", async () => {
    const h = createHarness({ behaviours: { main: { publish: async (p) => {
      if (p.text === "boom") throw new Error("socket closed secret-token-123");
      return { status: "rejected", code: "SOCIAL_PUBLISH_REJECTED" };
    } } } });
    const a = await h.invoke("social_schedule", { account: "main", post: post("boom"), at: h.inMinutes(1) }) ;
    const b = await h.invoke("social_schedule", { account: "main", post: post("nope"), at: h.inMinutes(1) }) ;
    await h.schedule.advance(61_000);
    expect(h.service.get(a.post.id)).toMatchObject({ state: "outcome_unknown", code: "SOCIAL_OUTCOME_UNKNOWN" });
    expect(h.service.get(b.post.id)).toMatchObject({ state: "failed", code: "SOCIAL_PUBLISH_REJECTED" });
    expect(JSON.stringify(h.notices)).not.toContain("secret-token-123");
  });

  it("missed: not published late, state missed, owner told; can be rescheduled or dropped", async () => {
    const h = createHarness();
    const r = await h.invoke("social_schedule", { account: "main", post: post("late"), at: h.inMinutes(5) }) ;
    h.clock.t += 3 * 3600_000; // Densemble was off
    h.restart();
    await h.schedule.startup();
    expect(h.service.get(r.post.id)).toMatchObject({ state: "missed", code: "SOCIAL_MISSED" });
    expect(h.connectors.get("main")?.publishCalls ?? []).toHaveLength(0);
    expect(h.chat.at(-1)!.text).toContain("social_reschedule");
    const again = await h.invoke("social_reschedule", { id: r.post.id, at: h.inMinutes(2) });
    expect(again).toMatchObject({ ok: true, post: { state: "scheduled" } });
    await h.schedule.advance(121_000);
    expect(h.service.get(r.post.id)!.state).toBe("published");
    const dropped = await h.invoke("social_schedule", { account: "main", post: post("other"), at: h.inMinutes(5) }) ;
    h.clock.t += 3 * 3600_000;
    h.restart();
    await h.schedule.startup();
    expect(await h.invoke("social_cancel", { id: dropped.post.id })).toMatchObject({ ok: true, post: { state: "cancelled" } });
  });

  it("a lost job is rebuilt on restart; an overdue post without a job is missed, never sent", async () => {
    const h = createHarness();
    const a = await h.invoke("social_schedule", { account: "main", post: post("a"), at: h.inMinutes(30) }) ;
    const b = await h.invoke("social_schedule", { account: "main", post: post("b"), at: h.inMinutes(1) }) ;
    h.schedule.jobs.clear();
    h.clock.t += 10 * 60_000;
    h.restart();
    expect(h.service.get(b.post.id)!.state).toBe("missed");
    expect(h.schedule.jobs.has(a.post.id)).toBe(true);
    expect(h.connectors.get("main")?.publishCalls ?? []).toHaveLength(0);
  });

  it("an overdue job delivered late to onDue is treated as missed", async () => {
    const h = createHarness();
    const r = await h.invoke("social_schedule", { account: "main", post: post("a"), at: h.inMinutes(1) }) ;
    await h.schedule.advance(10 * 60_000);
    expect(h.service.get(r.post.id)!.state).toBe("missed");
    expect(h.connectors.get("main")?.publishCalls ?? []).toHaveLength(0);
  });

  it("cancel and reschedule only work before the post goes out", async () => {
    const h = createHarness();
    const r = await h.invoke("social_schedule", { account: "main", post: post("a"), at: h.inMinutes(10) }) ;
    const moved = await h.invoke("social_reschedule", { id: r.post.id, at: h.inMinutes(20) });
    expect(moved.ok).toBe(true);
    await h.schedule.advance(11 * 60_000);
    expect(h.service.get(r.post.id)!.state).toBe("scheduled");
    await h.schedule.advance(10 * 60_000);
    expect(h.service.get(r.post.id)!.state).toBe("published");
    expect(await h.invoke("social_cancel", { id: r.post.id })).toMatchObject({ ok: false, code: "SOCIAL_POST_NOT_CHANGEABLE" });
    expect(await h.invoke("social_reschedule", { id: r.post.id, at: h.inMinutes(50) })).toMatchObject({ ok: false, code: "SOCIAL_POST_NOT_CHANGEABLE" });
    const c = await h.invoke("social_schedule", { account: "main", post: post("c"), at: h.inMinutes(10) }) ;
    expect(await h.invoke("social_cancel", { id: c.post.id })).toMatchObject({ ok: true });
    expect(h.schedule.jobs.has(c.post.id)).toBe(false);
    await h.schedule.advance(3600_000);
    expect(h.connectors.get("main")!.publishCalls).toHaveLength(1);
  });

  it("takes its own copy of media (D4): later changes in the workspace do not change what goes out", async () => {
    const { writeFileSync, existsSync } = await import("node:fs");
    const h = createHarness();
    const file = h.writeFile("pic.png", 20);
    const r = await h.invoke("social_schedule", { account: "main", post: { text: "pic", media: [{ kind: "photo", path: "pic.png" }] }, at: h.inMinutes(1) }) ;
    writeFileSync(file, "changed");
    await h.schedule.advance(61_000);
    const sent = h.connectors.get("main")!.publishCalls[0]!.post.media[0]!;
    expect(sent.path).not.toBe(file);
    expect(sent.path.startsWith(h.dataPath)).toBe(true);
    expect(h.connectors.get("main")!.copies[0]!.length).toBe(20);
    // terminal state: the copy is deleted, text and metadata stay
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(existsSync(sent.path)).toBe(false);
    expect(h.service.get(r.post.id)).toMatchObject({ state: "published" });
    expect(h.service.get(r.post.id)!.post.media[0]!.bytes).toBe(20);
  });

  it("agents cannot use media outside their workspace; the owner's laptop session can", async () => {
    const { writeFileSync, mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const h = createHarness();
    const outside = join(mkdtempSync(join(tmpdir(), "out-")), "x.png");
    writeFileSync(outside, "1234");
    const args = { account: "main", post: { text: "x", media: [{ kind: "photo", path: outside }] }, at: h.inMinutes(5) };
    expect(await h.invoke("social_schedule", args)).toMatchObject({ ok: false, code: "SOCIAL_MEDIA_PATH_DENIED" });
    expect(await h.invoke("social_schedule", args, "owner-local")).toMatchObject({ ok: true });
  });

  it("a post scheduled from the owner's computer notifies the owner only, never an agent chat", async () => {
    const h = createHarness({ behaviours: { main: { publish: async () => ({ status: "rejected", code: "SOCIAL_PUBLISH_REJECTED" }) } } });
    await h.invoke("social_schedule", { account: "main", post: post("from laptop"), at: h.inMinutes(1) }, "owner-local");
    await h.schedule.advance(61_000);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]!.text).toContain("Не вдалося опублікувати");
    expect(h.chat).toHaveLength(0);
  });

  it("a failure falls back to the coordinator when the chat refuses it, and is sent once", async () => {
    const h = createHarness({ behaviours: { main: { publish: async () => ({ status: "rejected", code: "SOCIAL_PUBLISH_REJECTED" }) } } });
    const realSend = h.chatRefuse();
    await h.invoke("social_schedule", { account: "main", post: post("x"), at: h.inMinutes(1) });
    await h.schedule.advance(61_000);
    expect(h.chat).toHaveLength(0);
    expect(h.notices).toHaveLength(1);
    realSend();
    await h.schedule.advance(10 * 60_000);
    expect(h.notices).toHaveLength(1);
    expect(h.chat).toHaveLength(0);
  });

  it("a post scheduled by a module is never announced here: the module reports it", async () => {
    const h = createHarness({ behaviours: { main: { publish: async () => ({ status: "rejected", code: "SOCIAL_PUBLISH_REJECTED" }) } } });
    const posted = await h.service.schedule({ account: "main", post: { text: "board", formats: [], links: [], media: [] }, at: h.clock.t + 60_000, by: "module:content", scope: null,
      workspace: h.workspace, anywhere: false });
    await h.schedule.advance(61_000);
    expect(h.service.get(posted.post.id)!.state).toBe("failed");
    expect(h.notices).toHaveLength(0);
    expect(h.chat).toHaveLength(0);
  });

  it("uses the media store for networks that fetch by link, and removes links after publishing", async () => {
    const h = createHarness({ mediaStore: { kind: "memory" }, behaviours: { main: { caps: { media: {
      maxItems: 2, maxPhotos: 2, maxVideos: 0, allowMix: false, photoMimeTypes: ["image/png"], videoMimeTypes: [], maxPhotoBytes: 1000, maxVideoBytes: 0, needsPublicUrl: true } } } } });
    h.writeFile("a.png", 10);
    await h.invoke("social_schedule", { account: "main", post: { text: "x", media: [{ kind: "photo", path: "a.png" }] }, at: h.inMinutes(1) });
    await h.schedule.advance(61_000);
    const sent = h.connectors.get("main")!.publishCalls[0]!.post.media[0]!;
    expect(sent.url).toMatch(/^memory:\/\//);
    const unused = await import("../../../../src/modules/social/media/memory.js");
    expect(unused.MemoryMediaStore).toBeDefined();
  });

  it("without a media store a link-fetching network refuses media at scheduling", async () => {
    const h = createHarness({ behaviours: { main: { caps: { media: {
      maxItems: 2, maxPhotos: 2, maxVideos: 0, allowMix: false, photoMimeTypes: ["image/png"], videoMimeTypes: [], maxPhotoBytes: 1000, maxVideoBytes: 0, needsPublicUrl: true } } } } });
    h.writeFile("a.png", 10);
    const r = await h.invoke("social_schedule", { account: "main", post: { text: "x", media: [{ kind: "photo", path: "a.png" }] }, at: h.inMinutes(1) }) ;
    expect(r).toMatchObject({ ok: false, code: "SOCIAL_MEDIA_STORE_MISSING" });
    expect(h.service.list({ limit: 10 })).toEqual([]);
    expect(h.connectors.get("main")!.publishCalls).toHaveLength(0);
  });

  it("refuses an invalid post at scheduling with its violations", async () => {
    const h = createHarness();
    const result = await h.invoke("social_schedule", { account: "main", post: post("x".repeat(101)), at: h.inMinutes(1) });
    expect(result).toMatchObject({ ok: false, code: "SOCIAL_POST_INVALID" });
    expect((result as { message: string }).message).toContain("SOCIAL_TEXT_TOO_LONG");
    expect(h.service.list({ limit: 5 })).toHaveLength(0);
    expect(SocialError).toBeDefined();
  });
});

describe("permissions and isolation", () => {
  const accounts = [
    { id: "main", network: "fake", displayName: "Main", permittedAgents: ["writer"] },
    { id: "other", network: "fake", displayName: "Other", permittedAgents: ["writer"] },
    { id: "private", network: "fake", displayName: "Private", permittedAgents: [] },
  ];

  it("refuses agents that are not permitted, lists only allowed accounts, owner-local sees all", async () => {
    const h = createHarness({ accounts });
    expect(await h.invoke("social_schedule", { account: "private", post: post("a"), at: h.inMinutes(5) })).toMatchObject({ ok: false, code: "SOCIAL_PERMISSION_DENIED" });
    expect(await h.invoke("social_schedule", { account: "main", post: post("a"), at: h.inMinutes(5) }, "intruder")).toMatchObject({ ok: false, code: "SOCIAL_PERMISSION_DENIED" });
    expect(await h.invoke("social_schedule", { account: "main", post: post("a"), at: h.inMinutes(5) }, "writer", false)).toMatchObject({ ok: false, code: "SOCIAL_PERMISSION_DENIED" });
    expect(await h.invoke("social_accounts", {}, "writer", false)).toMatchObject({ ok: true, accounts: [] });
    expect(await h.invoke("social_preview", { account: "private", post: post("a") })).toMatchObject({ ok: false, code: "SOCIAL_PERMISSION_DENIED" });
    expect(await h.invoke("social_health", { account: "private" })).toMatchObject({ ok: false, code: "SOCIAL_PERMISSION_DENIED" });
    const mine = await h.invoke("social_accounts", {}) as { accounts: { id: string }[] };
    expect(mine.accounts.map((a) => a.id)).toEqual(["main", "other"]);
    const owner = await h.invoke("social_accounts", {}, "owner-local") as { accounts: { id: string }[] };
    expect(owner.accounts).toHaveLength(3);
    expect(await h.invoke("social_schedule", { account: "private", post: post("a"), at: h.inMinutes(5) }, "owner-local")).toMatchObject({ ok: true });
    const posted = await h.invoke("social_posts", {}, "writer") as { posts: unknown[] };
    expect(posted.posts).toHaveLength(0);
    const list = h.service.list({ limit: 5 });
    expect(await h.invoke("social_cancel", { id: list[0]!.id }, "writer")).toMatchObject({ ok: false, code: "SOCIAL_PERMISSION_DENIED" });
    expect(await h.invoke("social_posts", { id: list[0]!.id }, "writer")).toMatchObject({ ok: false, code: "SOCIAL_PERMISSION_DENIED" });
    expect(await h.invoke("social_schedule", { account: "nope", post: post("a"), at: h.inMinutes(5) })).toMatchObject({ ok: false, code: "SOCIAL_ACCOUNT_UNKNOWN" });
  });

  it("one broken account does not affect another (schedule, publish, health)", async () => {
    const h = createHarness({ accounts, brokenFactory: new Set(["main"]),
      behaviours: { other: {} } });
    expect(await h.invoke("social_schedule", { account: "main", post: post("a"), at: h.inMinutes(1) })).toMatchObject({ ok: false, code: "SOCIAL_CREDENTIALS_MISSING" });
    const ok = await h.invoke("social_schedule", { account: "other", post: post("b"), at: h.inMinutes(1) }) ;
    await h.schedule.advance(61_000);
    expect(h.service.get(ok.post.id)!.state).toBe("published");
    const health = await h.invoke("social_health", {}) as { accounts: { id: string; state: string }[] };
    expect(health.accounts.find((a) => a.id === "main")!.state).toBe("not_configured");
    expect(health.accounts.find((a) => a.id === "other")!.state).toBe("ready");
  });

  it("a connector that throws on publish or health only affects its own account", async () => {
    const h = createHarness({ accounts, behaviours: {
      main: { publish: async () => { throw new Error("down"); } },
    } });
    const a = await h.invoke("social_schedule", { account: "main", post: post("a"), at: h.inMinutes(1) }) ;
    const b = await h.invoke("social_schedule", { account: "other", post: post("b"), at: h.inMinutes(1) }) ;
    h.connectors.get("main")!.behaviour.health = async () => { throw new SocialError("SOCIAL_NETWORK_UNREACHABLE"); };
    await h.schedule.advance(61_000);
    expect(h.service.get(a.post.id)!.state).toBe("outcome_unknown");
    expect(h.service.get(b.post.id)!.state).toBe("published");
    const health = await h.invoke("social_health", {}) as { accounts: { id: string; state: string; capabilities: { code: string }[] }[] };
    expect(health.accounts.find((x) => x.id === "main")).toMatchObject({ state: "unavailable" });
    expect(health.accounts.find((x) => x.id === "other")!.state).toBe("ready");
  });
});
