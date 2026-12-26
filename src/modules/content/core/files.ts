import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, link, mkdir, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { ContentError } from "../model/reasons.js";
import type { MaterialKind } from "../model/types.js";

const TYPES: Readonly<Record<string, { kind: MaterialKind; mime: string }>> = {
  ".jpg": { kind: "photo", mime: "image/jpeg" }, ".jpeg": { kind: "photo", mime: "image/jpeg" }, ".png": { kind: "photo", mime: "image/png" },
  ".webp": { kind: "photo", mime: "image/webp" }, ".gif": { kind: "photo", mime: "image/gif" }, ".heic": { kind: "photo", mime: "image/heic" },
  ".mp4": { kind: "video", mime: "video/mp4" }, ".mov": { kind: "video", mime: "video/quicktime" }, ".m4v": { kind: "video", mime: "video/x-m4v" },
  ".webm": { kind: "video", mime: "video/webm" },
  ".m4a": { kind: "audio", mime: "audio/mp4" }, ".mp3": { kind: "audio", mime: "audio/mpeg" }, ".ogg": { kind: "audio", mime: "audio/ogg" },
  ".oga": { kind: "audio", mime: "audio/ogg" }, ".wav": { kind: "audio", mime: "audio/wav" },
  ".pdf": { kind: "file", mime: "application/pdf" }, ".txt": { kind: "file", mime: "text/plain" }, ".md": { kind: "file", mime: "text/markdown" },
};

/** Kind and type of a file by its name; unknown names are plain files. */
export function typeOf(name: string): { kind: MaterialKind; mime: string } {
  return TYPES[extname(name).toLowerCase()] ?? { kind: "file", mime: "application/octet-stream" };
}

export function safeName(name: string): string {
  const cleaned = basename(name).normalize("NFC").replace(/[^\p{L}\p{N}._ -]/gu, "_").replace(/^\.+/, "").trim().slice(0, 120);
  return cleaned === "" ? "file" : cleaned;
}

export function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** From this size a file reaches an agent's workspace as a hard link, not a copy (spec 021). */
export const LINK_BYTES = 100 * 1024 * 1024;

export interface StoredFile { file: string; name: string; mime: string; kind: MaterialKind; bytes: number; sha256: string }

/** Materials live under one root (`<dataPath>/files`), one folder per space; `file` is relative to the root. */
export class FileStore {
  readonly root: string;
  private readonly maxBytes: number;

  constructor(root: string, maxBytes: number) {
    this.root = root;
    this.maxBytes = maxBytes;
  }

  path(file: string): string {
    const full = resolve(this.root, file);
    if (!within(this.root, full)) throw new ContentError("CONTENT_NOT_FOUND");
    return full;
  }

  /** Removes a stored file; one already gone is fine. */
  async remove(file: string): Promise<void> {
    await rm(this.path(file), { force: true });
  }

  /** A new, not yet existing place for a file of a space (e.g. a variant `reels` renders into it); `file` is relative to the root. */
  async target(spaceId: string, name: string): Promise<{ file: string; full: string }> {
    const folder = join(this.root, spaceId);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const file = join(spaceId, `${randomUUID().slice(0, 8)}-${safeName(name)}`);
    return { file, full: join(this.root, file) };
  }

  /** Streams an upload into the store; a failed or oversized upload leaves nothing behind. */
  async write(spaceId: string, name: string, body: Readable): Promise<StoredFile> {
    const { file, full } = await this.target(spaceId, name);
    const temp = `${full}.part`;
    const hash = createHash("sha256");
    let bytes = 0;
    const max = this.maxBytes;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        bytes += chunk.length;
        if (bytes > max) { done(new ContentError("CONTENT_FILE_TOO_LARGE")); return; }
        hash.update(chunk);
        done(null, chunk);
      },
    });
    try {
      await pipeline(body, meter, createWriteStream(temp, { mode: 0o600 }));
      await rename(temp, full);
    } catch (error) {
      await rm(temp, { force: true });
      throw error instanceof ContentError ? error : new ContentError("CONTENT_STORAGE_FAILED");
    }
    return { file, name: safeName(name), ...typeOf(name), bytes, sha256: hash.digest("hex") };
  }

  /** What `write` reports for a file already in the store (e.g. a rendered variant). */
  async describe(file: string, name: string): Promise<StoredFile> {
    const hash = createHash("sha256");
    let bytes = 0;
    try {
      for await (const chunk of createReadStream(this.path(file))) { bytes += (chunk as Buffer).length; hash.update(chunk as Buffer); }
    } catch { throw new ContentError("CONTENT_STORAGE_FAILED"); }
    return { file, name: safeName(name), ...typeOf(name), bytes, sha256: hash.digest("hex") };
  }

  /** Copies a file an agent names; it must be a regular file inside the agent's workspace. */
  async copyFromWorkspace(spaceId: string, workspace: string, path: string): Promise<StoredFile> {
    let real: string;
    try {
      const root = await realpath(workspace);
      real = await realpath(isAbsolute(path) ? path : resolve(workspace, path));
      if (!within(root, real)) throw new ContentError("CONTENT_MEDIA_INVALID", "outside workspace");
      const info = await stat(real);
      if (!info.isFile()) throw new ContentError("CONTENT_MEDIA_INVALID");
      if (info.size > this.maxBytes) throw new ContentError("CONTENT_FILE_TOO_LARGE");
    } catch (error) {
      throw error instanceof ContentError ? error : new ContentError("CONTENT_MEDIA_INVALID");
    }
    return this.write(spaceId, basename(real), createReadStream(real));
  }

  /**
   * Puts a stored material into a workspace folder for an agent and returns the path. Spec 021: a file of `LINK_BYTES` or
   * more is hard-linked where the disk allows it, so a long video takes no second copy of space, and it lands at the same
   * path every time (`reels` then knows it is prepared already); smaller files are copied, so editing them never changes
   * the board's file.
   */
  async copyToWorkspace(file: string, name: string, workspace: string): Promise<string> {
    const folder = join(workspace, "content-materials");
    await mkdir(folder, { recursive: true });
    const target = join(folder, `${basename(file).slice(0, 8)}-${safeName(name)}`);
    const source = this.path(file);
    const [from, to] = await Promise.all([stat(source), stat(target).catch(() => undefined)]);
    if (from.size < LINK_BYTES) { await copyFile(source, target); return target; }
    if (to !== undefined && to.ino === from.ino && to.dev === from.dev) return target;
    await rm(target, { force: true });
    try { await link(source, target); } catch { await copyFile(source, target); }
    return target;
  }

  /** A new folder of a space for a download (spec 021), inside the store; the caller removes it. */
  async scratch(spaceId: string): Promise<string> {
    const folder = join(this.root, spaceId, `.fetch-${randomUUID().slice(0, 8)}`);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    return folder;
  }

  /** Moves a downloaded file into the store under `name` and describes it. */
  async moveIn(spaceId: string, path: string, name: string): Promise<StoredFile> {
    const { file, full } = await this.target(spaceId, name);
    await rename(path, full);
    return this.describe(file, name);
  }
}
