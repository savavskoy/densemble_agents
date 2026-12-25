import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, join, relative, resolve, isAbsolute, sep } from "node:path";
import { SocialError } from "../../model/reasons.js";

/** A refreshed long-lived token kept by the module itself (core secrets are read-only). */
export interface TokenRecord {
  accessToken: string;
  /** Epoch ms. */
  expiresAt: number;
  /** Epoch ms of the refresh that produced this token. */
  refreshedAt: number;
  /** sha256 of the secrets-file token this record was derived from; a different secret (re-onboarding) wins. */
  baseHash: string;
}

export interface TokenVault {
  read(accountId: string): Promise<TokenRecord | undefined>;
  write(accountId: string, record: TokenRecord): Promise<void>;
}

export const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

function valid(value: unknown): value is TokenRecord {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v["accessToken"] === "string" && v["accessToken"] !== "" && typeof v["expiresAt"] === "number"
    && Number.isFinite(v["expiresAt"]) && typeof v["refreshedAt"] === "number" && Number.isFinite(v["refreshedAt"])
    && v["refreshedAt"] > 0 && v["expiresAt"] > v["refreshedAt"]
    && typeof v["baseHash"] === "string" && /^[a-f0-9]{64}$/.test(v["baseHash"]);
}

/** Which network's file this vault keeps (`<prefix>-<accountId>.token.json`) and the fixed code of its failures. */
export interface VaultNaming { prefix: string; code: string }
const THREADS_NAMING: VaultNaming = { prefix: "threads", code: "SOCIAL_THREADS_TOKEN_STORE_FAILED" };

/** File vault: one JSON file per account, mode 0600 in a 0700 directory, atomic replace. Never logs. */
export class FileTokenVault implements TokenVault {
  private readonly dir: string;
  private readonly naming: VaultNaming;
  constructor(dataDir: string, workspaceRoot?: string, naming: VaultNaming = THREADS_NAMING) {
    this.dir = resolve(dataDir);
    this.naming = naming;
    if (workspaceRoot !== undefined) {
      const rel = relative(resolve(workspaceRoot), this.dir);
      if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) throw new SocialError(this.naming.code);
    }
  }
  private file(accountId: string): string {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(accountId)) throw new SocialError(this.naming.code);
    return join(this.dir, `${this.naming.prefix}-${accountId}.token.json`);
  }
  private async checkPath(path: string): Promise<void> {
    let current = path;
    for (;;) {
      try {
        if ((await lstat(current)).isSymbolicLink()) throw new SocialError(this.naming.code);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  async read(accountId: string): Promise<TokenRecord | undefined> {
    try {
      const target = this.file(accountId);
      await this.checkPath(target);
      const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const info = await file.stat();
        if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o077) !== 0 || info.size > 65536) throw new Error();
        const parsed: unknown = JSON.parse(await file.readFile("utf8"));
        if (!valid(parsed)) throw new Error();
        return parsed;
      } finally { await file.close(); }
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new SocialError(this.naming.code);
    }
  }
  async write(accountId: string, record: TokenRecord): Promise<void> {
    const target = this.file(accountId);
    const temp = `${target}.${randomUUID()}.pending`;
    let created = false;
    try {
      if (!valid(record)) throw new Error();
      await this.checkPath(target);
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      await this.checkPath(target);
      await chmod(this.dir, 0o700);
      const file = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      created = true;
      try {
        await file.writeFile(JSON.stringify(record));
        await file.sync();
      } finally { await file.close(); }
      await rename(temp, target);
      const dir = await open(this.dir, constants.O_RDONLY);
      try { await dir.sync(); } finally { await dir.close(); }
    } catch {
      if (created) await rm(temp, { force: true }).catch(() => undefined);
      throw new SocialError(this.naming.code);
    }
  }
}

/** In-memory vault for tests. */
export class MemoryTokenVault implements TokenVault {
  readonly records = new Map<string, TokenRecord>();
  async read(accountId: string): Promise<TokenRecord | undefined> { return this.records.get(accountId); }
  async write(accountId: string, record: TokenRecord): Promise<void> { this.records.set(accountId, { ...record }); }
}
