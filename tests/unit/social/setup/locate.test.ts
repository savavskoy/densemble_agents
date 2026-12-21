import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { locate } from "../../../../src/modules/social/setup/locate.js";
import { parseArgs } from "../../../../src/modules/social/setup/main.js";
import { tempDir } from "./helpers.js";

describe("locating the secrets file", () => {
  it("--secrets wins over DENSEMBLE_SECRETS, which wins over --config", async () => {
    const dir = await tempDir();
    const config = join(dir, "config.local.json");
    await writeFile(config, JSON.stringify({ secretsPath: "./ws/secrets.local.json" }));
    const env = { DENSEMBLE_SECRETS: join(dir, "env.json") };
    expect((await locate({ secretsFlag: "/x/flag.json", configFlag: config, env, cwd: dir }))).toMatchObject({ secretsPath: "/x/flag.json", source: "flag" });
    expect((await locate({ configFlag: config, env, cwd: dir }))).toMatchObject({ secretsPath: join(dir, "env.json"), source: "env" });
    expect((await locate({ configFlag: config, env: {}, cwd: "/elsewhere" }))).toMatchObject({ secretsPath: join(dir, "ws", "secrets.local.json"), source: "config" });
  });

  it("reads accounts and media store defaults from the config", async () => {
    const dir = await tempDir();
    const config = join(dir, "config.local.json");
    await writeFile(config, JSON.stringify({ secretsPath: "s.json", modules: { social: { settings: {
      accounts: [{ id: "main", network: "telegram", displayName: "Канал", permittedAgents: [] }],
      mediaStore: { kind: "cloudflare-r2", options: { endpoint: "https://a.r2.cloudflarestorage.com", bucket: "bkt" } },
    } } } }));
    const located = await locate({ configFlag: config, env: {}, cwd: dir });
    expect(located.accounts).toEqual([{ id: "main", network: "telegram", displayName: "Канал" }]);
    expect(located.mediaStore).toEqual({ endpoint: "https://a.r2.cloudflarestorage.com", bucket: "bkt" });
  });

  it("fails clearly when nothing says where the file is", async () => {
    await expect(locate({ env: {}, cwd: "/" })).rejects.toThrow(/--secrets/);
  });

  it("parses flags and rejects unknown ones", () => {
    expect(parseArgs(["threads", "main", "--port", "8123", "--secrets", "/s.json"])).toMatchObject({ command: "threads", accountId: "main", port: 8123, secrets: "/s.json" });
    expect(() => parseArgs(["--nope"])).toThrow();
    expect(() => parseArgs(["threads", "a", "b"])).toThrow();
    expect(() => parseArgs(["threads", "--port", "x"])).toThrow();
  });
});
