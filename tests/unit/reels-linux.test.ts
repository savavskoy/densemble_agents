import { chmodSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProcessRunner } from "../../src/media/process.js";
import { parseArguments } from "../../src/operations/arguments.js";
import { updateYtDlp } from "../../src/operations/tools.js";
import { fakeCore } from "../fixtures/modules/index.js";

// Spec 020: yt-dlp default, fixes and arguments follow the OS; each test picks it.
const platform = vi.hoisted(() => ({ os: "linux" as "darwin" | "linux" }));
vi.mock("../../src/platform/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/platform/index.js")>();
  return { ...actual, currentPlatform: () => ({ ...actual.currentPlatform(), os: platform.os }) };
});
const { defaultYtDlpPath, reelsSettings, ytDlpFix } = await import("../../src/modules/reels/settings.js");
const { MESSAGES } = await import("../../src/modules/reels/index.js");
const { youtubeInfo } = await import("../../src/modules/reels/fetch.js");

let tmp: string;
beforeEach(() => { tmp = resolve(".cache", `reels-linux-${randomUUID()}`); mkdirSync(tmp, { recursive: true }); platform.os = "linux"; });
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

describe("default yt-dlp path", () => {
  it("is Homebrew's on macOS whatever exists", () => {
    expect(defaultYtDlpPath("darwin", "/state/data/tools", () => true)).toBe("/opt/homebrew/bin/yt-dlp");
  });
  it("on Linux prefers the updated copy in the tools folder, then the image's, then the distribution's", () => {
    const only = (...present: string[]) => (path: string) => present.includes(path);
    expect(defaultYtDlpPath("linux", "/state/data/tools", only("/state/data/tools/yt-dlp", "/usr/local/bin/yt-dlp")))
      .toBe("/state/data/tools/yt-dlp");
    expect(defaultYtDlpPath("linux", "/state/data/tools", only("/usr/local/bin/yt-dlp"))).toBe("/usr/local/bin/yt-dlp");
    expect(defaultYtDlpPath("linux", "/state/data/tools", only())).toBe("/usr/bin/yt-dlp");
  });
  it("comes from the core's tools folder, and an explicit setting wins", () => {
    const tools = join(tmp, "tools");
    mkdirSync(tools);
    writeFileSync(join(tools, "yt-dlp"), "");
    const core = fakeCore({ ownerWorkspaces: [tmp], toolsPath: tools });
    expect(reelsSettings({ folder: join(tmp, "raw", "reels") }, core).ytDlpPath).toBe(join(tools, "yt-dlp"));
    expect(reelsSettings({ folder: join(tmp, "raw", "reels"), ytDlpPath: "/opt/yt-dlp" }, core).ytDlpPath).toBe("/opt/yt-dlp");
    platform.os = "darwin";
    expect(reelsSettings({ folder: join(tmp, "raw", "reels") }, core).ytDlpPath).toBe("/opt/homebrew/bin/yt-dlp");
  });
});

describe("platform-aware yt-dlp fixes", () => {
  it("names brew on macOS and the update command on Linux", () => {
    expect(ytDlpFix("darwin")).toContain("brew");
    expect(ytDlpFix("linux")).toContain("make yt-dlp-update");
    expect(ytDlpFix("linux")).toContain("tools update-yt-dlp");
    expect(ytDlpFix("linux")).not.toContain("brew");
  });
  it("puts that fix into the agent's messages", () => {
    expect(MESSAGES.REELS_YTDLP_MISSING).toContain("make yt-dlp-update");
    expect(MESSAGES.REELS_YTDLP_MISSING).not.toContain("brew");
    expect(MESSAGES.REELS_FETCH_FAILED).toContain("tools update-yt-dlp");
    platform.os = "darwin";
    expect(MESSAGES.REELS_YTDLP_MISSING).toContain("brew install yt-dlp");
    expect(MESSAGES.REELS_FETCH_FAILED).toContain("brew upgrade yt-dlp");
  });
});

describe("yt-dlp arguments", () => {
  const settings = () => reelsSettings({ folder: join(tmp, "raw", "reels"), ytDlpPath: "/opt/yt-dlp" }, fakeCore({ ownerWorkspaces: [tmp] }));
  const capture = () => {
    const calls: string[][] = [];
    const runner: ProcessRunner = async (_command, args) => { calls.push([...args]); return { stdout: '{"title":"T","duration":10}', stderr: "" }; };
    return { calls, runner };
  };
  it("enables this Node as yt-dlp's JavaScript runtime on Linux only", async () => {
    const linux = capture();
    await youtubeInfo("dQw4w9WgXcQ", settings(), { runner: linux.runner, signal: new AbortController().signal });
    expect(linux.calls[0]).toEqual(expect.arrayContaining(["--js-runtimes", `node:${process.execPath}`]));
    platform.os = "darwin";
    const mac = capture();
    await youtubeInfo("dQw4w9WgXcQ", settings(), { runner: mac.runner, signal: new AbortController().signal });
    expect(mac.calls[0]).not.toContain("--js-runtimes");
  });
});

describe("tools update-yt-dlp", () => {
  it("is parsed with its action, and refused without one", () => {
    expect(parseArguments(["tools", "update-yt-dlp", "--config", "/c.json"], {}))
      .toEqual({ command: "tools", tool: "update-yt-dlp", config: "/c.json" });
    expect(() => parseArguments(["tools"], {})).toThrow("TOOLS_ACTION_REQUIRED");
    expect(() => parseArguments(["tools", "update"], {})).toThrow("TOOLS_ACTION_REQUIRED");
  });

  const fakeRun = (status = 0) => {
    const calls: string[][] = [];
    const run = ((command: string, args: string[]) => {
      calls.push([command, ...args]);
      return { status: args[0] === "-U" ? status : 0, stdout: "2026.12.12\n", stderr: "", pid: 1, output: [], signal: null };
    }) as unknown as typeof import("node:child_process").spawnSync;
    return { calls, run };
  };

  it("copies the configured yt-dlp into the tools folder once, then lets it update itself", async () => {
    const source = join(tmp, "yt-dlp-source");
    writeFileSync(source, "#!/bin/sh\n");
    chmodSync(source, 0o644);
    const data = join(tmp, "data");
    const target = join(data, "tools", "yt-dlp");
    const out: string[] = [];
    const first = fakeRun();
    expect(await updateYtDlp({ runtimeDataPath: data, os: "linux", configured: source, write: (text) => out.push(text), run: first.run })).toBe(0);
    expect(statSync(target).mode & 0o777).toBe(0o755);
    expect(first.calls).toEqual([[target, "-U"], [target, "--version"]]);
    expect(out.join("")).toContain(`yt-dlp 2026.12.12 at ${target}`);
    out.length = 0;
    rmSync(source);
    expect(await updateYtDlp({ runtimeDataPath: data, os: "linux", configured: source, write: (text) => out.push(text), run: fakeRun().run })).toBe(0);
    expect(out.join("")).not.toContain("Copied");
  });

  it("keeps the copy and fails when yt-dlp cannot update, and points macOS to brew", async () => {
    const source = join(tmp, "yt-dlp-source");
    writeFileSync(source, "#!/bin/sh\n");
    const data = join(tmp, "data");
    const out: string[] = [];
    expect(await updateYtDlp({ runtimeDataPath: data, os: "linux", configured: source, write: (text) => out.push(text), run: fakeRun(1).run })).toBe(1);
    expect(existsSync(join(data, "tools", "yt-dlp"))).toBe(true);
    expect(out.join("")).toContain("could not update");
    out.length = 0;
    expect(await updateYtDlp({ runtimeDataPath: join(tmp, "mac"), os: "darwin", write: (text) => out.push(text) })).toBe(1);
    expect(out.join("")).toContain("brew upgrade yt-dlp");
    expect(existsSync(join(tmp, "mac", "tools"))).toBe(false);
  });
});
