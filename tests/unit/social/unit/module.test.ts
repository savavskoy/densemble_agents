import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { module } from "../../../../src/modules/social/index.js";
import { socialSettingsSchema } from "../../../../src/modules/social/settings.js";
import { reasons } from "../../../../src/modules/social/model/reasons.js";
import { fakeCore } from "../../../fixtures/modules/index.js";
import { FakeClock, FakeSchedule, fakeCall } from "../support/harness.js";

describe("module definition", () => {
  it("has the SDK shape, prefixed ability names and reasons for every code it can return", () => {
    expect(module.id).toBe("social");
    expect(module.abilities!.map((a) => a.name)).toEqual([
      "social_accounts", "social_preview", "social_schedule", "social_reschedule", "social_cancel", "social_posts", "social_health",
      "social_export_history", "social_import_export", "social_export_stats",
    ]);
    for (const [code, reason] of Object.entries(reasons)) {
      expect(code).toMatch(/^[A-Z][A-Z0-9_]{0,95}$/);
      expect(reason.cause).toMatch(/[а-яіїє]/i);
      expect(reason.fix).toMatch(/[а-яіїє]/i);
    }
  });

  it("validates settings strictly", () => {
    expect(socialSettingsSchema.parse({}).accounts).toEqual([]);
    expect(socialSettingsSchema.safeParse({ accounts: [{ id: "a", network: "x", displayName: "A" }, { id: "a", network: "x", displayName: "B" }] }).success).toBe(false);
    expect(socialSettingsSchema.safeParse({ timeZone: "Nowhere/Land" }).success).toBe(false);
    expect(socialSettingsSchema.safeParse({ unknown: 1 }).success).toBe(false);
  });

  it("starts through the SDK context, serves abilities and provides the public API", async () => {
    const clock = new FakeClock();
    const schedule = new FakeSchedule(clock);
    const instance = await module.start({
      settings: socialSettingsSchema.parse({ accounts: [{ id: "main", network: "ghost", displayName: "Main" }] }),
      dataPath: join(mkdtempSync(join(tmpdir(), "social-mod-")), "data"),
      diagnostics: { record: () => undefined },
      core: fakeCore({ notifyOwner: () => true, canNotifyOwner: true }),
      require: () => { throw new Error("none"); }, optional: () => undefined, run: () => undefined, fail: () => undefined, recovered: () => undefined,
      signal: new AbortController().signal, chat: { send: () => true, sendFile: async () => false, wake: async () => false },
      agents: { converse: async () => ({ ok: false, code: "UNUSED" }), models: async () => ({ ok: false, code: "UNUSED" }), setModel: async () => ({ ok: false, code: "UNUSED" }) }, schedule,
    });
    expect(instance.status?.()).toContain("accounts: 1");
    const result = await instance.invoke!("social_accounts", {}, fakeCall("owner-local", "/tmp"));
    expect(result).toMatchObject({ ok: true, accounts: [{ id: "main", unavailableCode: "SOCIAL_NETWORK_UNKNOWN" }] });
    expect(await instance.invoke!("social_nothing", {}, fakeCall("owner-local", "/tmp"))).toMatchObject({ ok: false });
    expect(typeof instance.provides!.schedule).toBe("function");
    expect(instance.provides!.outcomes()).toEqual([]);
    expect(instance.provides!.accounts()).toEqual([{ id: "main", network: "ghost", displayName: "Main", permittedAgents: [], firstComment: false }]);
    await instance.stop();
  });
});
