import { constants } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { SocialError } from "../model/reasons.js";
import { hostOs } from "./os.js";

/** Opens a path without traversing any replaceable workspace symlink. */
export async function openAnchored(root: string, path: string, flags: number, mode = 0o600): Promise<FileHandle> {
  const base = await realpath(root);
  const target = resolve(path);
  const rel = relative(base, target);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new SocialError("SOCIAL_MEDIA_PATH_DENIED");
  const os = hostOs();
  if (os === "darwin") {
    // Darwin sys/fcntl.h: O_NOFOLLOW_ANY atomically rejects symlinks in every component.
    return open(target, flags | 0x20000000, mode);
  }
  if (os !== "linux") throw new SocialError("SOCIAL_SAFE_FILES_UNSUPPORTED");
  let directory = await open(base, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const parts = rel.split(sep);
    const name = parts.pop();
    if (!name) throw new SocialError("SOCIAL_MEDIA_PATH_DENIED");
    for (const part of parts) {
      const next = await open(`/proc/self/fd/${directory.fd}/${part}`,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      await directory.close();
      directory = next;
    }
    return await open(`/proc/self/fd/${directory.fd}/${name}`, flags | constants.O_NOFOLLOW, mode);
  } finally { await directory.close(); }
}

export async function copyHandles(source: FileHandle, target: FileHandle): Promise<void> {
  for await (const chunk of source.createReadStream({ autoClose: false })) await target.writeFile(chunk);
}
