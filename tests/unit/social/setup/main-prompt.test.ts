import { chmod, readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { main } from "../../../../src/modules/social/setup/main.js";
import { readRawLine } from "../../../../src/modules/social/setup/prompt.js";
import type { TerminalIn } from "../../../../src/modules/social/setup/prompt.js";
import { capture, fileStore, scripted } from "./helpers.js";

function terminal() {
  let listener: ((chunk: string) => void) | undefined;
  const written: string[] = [];
  const raw: boolean[] = [];
  const input: TerminalIn = {
    isTTY: true, setRawMode: (m) => { raw.push(m); }, setEncoding: () => undefined, resume: () => undefined, pause: () => undefined,
    on: (_e, l) => { listener = l; }, off: () => { listener = undefined; },
  };
  return { input, output: { write: (t: string) => { written.push(t); } }, type: (text: string) => listener?.(text), written, raw };
}

describe("raw line input", () => {
  it("hidden input is never echoed, supports backspace and paste, and restores the terminal", async () => {
    const t = terminal();
    const pending = readRawLine(t.input, t.output, true);
    t.type("abc\x7fd");
    t.type("\x1b[Aef\r");
    expect(await pending).toBe("abdef");
    expect(t.written.join("")).toBe("\n");
    expect(t.raw).toEqual([true, false]);
  });

  it("visible input echoes", async () => {
    const t = terminal();
    const pending = readRawLine(t.input, t.output, false);
    t.type("hi\r");
    expect(await pending).toBe("hi");
    expect(t.written.join("")).toContain("hi");
  });

  it("Ctrl-C aborts with undefined and restores the terminal", async () => {
    const t = terminal();
    const pending = readRawLine(t.input, t.output, true);
    t.type("secret\x03");
    expect(await pending).toBeUndefined();
    expect(t.raw).toEqual([true, false]);
  });
});

describe("main", () => {
  it("prints usage, and exit code 2 without a command", async () => {
    const output = capture();
    expect(await main([], { out: output.out })).toBe(2);
    expect(output.text()).toContain("social-setup status");
    expect(await main(["--help"], { out: capture().out })).toBe(0);
  });

  it("status runs against the located file and warns when git does not ignore it", async () => {
    const { path } = await fileStore({ modules: { social: { a_bot_token: "VALUE-X" } } });
    const output = capture();
    const code = await main(["status", "--secrets", path], { out: output.out, env: {}, gitCheck: async () => "not-ignored" });
    expect(code).toBe(0);
    expect(output.text()).toContain("не ігнорується");
    expect(output.text()).toContain("a_bot_token");
    expect(output.text()).not.toContain("VALUE-X");
  });

  it("an aborted prompt exits 130 and leaves the file untouched", async () => {
    const { path } = await fileStore({ modules: { social: { keep: "1" } } });
    await chmod(path, 0o600);
    const before = await readFile(path, "utf8");
    const output = capture();
    const code = await main(["threads", "th", "--secrets", path], { out: output.out, env: {}, gitCheck: async () => "ignored", prompt: scripted([]).prompt });
    expect(code).toBe(130);
    expect(await readFile(path, "utf8")).toBe(before);
  });

  it("unknown command and missing secrets location give exit code 1 with a message", async () => {
    const output = capture();
    expect(await main(["nope", "--secrets", "/x"], { out: output.out, env: {} })).toBe(1);
    expect(await main(["status"], { out: output.out, env: {}, cwd: "/" })).toBe(1);
    expect(output.text()).toMatch(/--secrets/);
  });
});
