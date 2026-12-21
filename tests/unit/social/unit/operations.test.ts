import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ScheduledOperations } from "../../../../src/modules/social/core/operations.js";
import { fileFloodStore } from "../../../../src/modules/social/connectors/builtin.js";
import { FakeClock, FakeSchedule } from "../support/harness.js";

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("core-backed connector timing", () => {
  it("does not block the scheduler while a publication waits for media processing", async () => {
    const clock = new FakeClock();
    const core = new FakeSchedule(clock);
    const operations = new ScheduledOperations(core, () => undefined, clock.now);
    const events: string[] = [];
    operations.schedule.onDue(async () => {
      events.push("start");
      await operations.waitUntil(clock.t + 5000);
      events.push("finished");
    });
    operations.schedule.at("post", clock.t, {});
    await core.poll();
    await settle();
    expect(events).toEqual(["start"]);
    expect(operations.schedule.list()).toEqual([]);
    await core.advance(15_000);
    await settle();
    expect(events).toEqual(["start", "finished"]);
    await operations.stop();
  });

  it("cancels deadlines and rejects pending waits on shutdown without leaving jobs", async () => {
    const clock = new FakeClock();
    const core = new FakeSchedule(clock);
    const operations = new ScheduledOperations(core, () => undefined, clock.now);
    operations.schedule.onDue(() => undefined);
    operations.schedule.onMissed(() => undefined);
    const removed = operations.deadline(60_000);
    removed.cancel();
    removed.cancel();
    const live = operations.deadline(60_000);
    const wait = operations.waitUntil(clock.t + 60_000);
    const rejection = expect(wait).rejects.toMatchObject({ code: "SOCIAL_INTERRUPTED" });
    await operations.stop();
    await rejection;
    expect(live.signal.aborted).toBe(true);
    expect(removed.signal.aborted).toBe(false);
    expect(core.list()).toEqual([]);
  });

  it("fires independent deadlines on core ticks and discards orphaned waits on restart", async () => {
    const clock = new FakeClock();
    const core = new FakeSchedule(clock);
    core.at("io:old-process", clock.t + 60_000, {});
    core.at("post", clock.t + 120_000, {});
    const operations = new ScheduledOperations(core, () => undefined, clock.now);
    operations.schedule.onDue(() => undefined);
    expect(core.list().map((job) => job.key)).toEqual(["post"]);
    const timeout = operations.deadline(1000);
    await core.advance(15_000);
    expect(timeout.signal.aborted).toBe(true);
    timeout.cancel();
    expect(core.list().map((job) => job.key)).toEqual(["post"]);
    await operations.stop();
  });

  it("fails closed when Telegram flood persistence is corrupt or unwritable", () => {
    const root = mkdtempSync(join(tmpdir(), "social-flood-test-"));
    try {
      const path = join(root, "flood.json");
      const store = fileFloodStore(path);
      expect(store.get("channel")).toBeUndefined();
      store.set("channel", 123_000);
      expect(fileFloodStore(path).get("channel")).toBe(123_000);
      writeFileSync(path, "{broken");
      expect(() => store.get("channel")).toThrow("SOCIAL_STORAGE_FAILED");
      expect(() => store.set("channel", 124_000)).toThrow("SOCIAL_STORAGE_FAILED");
      expect(() => fileFloodStore(join(root, "missing", "..", "flood.json", "child")).set("channel", 1))
        .toThrow("SOCIAL_STORAGE_FAILED");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
