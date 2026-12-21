import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, mkdir, realpath } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { SocialError } from "../model/reasons.js";
import type { MediaItem, MediaKind } from "../model/types.js";
import { openAnchored } from "./anchored-files.js";

const MIME: Readonly<Record<string, { kind: MediaKind; mime: string }>> = {
  ".jpg": { kind: "photo", mime: "image/jpeg" }, ".jpeg": { kind: "photo", mime: "image/jpeg" },
  ".png": { kind: "photo", mime: "image/png" }, ".webp": { kind: "photo", mime: "image/webp" },
  ".gif": { kind: "photo", mime: "image/gif" },
  ".mp4": { kind: "video", mime: "video/mp4" }, ".mov": { kind: "video", mime: "video/quicktime" },
  ".webm": { kind: "video", mime: "video/webm" }, ".m4v": { kind: "video", mime: "video/x-m4v" },
};

export interface MediaInput { kind: MediaKind; path: string; alt?: string | undefined; durationSeconds?: number | undefined }

/** Path-segment check: a file named `..foo` inside root is inside; `../x` is not. */
export function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function sha256File(path: string): Promise<string> {
  return new Promise((resolveHash, reject) => {
    const hash = createHash("sha256");
    createReadStream(path).on("data", (chunk) => hash.update(chunk)).on("error", reject)
      .on("end", () => resolveHash(hash.digest("hex")));
  });
}

/**
 * Resolves an input media file (relative paths against `workspace`), reads size, type and hash.
 * Unless `anywhere`, the real path must stay inside the workspace (an agent cannot publish arbitrary files).
 */
export async function inspectMedia(input: MediaInput, workspace: string, anywhere: boolean): Promise<MediaItem> {
  let real: string;
  try {
    real = await realpath(isAbsolute(input.path) ? input.path : resolve(workspace, input.path));
    if (!anywhere && !within(await realpath(workspace), real)) throw new SocialError("SOCIAL_MEDIA_PATH_DENIED");
    const file = await openAnchored(anywhere ? dirname(real) : workspace, real, constants.O_RDONLY);
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new SocialError("SOCIAL_MEDIA_COPY_FAILED");
      const hash = createHash("sha256");
      for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
      const known = MIME[extname(real).toLowerCase()];
      const item: MediaItem = {
        kind: input.kind, path: real, bytes: info.size, sha256: hash.digest("hex"),
        mimeType: known !== undefined && known.kind === input.kind ? known.mime : "application/octet-stream",
      };
      if (input.alt !== undefined) item.alt = input.alt;
      if (input.durationSeconds !== undefined) item.durationSeconds = input.durationSeconds;
      return item;
    } finally { await file.close(); }
  } catch (error) {
    if (error instanceof SocialError) throw error;
    throw new SocialError("SOCIAL_MEDIA_COPY_FAILED");
  }
}

/** Copies the file into `<dataPath>/media/<postId>/` (D4) and returns the item pointing at the copy. */
export async function copyMedia(item: MediaItem, dataPath: string, postId: string, index: number): Promise<MediaItem> {
  const directory = join(dataPath, "media", postId);
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const target = join(directory, `${index}${extname(item.path).toLowerCase()}`);
    await copyFile(item.path, target);
    // The copy itself must be what was inspected: a file changed between inspection and copy is refused.
    if (item.sha256 !== undefined && await sha256File(target) !== item.sha256) throw new Error("changed");
    return { ...item, path: target };
  } catch {
    throw new SocialError("SOCIAL_MEDIA_COPY_FAILED");
  }
}

