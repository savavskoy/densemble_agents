import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { copyMedia, inspectMedia, within } from "../../../../src/modules/social/core/media-files.js";
import { MemoryMediaStore } from "../../../../src/modules/social/media/memory.js";
import type { MediaItem } from "../../../../src/modules/social/model/types.js";
import { createHarness, FAKE_CAPS } from "../support/harness.js";

const linkCaps = { media: { ...FAKE_CAPS.media, photoMimeTypes: ["image/png"], needsPublicUrl: true } };
const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
const sched = (h: ReturnType<typeof createHarness>, text: string, minutes: number) =>
  h.invoke("social_schedule", { account: "main", post: { text }, at: h.inMinutes(minutes) }).then((r) => r.post.id as string);

describe("1. reschedule vs due publish", () => {
  it("a reschedule during media upload wins: nothing goes out at the old time", async () => {
    const h = createHarness({ mediaStore: { kind: "memory" }, behaviours: { main: { caps: linkCaps.media ? linkCaps : {} } } });
    h.writeFile("a.png", 10);
    const r = await h.invoke("social_schedule", { account: "main", post: { text: "x", media: [{ kind: "photo", path: "a.png" }] }, at: h.inMinutes(1) });
    const id = r.post.id as string;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const original = MemoryMediaStore.prototype.put;
    vi.spyOn(MemoryMediaStore.prototype, "put").mockImplementation(async function (this: MemoryMediaStore, ...args) { await gate; return original.apply(this, args); });
    h.clock.t += 61_000;
    const running = h.service.publish(id);
    await tick(5);
    expect((await h.invoke("social_reschedule", { id, at: h.inMinutes(30) })).ok).toBe(true);
    release();
    await running;
    expect(h.connectors.get("main")!.publishCalls).toHaveLength(0);
    expect(h.service.get(id)).toMatchObject({ state: "scheduled" });
    await h.schedule.advance(31 * 60_000);
    expect(h.connectors.get("main")!.publishCalls).toHaveLength(1);
  });

  it("an early or stale job re-arms for the real time instead of publishing", async () => {
    const h = createHarness();
    const id = await sched(h, "a", 30);
    h.schedule.at(id, h.clock.t + 1000, { postId: id }); // stale job
    await h.schedule.advance(2000);
    expect(h.connectors.get("main")?.publishCalls ?? []).toHaveLength(0);
    expect(h.schedule.jobs.get(id)!.dueAt).toBe(h.service.get(id)!.dueAt);
  });

  it("reschedule restores the old state and job when arming throws", async () => {
    const h = createHarness();
    const id = await sched(h, "a", 30);
    const before = h.service.get(id)!;
    const original = h.schedule.at.bind(h.schedule);
    h.schedule.at = () => { throw new Error("boom"); };
    expect(await h.invoke("social_reschedule", { id, at: h.inMinutes(60) })).toMatchObject({ ok: false, code: "SOCIAL_STORAGE_FAILED" });
    h.schedule.at = original;
    expect(h.service.get(id)).toMatchObject({ state: "scheduled", dueAt: before.dueAt, idem: before.idem });
    expect(h.schedule.jobs.get(id)!.dueAt).toBe(before.dueAt);
  });
});

describe("2. notices raised while starting are not lost", () => {
  it("missed and unknown notices are retried after start and delivered once", async () => {
    const h = createHarness();
    const a = await sched(h, "late", 5);
    h.clock.t += 3 * 3600_000;
    h.control.ready = false; // service not ready yet
    h.restart();
    await h.schedule.startup();
    expect(h.service.get(a)!.state).toBe("missed");
    expect(h.chat).toHaveLength(0);
    expect(h.schedule.jobs.has("notices")).toBe(true);
    h.control.ready = true;
    await h.schedule.advance(31_000);
    // One delivery, to the chat it was scheduled from; the coordinator gets no copy.
    expect(h.chat.filter((c) => c.text.includes("минув"))).toHaveLength(1);
    expect(h.notices).toHaveLength(0);
    await h.schedule.advance(600_000);
    expect(h.chat.filter((c) => c.text.includes("минув"))).toHaveLength(1);
  });

  it("a health problem is marked announced only when the notice was sent", async () => {
    const h = createHarness({ accounts: [{ id: "a", network: "ghost", displayName: "A", permittedAgents: [] }] });
    h.control.ready = false;
    await h.service.runHealth({ notify: true });
    expect(h.service.store.healthRows("a")[0]!.notifiedCode).toBeNull();
    h.control.ready = true;
    h.clock.t += 1000;
    await h.service.runHealth({ notify: true });
    expect(h.notices.filter((n) => n.key.startsWith("social-health"))).toHaveLength(1);
    expect(h.service.store.healthRows("a")[0]!.notifiedCode).toBe("SOCIAL_NETWORK_UNKNOWN");
  });

  it("without a coordinator one diagnostic is recorded and the notice stays pending", async () => {
    const h = createHarness();
    h.control.coordinator = false;
    h.chatRefuse();
    await sched(h, "a", 5);
    await sched(h, "b", 5);
    h.clock.t += 3 * 3600_000;
    h.restart();
    await h.schedule.startup();
    expect(h.diagnostics.filter((c) => c === "SOCIAL_NO_COORDINATOR")).toHaveLength(1);
    expect(h.service.store.pendingNotices().length).toBeGreaterThan(0);
    h.control.coordinator = true;
    h.service.flushNotices();
    expect(h.service.store.pendingNotices()).toHaveLength(0);
  });
});

describe("3. dedup keys", () => {
  it("rescheduling back to an earlier time, and a second missed, still notify", async () => {
    const h = createHarness();
    const id = await sched(h, "a", 30);
    const t1 = new Date(h.service.get(id)!.dueAt).toISOString();
    await h.invoke("social_reschedule", { id, at: h.inMinutes(60) });
    await h.invoke("social_reschedule", { id, at: t1 });
    expect(h.chat).toHaveLength(0); // rescheduling is quiet (spec 014 FR-008)
    for (let i = 0; i < 2; i += 1) {
      h.clock.t += 5 * 3600_000;
      h.restart();
      await h.schedule.startup();
      expect(h.service.get(id)!.state).toBe("missed");
      await h.invoke("social_reschedule", { id, at: h.inMinutes(5) });
    }
    expect(h.chat.filter((c) => c.text.includes("минув"))).toHaveLength(2);
  });
});

describe("4. preview path safety", () => {
  it("refuses a symlinked preview folder and writes nothing outside", async () => {
    const h = createHarness();
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    symlinkSync(outside, join(h.workspace, "social"));
    expect(await h.invoke("social_preview", { account: "main", post: { text: "a" } })).toMatchObject({ ok: false, code: "SOCIAL_PREVIEW_PATH_DENIED" });
    expect(existsSync(join(outside, "previews"))).toBe(false);
  });

  it("module callers may only use a directory inside the workspace; names are sanitised and URLs encoded", async () => {
    const h = createHarness();
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    await expect(h.service.preview("main", { text: "a", formats: [], links: [], media: [] }, h.workspace, false, outside)).rejects.toMatchObject({ code: "SOCIAL_PREVIEW_PATH_DENIED" });
    await expect(h.service.preview("main", { text: "a", formats: [], links: [], media: [] }, h.workspace, false, "../escape")).rejects.toMatchObject({ code: "SOCIAL_PREVIEW_PATH_DENIED" });
    h.writeFile("p.png", 5);
    const result = await h.service.preview("main", { text: "a", formats: [], links: [], media: [{ kind: "photo", path: "p.png" }] }, h.workspace, false, "out/dir", { name: "../../evil name" });
    expect(result.path).toMatch(/out\/dir\/_\.\._evil_name\.html$/);
    expect(readFileSync(result.path, "utf8")).toContain('src="_.._evil_name_files/1.png"');
    expect(existsSync(join(h.workspace, "evil_name.html"))).toBe(false);
  });
});

describe("5. connector timeouts", () => {
  it("a hung publish leaves the post publishing, tells the owner, never resends, records a late answer", async () => {
    let answer!: () => void;
    const h = createHarness({ timeouts: { publishMs: 20 }, behaviours: { main: { publish: () => new Promise((resolve) => { answer = () => resolve({ status: "published", remoteId: "late", url: "https://x.example/late" }); }) } } });
    const id = await sched(h, "hang", 1);
    await h.schedule.advance(61_000);
    expect(h.service.get(id)!.state).toBe("publishing");
    expect(h.chat.at(-1)!.text).toContain("не відповіла");
    h.restart();
    expect(h.service.get(id)).toMatchObject({ state: "outcome_unknown", code: "SOCIAL_INTERRUPTED" });
    expect(h.connectors.get("main")!.publishCalls).toHaveLength(1);
    answer();
  });

  it("a hung health check times out, is reported, and the periodic job is re-armed", async () => {
    const h = createHarness({ timeouts: { healthMs: 20 }, behaviours: { main: { health: () => new Promise(() => undefined) } } });
    await h.schedule.advance(61_000);
    expect(h.service.store.healthRows("main")[0]).toMatchObject({ state: "unavailable", code: "SOCIAL_HEALTH_TIMEOUT" });
    expect(h.schedule.jobs.has("health")).toBe(true);
  });
});

describe("6. permission hardening", () => {
  it("a non-owner call with the owner-local agent id is refused; a file named ..foo is not a false deny", async () => {
    const h = createHarness();
    h.writeFile("..foo.png", 5);
    const args = { account: "main", post: { text: "x", media: [{ kind: "photo", path: "..foo.png" }] }, at: h.inMinutes(5) };
    expect(await h.invoke("social_schedule", args, "owner-local", false)).toMatchObject({ ok: false, code: "SOCIAL_PERMISSION_DENIED" });
    expect(await h.invoke("social_accounts", {}, "owner-local", false)).toMatchObject({ ok: true, accounts: [] });
    expect(await h.invoke("social_schedule", args)).toMatchObject({ ok: true });
    expect(within("/a/b", "/a/b/..foo")).toBe(true);
    expect(within("/a/b", "/a/c")).toBe(false);
    expect(within("/a/b", "/a/b/../c")).toBe(false);
  });

  it("a file that changes between inspection and copy is refused", async () => {
    const h = createHarness();
    const file = h.writeFile("a.png", 8);
    const item: MediaItem = await inspectMedia({ kind: "photo", path: file }, h.workspace, false);
    writeFileSync(file, "different");
    await expect(copyMedia(item, h.dataPath, "p-x", 0)).rejects.toMatchObject({ code: "SOCIAL_MEDIA_COPY_FAILED" });
  });
});

describe("7. media copy cleanup", () => {
  it("deleted at terminal states, kept for missed and unknown until the owner decides", async () => {
    const h = createHarness({ behaviours: { main: { publish: async (p) => p.text === "unknown" ? { status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" } : p.text === "reject" ? { status: "rejected", code: "SOCIAL_PUBLISH_REJECTED" } : { status: "published", remoteId: "r" } } } });
    h.writeFile("a.png", 5);
    const make = async (text: string, minutes: number) => (await h.invoke("social_schedule", { account: "main", post: { text, media: [{ kind: "photo", path: "a.png" }] }, at: h.inMinutes(minutes) })).post.id as string;
    const dir = (id: string) => join(h.dataPath, "media", id);
    const ok = await make("ok", 1);
    const bad = await make("reject", 1);
    const unknown = await make("unknown", 1);
    const missed = await make("missed", 120);
    const cancelled = await make("cancel", 130);
    const missedDir = dir(missed);
    await h.invoke("social_cancel", { id: cancelled });
    await h.schedule.advance(61_000);
    await tick();
    expect(existsSync(dir(ok))).toBe(false);
    expect(existsSync(dir(bad))).toBe(false);
    expect(existsSync(dir(cancelled))).toBe(false);
    expect(existsSync(dir(unknown))).toBe(true);
    h.clock.t += 5 * 3600_000;
    h.restart();
    await h.schedule.startup();
    expect(h.service.get(missed)!.state).toBe("missed");
    expect(existsSync(missedDir)).toBe(true);
    await h.invoke("social_cancel", { id: missed });
    expect(existsSync(missedDir)).toBe(false);
    mkdirSync(join(h.workspace, "x"), { recursive: true });
  });
});
