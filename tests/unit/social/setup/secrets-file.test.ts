import { chmod, readdir, readFile, stat, writeFile, symlink } from "node:fs/promises";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { createSecretsFile } from "../../../../src/modules/social/setup/secrets-file.js";
import { fileStore, socialSecrets } from "./helpers.js";

describe("secrets file", () => {
  it("adds modules.social secrets, preserves everything else and the indentation, and sets mode 0600", async () => {
    const original = { telegram: { batman_bot_token: "x" }, modules: { other: { a: "1" } }, list: [1, 2], n: 1.5 };
    const { store, path } = await fileStore(original);
    await writeFile(path, JSON.stringify(original, null, 4) + "\n");
    await chmod(path, 0o644);
    await store.set({ main_bot_token: "tok" });
    const text = await readFile(path, "utf8");
    expect(JSON.parse(text)).toEqual({ ...original, modules: { other: { a: "1" }, social: { main_bot_token: "tok" } } });
    expect(text).toContain('\n    "telegram"');
    expect(text.endsWith("}\n")).toBe(true);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readdir(dirname(path))).toEqual(["secrets.local.json"]);
  });

  it("a re-run replaces values and keeps the others; names() lists only non-empty strings", async () => {
    const { store, path } = await fileStore({ modules: { social: { a_x: "old", b_y: "keep", empty: "" } } });
    await store.set({ a_x: "new" });
    expect(await socialSecrets(path)).toEqual({ a_x: "new", b_y: "keep", empty: "" });
    expect((await store.names()).sort()).toEqual(["a_x", "b_y"]);
    expect(await store.get("a_x")).toBe("new");
    expect(await store.get("empty")).toBeUndefined();
  });

  it("creates a missing file with mode 0600", async () => {
    const { store, path } = await fileStore();
    await store.set({ r2_access_key_id: "k" });
    expect(await socialSecrets(path)).toEqual({ r2_access_key_id: "k" });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it("refuses broken or wrongly shaped files without touching them", async () => {
    const { store, path } = await fileStore();
    await writeFile(path, "{ not json");
    await expect(store.set({ a: "b" })).rejects.toThrow(/JSON/);
    expect(await readFile(path, "utf8")).toBe("{ not json");
    await writeFile(path, JSON.stringify({ modules: { social: [] } }));
    await expect(store.set({ a: "b" })).rejects.toThrow(/modules\.social/);
    expect(await readFile(path, "utf8")).toBe(JSON.stringify({ modules: { social: [] } }));
    expect(await readdir(dirname(path))).toEqual(["secrets.local.json"]);
  });

  it("rejects names the host would not read and empty values", async () => {
    const { store } = await fileStore({});
    await expect(store.set({ "a.b": "x" })).rejects.toThrow();
    await expect(store.set({ ok: "" })).rejects.toThrow();
    await expect(store.set(JSON.parse('{"__proto__":"bad"}') as Record<string, string>)).rejects.toThrow();
  });

  it("refuses a concurrent writer lock and a symlink without changing the existing file", async () => {
    const { store, path } = await fileStore({ modules: { social: { a: "1" } } });
    await writeFile(`${path}.lock`, "");
    await expect(store.set({ b: "2" })).rejects.toThrow(/зайнятий/);
    expect(await socialSecrets(path)).toEqual({ a: "1" });
    const link = `${path}.link`;
    await symlink(path, link);
    await expect(createSecretsFile(link).set({ b: "2" })).rejects.toThrow(/прочитати/);
    expect(await socialSecrets(path)).toEqual({ a: "1" });
  });

  it("leaves the old file intact and no temp file when the write fails", async () => {
    const { path } = await fileStore({ modules: { social: { a: "1" } } });
    const missingDir = createSecretsFile(`${path}/inside`); // a file is not a directory
    await expect(missingDir.set({ b: "2" })).rejects.toThrow();
    expect(await socialSecrets(path)).toEqual({ a: "1" });
    expect(await readdir(dirname(path))).toEqual(["secrets.local.json"]);
  });
});
