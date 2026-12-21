import { createHash } from "node:crypto";
import { readFile, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../../../../src/modules/social/setup/main.js";
import { trustExport } from "../../../../src/modules/social/setup/trust-export.js";
import { capture, scripted, tempDir } from "./helpers.js";

const ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("synthetic archive bytes")]);
const HASH = createHash("sha256").update(ZIP).digest("hex");
const account = { id: "li", network: "linkedin", displayName: "Example Owner", permittedAgents: ["agent"], options: { apiVersion: "202611" } };
async function fixture(accounts: unknown[] = [account]) {
  const dir = await tempDir();
  const config = join(dir, "config.local.json");
  const file = join(dir, "archive.zip");
  const original = JSON.stringify({ other: { untouched: true }, modules: {
    other: { enabled: true }, social: { settings: { timeZone: "UTC", accounts } },
  } }, null, 4) + "\n";
  await writeFile(config, original);
  await writeFile(file, ZIP);
  const out = capture();
  return { dir, config, file, original, out, input: { accountId: "li", config, file, cwd: dir, out: out.out, prompt: scripted(["li"]).prompt } };
}
async function configAt(path: string) {
  return JSON.parse(await readFile(path, "utf8")) as { other: unknown; modules: { other: unknown; social: { settings: { accounts: typeof account[] & { options: { trustedExportSha256: string[] } }[] } } } };
}

describe("LinkedIn export trust attestation", () => {
  it("pins exact ZIP bytes only to the selected account in a locked private settings save", async () => {
    const f = await fixture([account, { ...account, id: "second" }]);
    await trustExport(f.input);
    const saved = await configAt(f.config);
    expect(saved.modules.social.settings.accounts[0]?.options).toEqual({ apiVersion: "202611", trustedExportSha256: [HASH] });
    expect(saved.modules.social.settings.accounts[1]).toEqual({ ...account, id: "second" });
    expect(saved.other).toEqual({ untouched: true });
    expect(saved.modules.other).toEqual({ enabled: true });
    expect((await stat(f.config)).mode & 0o777).toBe(0o600);
    expect(f.out.text()).toContain(HASH);
    expect(f.out.text()).toContain("однакові імена");
    const first = await readFile(f.config, "utf8");
    await trustExport({ ...f.input, prompt: scripted(["li"]).prompt });
    expect(await readFile(f.config, "utf8")).toBe(first);
  });

  it.each(["", "no", "yes", "second"])("does not mutate settings without exact account confirmation (%s)", async (answer) => {
    const f = await fixture();
    await trustExport({ ...f.input, prompt: scripted([answer]).prompt });
    expect(await readFile(f.config, "utf8")).toBe(f.original);
    expect(f.out.text()).toContain("Не підтверджено");
  });

  it("requires a unique existing LinkedIn account before prompting", async () => {
    for (const accounts of [[], [account, account], [{ ...account, network: "threads" }]]) {
      const f = await fixture(accounts);
      const script = scripted(["li"]);
      await expect(trustExport({ ...f.input, prompt: script.prompt })).rejects.toThrow();
      expect(script.asked).toHaveLength(0);
      expect(await readFile(f.config, "utf8")).toBe(f.original);
    }
  });

  it("aborting confirmation and invalid trust options leave settings untouched", async () => {
    const f = await fixture();
    await expect(trustExport({ ...f.input, prompt: scripted([]).prompt })).rejects.toThrow("aborted");
    expect(await readFile(f.config, "utf8")).toBe(f.original);
    const invalid = await fixture([{ ...account, options: { trustedExportSha256: ["not-a-digest"] } }]);
    await expect(trustExport(invalid.input)).rejects.toThrow(/Неправильні/);
    expect(await readFile(invalid.config, "utf8")).toBe(invalid.original);
  });

  it("rejects invalid, oversized, missing and symlink files without prompting or mutations", async () => {
    const f = await fixture();
    const invalid = join(f.dir, "invalid.zip");
    await writeFile(invalid, "not a ZIP");
    const link = join(f.dir, "link.zip");
    await symlink(f.file, link);
    const large = join(f.dir, "large.zip");
    await writeFile(large, ZIP);
    await truncate(large, 2 * 1024 ** 3 + 1);
    for (const file of [invalid, link, large, join(f.dir, "missing.zip"), f.config]) {
      const script = scripted(["li"]);
      await expect(trustExport({ ...f.input, file, prompt: script.prompt })).rejects.toThrow();
      expect(script.asked).toHaveLength(0);
      expect(await readFile(f.config, "utf8")).toBe(f.original);
    }
  });

  it("does not trust a file changed while the owner was confirming", async () => {
    const f = await fixture();
    await expect(trustExport({ ...f.input, prompt: async () => {
      await writeFile(f.file, Buffer.concat([ZIP, Buffer.from("changed")]));
      return "li";
    } })).rejects.toThrow(/ZIP змінився/);
    expect(await readFile(f.config, "utf8")).toBe(f.original);
  });

  it("never overwrites concurrent config edits or another settings writer's lock", async () => {
    const f = await fixture();
    const changed = f.original.replace('"UTC"', '"Europe/Kyiv"');
    await expect(trustExport({ ...f.input, prompt: async () => { await writeFile(f.config, changed); return "li"; } })).rejects.toThrow(/Конфігурація змінилася/);
    expect(await readFile(f.config, "utf8")).toBe(changed);
    await writeFile(`${f.config}.lock`, "");
    await expect(trustExport({ ...f.input, prompt: scripted(["li"]).prompt })).rejects.toThrow(/зайнятий/);
    expect(await readFile(f.config, "utf8")).toBe(changed);
  });

  it("CLI needs no secrets location and makes no network or git calls", async () => {
    const f = await fixture();
    expect(await main(["trust-export", "li", "--file", f.file, "--config", f.config], {
      cwd: f.dir, prompt: scripted(["li"]).prompt, out: f.out.out,
      fetch: async () => { throw new Error("unexpected network"); },
      gitCheck: async () => { throw new Error("unexpected git"); },
    })).toBe(0);
    expect((await configAt(f.config)).modules.social.settings.accounts[0]?.options.trustedExportSha256).toEqual([HASH]);
  });
});
