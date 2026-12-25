import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { copyMedia, inspectMedia } from "../../../../src/modules/social/core/media-files.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function dir(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "social-media-"));
  dirs.push(path);
  return path;
}
const png = (width: number, height: number) => sharp({ create: { width, height, channels: 4, background: { r: 200, g: 30, b: 30, alpha: 1 } } }).png().toBuffer();
const CONVERT = { from: ["image/png", "image/webp"], to: "image/jpeg" } as const;

describe("photo dimensions and JPEG conversion", () => {
  it("transparent areas become white, not black", async () => {
    const workspace = await dir();
    const data = await dir();
    await writeFile(join(workspace, "clear.png"), await sharp({ create: { width: 8, height: 8, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer());
    const copy = await copyMedia(await inspectMedia({ kind: "photo", path: "clear.png" }, workspace, false), data, "p-1", 0, CONVERT);
    const { data: pixel } = await sharp(copy.path).raw().toBuffer({ resolveWithObject: true });
    expect([...pixel.subarray(0, 3)].every((value) => value > 245)).toBe(true);
  });

  it("inspection reads a photo's size; an unreadable photo is still inspected", async () => {
    const workspace = await dir();
    await writeFile(join(workspace, "a.png"), await png(40, 50));
    await writeFile(join(workspace, "broken.jpg"), "not an image");
    expect(await inspectMedia({ kind: "photo", path: "a.png" }, workspace, false)).toMatchObject({ mimeType: "image/png", width: 40, height: 50 });
    const broken = await inspectMedia({ kind: "photo", path: "broken.jpg" }, workspace, false);
    expect(broken.width).toBeUndefined();
    expect(broken.bytes).toBe(12);
  });

  it("a PNG is written as JPEG with its new type, size, hash and dimensions; the source copy is removed", async () => {
    const workspace = await dir();
    const data = await dir();
    await writeFile(join(workspace, "a.png"), await png(40, 50));
    const item = await inspectMedia({ kind: "photo", path: "a.png", alt: "Опис" }, workspace, false);
    const copy = await copyMedia(item, data, "p-1", 0, CONVERT);
    expect(copy.path).toBe(join(data, "media", "p-1", "0.jpg"));
    expect(copy).toMatchObject({ kind: "photo", mimeType: "image/jpeg", width: 40, height: 50, alt: "Опис" });
    const bytes = await readFile(copy.path);
    expect(copy.bytes).toBe(bytes.length);
    expect(copy.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(copy.sha256).not.toBe(item.sha256);
    expect((await sharp(bytes).metadata()).format).toBe("jpeg");
    expect(await readdir(join(data, "media", "p-1"))).toEqual(["0.jpg"]);
  });

  it("JPEG photos, videos and networks without conversion are copied unchanged", async () => {
    const workspace = await dir();
    const data = await dir();
    await writeFile(join(workspace, "a.png"), await png(10, 10));
    await writeFile(join(workspace, "b.jpg"), await sharp(await png(10, 10)).jpeg().toBuffer());
    const pngItem = await inspectMedia({ kind: "photo", path: "a.png" }, workspace, false);
    const jpgItem = await inspectMedia({ kind: "photo", path: "b.jpg" }, workspace, false);
    expect(await copyMedia(pngItem, data, "p-2", 0)).toMatchObject({ mimeType: "image/png", sha256: pngItem.sha256, path: join(data, "media", "p-2", "0.png") });
    expect(await copyMedia(jpgItem, data, "p-2", 1, CONVERT)).toMatchObject({ mimeType: "image/jpeg", sha256: jpgItem.sha256, path: join(data, "media", "p-2", "1.jpg") });
  });

  it("a source changed after inspection is refused, not converted", async () => {
    const workspace = await dir();
    const data = await dir();
    await writeFile(join(workspace, "a.png"), await png(10, 10));
    const item = await inspectMedia({ kind: "photo", path: "a.png" }, workspace, false);
    await writeFile(join(workspace, "a.png"), await png(12, 10));
    await expect(copyMedia(item, data, "p-3", 0, CONVERT)).rejects.toMatchObject({ code: "SOCIAL_MEDIA_COPY_FAILED" });
  });
});
