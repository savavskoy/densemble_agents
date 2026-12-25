import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import { checkedPath, isWithin } from "../core-api.js";
import { readTimedTranscript } from "../recordings/api.js";
import { wordsFromPhrases, type ReelWord } from "./render/index.js";
import { listVideos, wordsPath } from "./store.js";

/** sha256 of a file's content, cached per (path, size, mtime) for the life of the module. */
export type Digest = (path: string) => Promise<{ size: number; sha256: string }>;

export function createDigest(): Digest {
  const cache = new Map<string, Promise<string>>();
  return async (path) => {
    const stats = await lstat(path);
    if (!stats.isFile()) throw new Error("not a file");
    const key = `${path}\0${stats.size}\0${stats.mtimeMs}`;
    let hash = cache.get(key);
    if (!hash) {
      hash = new Promise<string>((done, fail) => {
        const sum = createHash("sha256");
        createReadStream(path, { flags: "r" }).on("error", fail).on("data", (chunk) => sum.update(chunk)).on("end", () => done(sum.digest("hex")));
      });
      cache.set(key, hash);
      hash.catch(() => cache.delete(key));
      if (cache.size > 500) cache.delete(cache.keys().next().value!);
    }
    return { size: stats.size, sha256: await hash };
  };
}

/**
 * Words of the prepared workspace video with the same content as `path` (same size, then same sha256), e.g. a copy
 * `content` stored of material the agent prepared with `reels_prepare`; undefined when none is prepared. Only file
 * sources count, resolved inside `workspace`; unreadable candidates are skipped.
 */
export async function preparedWords(path: string, folder: string, workspace: string, digest: Digest): Promise<ReelWord[] | undefined> {
  const wanted = await digest(path);
  for (const video of await listVideos(folder)) {
    if (video.source.kind !== "file" || video.source.size !== wanted.size) continue;
    const media = resolve(workspace, video.source.relativePath);
    if (!isWithin(workspace, media)) continue;
    try {
      checkedPath(media, "file");
      const found = await digest(media);
      if (found.size !== wanted.size || found.sha256 !== wanted.sha256) continue;
    } catch { continue; }
    const timed = await readTimedTranscript(wordsPath(folder, video.id));
    if (timed) return wordsFromPhrases(timed.phrases, timed.languages?.main);
  }
  return undefined;
}
