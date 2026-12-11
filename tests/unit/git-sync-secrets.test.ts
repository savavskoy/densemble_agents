import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { contentHash, isSecretName, matchesHoldBack, scanContent, secretCheck, SCAN_LIMIT } from "../../src/modules/git-sync/secrets.js";

describe("isSecretName", () => {
  it.each([
    "secrets.json", "secrets.local.json", "config/secrets-prod.json", "my.secret.local.json", ".env", ".env.local", "a/.env.production",
    "server.pem", "tls.KEY", "cert.p12", "cert.pfx", "id_rsa", "id_rsa.pub", "id_ed25519", ".ssh/id_ecdsa", "app.keystore", ".netrc",
    "credentials.json", "credentials-gcp.json", "token.json", "tokens.json",
  ])("holds back %s", (path) => { expect(isSecretName(path)).toBe(true); });

  it.each([
    "README.md", "config.local.json", "notes/env.md", "environment.md", "keys.md", "secrets.md", "decisions.json", "my-token.md",
    "monkey.txt", ".envrc.md",
  ])("sends %s", (path) => { expect(isSecretName(path)).toBe(false); });
});

describe("scanContent", () => {
  const token = (prefix: string, length: number) => prefix + "a1B2".repeat(Math.ceil(length / 4)).slice(0, length);
  it.each([
    ["-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n"],
    ["-----BEGIN RSA PRIVATE KEY-----"],
    ["-----BEGIN PRIVATE KEY-----"],
    [`token: ${token("ghp_", 36)}`],
    [`x=${token("gho_", 40)}`],
    [token("github_pat_", 30)],
    ["AKIAIOSFODNN7EXAMPLE"],
    [`slack ${token("xoxb-", 24)}`],
    [`bot 123456789:${token("", 35)}`],
    [`key: ${token("sk-ant-", 40)}`],
    [`key: ${token("sk-", 40)}`],
    [token("AIza", 39)],
  ])("finds a secret in %s", (text) => { expect(scanContent(Buffer.from(text))).toBe(true); });

  it.each([
    ["Plain notes about keys and tokens."],
    ["ghp_short"],
    ["We use the AKIA prefix for AWS keys"],
    ["-----BEGIN PUBLIC KEY-----"],
    ["call 12345:abc"],
    ["task-12345678901234567890"],
  ])("finds nothing in %s", (text) => { expect(scanContent(Buffer.from(text))).toBe(false); });

  it("scans binary content and the whole buffer, also across chunk borders; over the limit counts as secret (S5)", () => {
    expect(scanContent(Buffer.concat([Buffer.from([0, 255, 1]), Buffer.from("AKIAIOSFODNN7EXAMPLE"), Buffer.from([0])]))).toBe(true);
    expect(scanContent(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0]), Buffer.from("-----BEGIN OPENSSH PRIVATE KEY-----")]))).toBe(true);
    expect(scanContent(Buffer.concat([Buffer.alloc(3 * 1024 * 1024, "a"), Buffer.from(" AKIAIOSFODNN7EXAMPLE")]))).toBe(true);
    for (const offset of [1024 * 1024 - 10, 2 * 1024 * 1024 - 5]) {
      expect(scanContent(Buffer.concat([Buffer.alloc(offset, "a"), Buffer.from(" -----BEGIN RSA PRIVATE KEY-----")]))).toBe(true);
    }
    expect(scanContent(Buffer.alloc(3 * 1024 * 1024, 0))).toBe(false);
    expect(scanContent(Buffer.alloc(SCAN_LIMIT + 1, "a"))).toBe(true);
  });
});

describe("matchesHoldBack", () => {
  it.each([
    ["private/notes.md", ["private/**"], true],
    ["private/a/b.md", ["private/**"], true],
    ["private/a/b.md", ["private"], true],
    ["x/private/a.md", ["private"], true],
    ["x/private/a.md", ["/private/**"], false],
    ["notes/salary.xlsx", ["*.xlsx"], true],
    ["salary.xlsx", ["**/*.xlsx"], true],
    ["a/b/salary.xlsx", ["**/*.xlsx"], true],
    ["a/b/salary.xlsx", ["a/*.xlsx"], false],
    ["a/salary.xlsx", ["a/*.xlsx"], true],
    ["a/b/c/d.md", ["a/**/d.md"], true],
    ["a/d.md", ["a/**/d.md"], true],
    ["file1.md", ["file?.md"], true],
    ["file10.md", ["file?.md"], false],
    ["notes.md", ["*.xlsx", "private/**"], false],
    ["a.b.md", ["a.b.md"], true],
    ["aXb.md", ["a.b.md"], false],
    ["notes.md", [], false],
  ] as const)("%s with %j → %s", (path, globs, expected) => {
    expect(matchesHoldBack(path, globs)).toBe(expected);
  });
});

describe("secretCheck", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "densemble-git-secrets-"));
    mkdirSync(join(root, "private"));
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it("checks names, hold-back globs and content; hashes the whole held-back file", async () => {
    writeFileSync(join(root, "notes.md"), "plain\n");
    writeFileSync(join(root, ".env"), "A=1\n");
    writeFileSync(join(root, "private", "x.md"), "plain\n");
    const leaked = "deploy with AKIAIOSFODNN7EXAMPLE\n";
    writeFileSync(join(root, "leak.md"), leaked);
    expect(await secretCheck(root, "notes.md", [])).toEqual({ secret: false });
    expect(await secretCheck(root, ".env", [])).toEqual({ secret: true, hash: contentHash(Buffer.from("A=1\n")) });
    expect(await secretCheck(root, "private/x.md", ["private/**"])).toEqual({ secret: true, hash: contentHash(Buffer.from("plain\n")) });
    const result = await secretCheck(root, "leak.md", []);
    expect(result).toEqual({ secret: true, hash: contentHash(Buffer.from(leaked)) });
    expect(JSON.stringify(result)).not.toContain("AKIA");
  });

  it("judges deleted files by name only and never follows symlinks or escapes the root", async () => {
    expect(await secretCheck(root, "gone.md", [])).toEqual({ secret: false });
    expect(await secretCheck(root, "gone.pem", [])).toEqual({ secret: true });
    writeFileSync(join(root, "real.md"), "AKIAIOSFODNN7EXAMPLE");
    symlinkSync(join(root, "real.md"), join(root, "link.md"));
    expect(await secretCheck(root, "link.md", [])).toEqual({ secret: false });
    expect(await secretCheck(root, "../outside.md", [])).toEqual({ secret: true });
  });

  it("scans a whole file in chunks (secret far past the head, binary file) and holds back files over the limit (S5)", async () => {
    const late = Buffer.concat([Buffer.alloc(5 * 1024 * 1024 - 7, "a"), Buffer.from(" ghp_" + "a1B2".repeat(9)), Buffer.alloc(1000, "b")]);
    writeFileSync(join(root, "big.md"), late);
    expect(await secretCheck(root, "big.md", [])).toEqual({ secret: true, hash: contentHash(late) });
    writeFileSync(join(root, "image.bin"), Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from("AKIAIOSFODNN7EXAMPLE")]));
    expect((await secretCheck(root, "image.bin", [])).secret).toBe(true);
    writeFileSync(join(root, "plain.bin"), Buffer.alloc(2 * 1024 * 1024, 7));
    expect(await secretCheck(root, "plain.bin", [])).toEqual({ secret: false });
    writeFileSync(join(root, "huge.bin"), Buffer.alloc(SCAN_LIMIT + 1, 7));
    expect((await secretCheck(root, "huge.bin", [])).secret).toBe(true);
  });

  it("hashes stably per content version", () => {
    expect(contentHash(Buffer.from("a"))).toBe("ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb");
  });
});
