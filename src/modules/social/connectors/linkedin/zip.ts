import { open } from "node:fs/promises";
import { createHash } from "node:crypto";
import { crc32, inflateRawSync } from "node:zlib";

/** Minimal read-only ZIP reader (stored and deflate; no ZIP64, no encryption) over node built-ins. */
export class ZipError extends Error {
  constructor() { super("ZIP_UNREADABLE"); this.name = "ZipError"; }
}

interface Entry { name: string; method: number; compressed: number; size: number; offset: number; crc: number }

export interface ZipArchive {
  names(): string[];
  read(name: string, maxBytes: number): Promise<Buffer>;
  sha256(): Promise<string>;
  assertUnchanged(): Promise<void>;
  close(): Promise<void>;
}

export async function looksLikeZip(path: string): Promise<boolean> {
  const handle = await open(path, "r");
  try {
    const head = Buffer.alloc(4);
    const { bytesRead } = await handle.read(head, 0, 4, 0);
    return bytesRead === 4 && head.readUInt32LE(0) === 0x04034b50;
  } finally { await handle.close(); }
}

export async function openZip(path: string): Promise<ZipArchive> {
  const handle = await open(path, "r");
  const fail = async (): Promise<never> => { await handle.close().catch(() => undefined); throw new ZipError(); };
  try {
    const initial = await handle.stat({ bigint: true });
    const size = Number(initial.size);
    const assertUnchanged = async (): Promise<void> => {
      const current = await handle.stat({ bigint: true });
      if (current.size !== initial.size || current.mtimeNs !== initial.mtimeNs || current.ctimeNs !== initial.ctimeNs) throw new ZipError();
    };
    if (size < 22) return await fail();
    const tailLength = Math.min(size, 65_557);
    const tail = Buffer.alloc(tailLength);
    await handle.read(tail, 0, tailLength, size - tailLength);
    let eocd = -1;
    for (let i = tailLength - 22; i >= 0; i -= 1) if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tailLength) { eocd = i; break; }
    if (eocd < 0) return await fail();
    const count = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) return await fail(); // ZIP64
    if (tail.readUInt16LE(eocd + 4) !== 0 || tail.readUInt16LE(eocd + 6) !== 0 || tail.readUInt16LE(eocd + 8) !== count) return await fail();
    if (cdSize > 16 * 1024 * 1024 || cdOffset + cdSize !== size - tailLength + eocd) return await fail();
    const cd = Buffer.alloc(cdSize);
    await handle.read(cd, 0, cdSize, cdOffset);
    const entries = new Map<string, Entry>();
    let pos = 0;
    for (let i = 0; i < count; i += 1) {
      if (pos + 46 > cd.length || cd.readUInt32LE(pos) !== 0x02014b50) return await fail();
      const flags = cd.readUInt16LE(pos + 8);
      const nameLength = cd.readUInt16LE(pos + 28);
      const extraLength = cd.readUInt16LE(pos + 30);
      const commentLength = cd.readUInt16LE(pos + 32);
      if (pos + 46 + nameLength + extraLength + commentLength > cd.length) return await fail();
      const name = cd.subarray(pos + 46, pos + 46 + nameLength).toString("utf8");
      if (entries.has(name) || (flags & 1) !== 0 || name.includes("\0")) return await fail();
      entries.set(name, {
        name, method: cd.readUInt16LE(pos + 10), compressed: cd.readUInt32LE(pos + 20),
        size: cd.readUInt32LE(pos + 24), offset: cd.readUInt32LE(pos + 42), crc: cd.readUInt32LE(pos + 16),
      });
      pos += 46 + nameLength + extraLength + commentLength;
    }
    if (pos !== cd.length) return await fail();
    return {
      names: () => [...entries.keys()],
      assertUnchanged,
      async sha256() {
        await assertUnchanged();
        const hash = createHash("sha256");
        const chunk = Buffer.alloc(Math.min(size, 1024 * 1024));
        for (let offset = 0; offset < size;) {
          const length = Math.min(chunk.length, size - offset);
          const { bytesRead } = await handle.read(chunk, 0, length, offset);
          if (bytesRead !== length) throw new ZipError();
          hash.update(chunk.subarray(0, bytesRead));
          offset += bytesRead;
        }
        await assertUnchanged();
        return hash.digest("hex");
      },
      async read(name, maxBytes) {
        const entry = entries.get(name);
        if (entry === undefined || entry.size > maxBytes || entry.compressed > maxBytes) throw new ZipError();
        const local = Buffer.alloc(30);
        await handle.read(local, 0, 30, entry.offset);
        if (local.readUInt32LE(0) !== 0x04034b50) throw new ZipError();
        const start = entry.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
        if (start + entry.compressed > cdOffset || local.readUInt16LE(8) !== entry.method || (local.readUInt16LE(6) & 1) !== 0) throw new ZipError();
        const raw = Buffer.alloc(entry.compressed);
        await handle.read(raw, 0, entry.compressed, start);
        try {
          const result = entry.method === 0 ? raw : entry.method === 8 ? inflateRawSync(raw, { maxOutputLength: maxBytes }) : undefined;
          if (result === undefined || result.length !== entry.size || crc32(result) !== entry.crc) throw new ZipError();
          return result;
        } catch { throw new ZipError(); }
      },
      close: () => handle.close(),
    };
  } catch (error) {
    if (error instanceof ZipError) throw error;
    await handle.close().catch(() => undefined);
    throw new ZipError();
  }
}
