import { describe, expect, it } from "vitest";
import { ActivityLog, describeTool, duration, renderActivity } from "../../src/application/activity.js";
import type { RunIdentity } from "../../src/domain.js";

const identity: RunIdentity = { scope: { ownerId: 1, botId: "b", chatId: 1, topicId: null }, sessionId: "s", runId: "r", generation: 1 };

describe("agent activity (what the agent is doing now)", () => {
  it("labels tools of every engine by what they do, without private paths or command arguments", () => {
    expect(describeTool("WebSearch", { query: "іспанські фрази для свят" })).toBe("Шукаю в інтернеті: «іспанські фрази для свят»");
    expect(describeTool("web_fetch", { url: "https://example.com/a?b=1" })).toBe("Читаю сторінку example.com");
    expect(describeTool("Read", { file_path: "/Users/oleh/secret/notes.md" })).toBe("Читаю файл notes.md");
    expect(describeTool("view", { path: "/w/a.txt" })).toBe("Читаю файл a.txt");
    expect(describeTool("Bash", { command: "curl -H 'Authorization: Bearer xyz' https://api" })).toBe("Виконую команду: curl");
    expect(describeTool("shell", { command: "/usr/bin/ffmpeg -i a.mp4" })).toBe("Виконую команду: ffmpeg");
    expect(describeTool("mcp__github__create_issue", {})).toBe("Викликаю github: create_issue");
    expect(describeTool("SomethingNew", {})).toBe("Інструмент SomethingNew");
  });

  it("uses a module ability's own label, by its name in any engine's spelling", () => {
    const ability = (name: string, input: Record<string, unknown>) =>
      name === "reels_prepare" ? `Запускаю транскрипцію ${String(input.source ?? "")}`.trim() : undefined;
    expect(describeTool("mcp__densemble__reels_prepare", { source: "v.mp4" }, ability)).toBe("Запускаю транскрипцію v.mp4");
    expect(describeTool("reels_prepare", {}, ability)).toBe("Запускаю транскрипцію");
    expect(describeTool("mcp", { toolName: "reels_prepare", args: { source: "x" } }, ability)).toBe("Запускаю транскрипцію x");
  });

  it("folds starts and ends into steps with their times", () => {
    let now = 1_000;
    const log = new ActivityLog({ now: () => now });
    expect(log.apply({ ...identity, kind: "activity", call: "1", tool: "WebSearch", phase: "start", input: { query: "x" } })).toBe(true);
    expect(log.apply({ ...identity, kind: "activity", call: "1", tool: "WebSearch", phase: "start" })).toBe(false);
    now = 4_000;
    expect(log.apply({ ...identity, kind: "activity", call: "1", tool: "", phase: "end", ok: true })).toBe(true);
    log.apply({ ...identity, kind: "activity", call: "2", tool: "Read", phase: "start", input: { file_path: "/a/b.md" } });
    now = 5_000;
    log.apply({ ...identity, kind: "activity", call: "2", tool: "", phase: "end", ok: false });
    expect(log.apply({ ...identity, kind: "activity", call: "9", tool: "", phase: "end" })).toBe(false);
    expect(log.snapshot()).toEqual({ startedAt: 1_000, steps: [
      { label: "Шукаю в інтернеті: «x»", state: "done", startedAt: 1_000, endedAt: 4_000 },
      { label: "Читаю файл b.md", state: "failed", startedAt: 4_000, endedAt: 5_000 },
    ] });
  });

  it("renders the progress text: total time, newest steps with the running one marked, then the answer so far", () => {
    const text = renderActivity({ startedAt: 0, steps: [
      { label: "Шукаю в інтернеті", state: "done", startedAt: 0, endedAt: 3_000 },
      { label: "Запускаю транскрипцію відео", state: "running", startedAt: 3_000 },
    ] }, 75_000, "Знайшов три");
    expect(text).toBe("Працюю 1:15\n✓ Шукаю в інтернеті · 0:03\n▸ Запускаю транскрипцію відео · 1:12\n\nЗнайшов три");
    expect(renderActivity({ startedAt: 0, steps: [] }, 6_000)).toBe("Працюю 0:06\nДумаю…");
    const many = renderActivity({ startedAt: 0, steps: Array.from({ length: 12 }, (_, i) => ({ label: `крок ${i}`, state: "done" as const, startedAt: 0, endedAt: 0 })) }, 0);
    expect(many).toContain("… ще 4 крок(ів) раніше");
    expect(many).not.toContain("крок 3 ");
    expect(duration(3_725_000)).toBe("1:02:05");
  });
});
