import { describe, expect, it, vi } from "vitest";
import { fixture, scope, until } from "./session-runtime-fixtures.js";

const reels = { id: "reels", agents: ["synthetic-agent"] };

describe("Telegram progress message (what the agent is doing now)", () => {
  it("shows each tool call with its module label and refreshes the times until the answer arrives", async () => {
    const f = fixture({ progressIntervalMs: 50, modules: { report: () => [],
      activityLabel: (name) => name === "reels_prepare" ? "Запускаю транскрипцію відео" : undefined } });
    try {
      await f.app.start(f.store.recover());
      await f.app.moduleChat.wake(reels, scope, "Почни.", "go-1");
      await until(() => f.commands.some((command) => command.kind === "send"));
      const send = f.commands.find((command) => command.kind === "send")!;
      if (send.kind !== "send") throw new Error("EXPECTED_SEND");
      const preview = f.delivery.preview as ReturnType<typeof vi.fn>;
      const shown = () => preview.mock.calls.map((call) => String(call[1]));
      // Nothing happened yet: the refresh still says the agent is thinking, with the time running.
      await until(() => shown().some((text) => text.startsWith("Працюю") && text.includes("Думаю…")));
      f.emit({ ...send.identity, kind: "activity", call: "c1", tool: "mcp__densemble__reels_prepare", phase: "start", input: { source: "v.mp4" } });
      await until(() => shown().some((text) => text.includes("▸ Запускаю транскрипцію відео")));
      f.emit({ ...send.identity, kind: "activity", call: "c1", tool: "", phase: "end", ok: true });
      await until(() => shown().some((text) => text.includes("✓ Запускаю транскрипцію відео")));
      f.emit({ ...send.identity, kind: "delta", text: "Транскрипція пішла" });
      await until(() => shown().some((text) => text.endsWith("Транскрипція пішла")));
      f.emit({ ...send.identity, kind: "completed", text: "Транскрипція пішла, напишу, коли буде готово." });
      await until(() => f.store.runs.active(scope) === null, 3_000);
      const calls = preview.mock.calls.length;
      await new Promise((done) => setTimeout(done, 200));
      expect(preview.mock.calls.length).toBe(calls);
    } finally { await f.close(); }
  });
});
