import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { module } from "../../../src/modules/content/index.js";
import { contentSettingsSchema } from "../../../src/modules/content/settings.js";
import type { ModuleContext } from "../../../src/modules/core-api.js";
import { FakeSchedule } from "./helpers.js";

describe("module", () => {
  it("starts with an embedded database, serves the board and stops", async () => {
    const dataPath = await mkdtemp(join(tmpdir(), "content-module-"));
    const port = 40_000 + Math.floor(Math.random() * 10_000);
    const settings = contentSettingsSchema.parse({ web: { port }, owner: { email: "owner@example.com", name: "Owner" } });
    const notes: string[] = [];
    const context = {
      settings, dataPath, diagnostics: { record: () => undefined },
      core: { ownerWorkspaces: [dataPath], resolveFromConfig: (path: string) => path, notifyOwner: (text: string) => { notes.push(text); return true; },
        canNotifyOwner: true, secrets: { get: () => undefined } },
      require: () => { throw new Error("none"); }, optional: () => undefined,
      run: (task: () => Promise<unknown>) => { void task(); }, fail: () => undefined, recovered: () => undefined,
      signal: new AbortController().signal, chat: { send: () => true, wake: async () => true }, schedule: new FakeSchedule(),
      agents: { converse: async () => ({ ok: true, text: "ok" }) },
    } as unknown as ModuleContext<typeof settings>;
    const instance = await module.start(context);
    try {
      expect(instance.status?.()).toBe(`board at http://127.0.0.1:${port}`);
      const link = await instance.invoke?.("content_board_link", {}, { scope: { ownerId: 1, botId: "b", chatId: 1, topicId: null },
        agentId: "beast", userId: 1, owner: true, workspace: dataPath, signal: new AbortController().signal });
      expect(link).toMatchObject({ ok: true });
      const page = await fetch(String((link as unknown as { url: string }).url));
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("<!doctype html>".slice(0, 2));
    } finally {
      await instance.stop();
    }
  });
});
