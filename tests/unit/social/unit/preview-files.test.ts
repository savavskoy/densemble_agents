import { constants, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openAnchored } from "../../../../src/modules/social/core/anchored-files.js";
import { createHarness } from "../support/harness.js";

const active: ReturnType<typeof createHarness>[] = [];
afterEach(() => {
  for (const h of active.splice(0)) {
    h.service.stop();
    rmSync(h.root, { recursive: true, force: true });
  }
});

describe("preview immutable media snapshots", () => {
  it("rejects a workspace source swapped to an outside secret during link rewriting", async () => {
    const h = createHarness({ trackedLinks: () => ({ shorten: async () => {
      unlinkSync(join(h.workspace, "image.png"));
      symlinkSync(join(h.root, "outside.png"), join(h.workspace, "image.png"));
      return "https://short.example/a";
    } }) });
    active.push(h);
    h.writeFile("image.png", 8);
    writeFileSync(join(h.root, "outside.png"), "SYNTHETIC-PRIVATE-BYTES");
    const result = await h.invoke("social_preview", { account: "main",
      post: { text: "https://destination.example/", media: [{ kind: "photo", path: "image.png" }] } });
    expect(result).toMatchObject({ ok: false, code: "SOCIAL_MEDIA_COPY_FAILED" });
    expect(JSON.stringify(result)).not.toContain("SYNTHETIC-PRIVATE-BYTES");
  });

  it("refuses symlinks in opened parent components and does not overwrite output symlinks", async () => {
    const h = createHarness();
    active.push(h);
    const outside = join(h.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.png"), "private");
    symlinkSync(outside, join(h.workspace, "linked"));
    await expect(openAnchored(h.workspace, join(h.workspace, "linked", "secret.png"), constants.O_RDONLY)).rejects.toBeDefined();
    const output = join(h.workspace, "previews");
    mkdirSync(output);
    symlinkSync(join(outside, "secret.png"), join(output, "known.html"));
    await expect(h.service.preview("main", { text: "safe", formats: [], links: [], media: [] },
      h.workspace, false, output, { name: "known" })).rejects.toBeDefined();
    expect(readFileSync(join(outside, "secret.png"), "utf8")).toBe("private");
    expect(existsSync(join(output, "known.html"))).toBe(true);
  });

  it("preserves validated preview media without retaining private snapshots", async () => {
    const h = createHarness();
    active.push(h);
    h.writeFile("image.png", 8);
    const result = await h.service.preview("main", { text: "safe", formats: [], links: [], media: [{ kind: "photo", path: "image.png" }] },
      h.workspace, false, "previews", { name: "safe" });
    expect(readFileSync(join(h.workspace, "previews", "safe_files", "1.png"))).toEqual(Buffer.alloc(8, 1));
    expect(readFileSync(result.path, "utf8")).toContain("safe_files/1.png");
  });
});
