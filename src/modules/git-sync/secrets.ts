import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { basename, join } from "node:path";
import { isWithin } from "../core-api.js";

/**
 * Content is scanned whole (text and binary alike), in chunks with an overlap longer than any pattern match. A file
 * larger than `SCAN_LIMIT` cannot be checked in reasonable time and is held back like a secret (never sent unchecked).
 */
export const SCAN_LIMIT = 20 * 1024 * 1024;
const CHUNK = 1024 * 1024;
const OVERLAP = 4096;

const SECRET_NAMES: readonly RegExp[] = [
  /^secrets.*\.json$/, /^(?=.*secret).*\.local\.json$/, /^\.env$/, /^\.env\..+$/, /\.(?:pem|key|p12|pfx|keystore)$/,
  /^id_(?:rsa|ed25519|ecdsa)/, /^\.netrc$/, /^credentials.*\.json$/, /^token.*\.json$/,
];

const SECRET_CONTENT: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bgh[pousr]_[A-Za-z0-9]{36,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[abpr]-[0-9A-Za-z-]{10,}/,
  /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/,
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/,
  /\bAIza[0-9A-Za-z_-]{35}/,
];

/** A secret-looking file name (case-insensitive, by the last path segment). */
export function isSecretName(path: string): boolean {
  const name = basename(path).toLowerCase();
  return SECRET_NAMES.some((pattern) => pattern.test(name));
}

/** One chunk, byte for byte (latin1), so a pattern matches in binary content too. */
const scanChunk = (chunk: Buffer) => {
  const text = chunk.toString("latin1");
  return SECRET_CONTENT.some((pattern) => pattern.test(text));
};

/** True when `buffer` contains a known secret format anywhere (also in binary content); over `SCAN_LIMIT` → true. */
export function scanContent(buffer: Buffer): boolean {
  if (buffer.length > SCAN_LIMIT) return true;
  for (let start = 0; start < buffer.length; start += CHUNK) {
    if (scanChunk(buffer.subarray(Math.max(0, start - OVERLAP), start + CHUNK))) return true;
  }
  return false;
}

const globCache = new Map<string, RegExp>();

/** `**` any path (incl. `/`), `*` and `?` within one segment; other characters are literal. */
function globRegExp(glob: string): RegExp {
  let regex = globCache.get(glob);
  if (regex) return regex;
  let source = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]!;
    if (char === "*" && glob[index + 1] === "*") {
      index += 1;
      if (glob[index + 1] === "/") { index += 1; source += "(?:.*/)?"; }
      else source += ".*";
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  regex = new RegExp(`^${source}$`);
  globCache.set(glob, regex);
  return regex;
}

/**
 * gitignore-like: a pattern without `/` matches a name at any depth, one with `/` is anchored at the workspace root
 * (a leading `/` is dropped); matching a folder holds back everything inside it.
 */
export function matchesHoldBack(path: string, globs: readonly string[]): boolean {
  const parts = path.split("/").filter(Boolean);
  const prefixes = parts.map((_, index) => parts.slice(0, index + 1).join("/"));
  return globs.some((glob) => {
    const anchored = glob.replace(/\/+$/, "");
    if (!anchored.includes("/")) return parts.some((part) => globRegExp(anchored).test(part));
    const regex = globRegExp(anchored.replace(/^\/+/, ""));
    return prefixes.some((prefix) => regex.test(prefix));
  });
}

/** Held back by its name alone: a secret-looking file name or a `holdBack` glob. */
export function heldByName(path: string, holdBack: readonly string[]): boolean {
  return isSecretName(path) || matchesHoldBack(path, holdBack);
}

export function contentHash(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

export async function fileHash(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Scans a whole regular file in overlapping chunks (no symlink followed); over `SCAN_LIMIT` → true. */
async function scanFile(path: string): Promise<boolean> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const { size } = await handle.stat();
    if (size > SCAN_LIMIT) return true;
    const buffer = Buffer.alloc(CHUNK + OVERLAP);
    let carried = 0;
    for (let position = 0; ;) {
      const { bytesRead } = await handle.read(buffer, carried, CHUNK, position);
      if (bytesRead === 0) return false;
      position += bytesRead;
      if (position > SCAN_LIMIT) return true;
      const filled = carried + bytesRead;
      if (scanChunk(buffer.subarray(0, filled))) return true;
      carried = Math.min(OVERLAP, filled);
      buffer.copy(buffer, 0, filled - carried, filled);
    }
  } finally { await handle.close(); }
}

/**
 * Should `relPath` (a workspace-relative path from `git status`) be held back? `hash` (sha256 of the whole file)
 * is set for an existing regular file, so a notice is sent once per file version. Never returns matched text.
 */
export async function secretCheck(root: string, relPath: string, holdBack: readonly string[]): Promise<{ secret: boolean; hash?: string }> {
  const path = join(root, relPath);
  if (!isWithin(root, path)) return { secret: true };
  const byName = isSecretName(relPath) || matchesHoldBack(relPath, holdBack);
  let regular = false;
  try { regular = (await lstat(path)).isFile(); }
  catch { /* A deleted path: only its name can match. */ }
  if (!regular) return { secret: byName };
  try {
    if (!byName && !await scanFile(path)) return { secret: false };
    return { secret: true, hash: await fileHash(path) };
  } catch {
    // Unreadable: never send what could not be checked.
    return { secret: true };
  }
}
