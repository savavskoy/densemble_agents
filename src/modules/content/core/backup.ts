import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Db } from "../db/db.js";
import { migrate, TABLES } from "../db/schema.js";

export const BACKUP_FORMAT = "densemble-content-backup/7";
/** Before voice messages: no voices; the new columns take their defaults. */
const BEFORE_VOICES = "densemble-content-backup/6";
/** Before files of elephants (spec 021): the same tables; the new columns take their defaults. */
const BEFORE_FILES = "densemble-content-backup/5";
const BEFORE_QUEUE = "densemble-content-backup/2";
/** Before elephants (schema migration 8): the same tables, without directions, elephants and idea_elephants. */
const BEFORE_ELEPHANTS = "densemble-content-backup/3";
/** Before vertical videos (spec 018): no variants; the new columns take their defaults. */
const BEFORE_VIDEO = "densemble-content-backup/4";

export interface BackupFile { format: string; createdAt: number; tables: Record<string, Record<string, unknown>[]> }

export async function dumpTables(db: Db): Promise<BackupFile> {
  const tables: Record<string, Record<string, unknown>[]> = {};
  for (const table of TABLES) tables[table] = await db.query(`select * from ${table}`);
  return { format: BACKUP_FORMAT, createdAt: Date.now(), tables };
}

/**
 * Daily backup (FR-026): the whole database as one JSON file plus the material files, copied once each, into a folder
 * the owner keeps off the server. Files older than `keepDays` are pruned; materials are never pruned.
 */
export async function backup(db: Db, filesRoot: string, directory: string, keepDays: number, now = Date.now()): Promise<string> {
  await mkdir(join(directory, "files"), { recursive: true });
  const dump = await dumpTables(db);
  const name = `content-backup-${new Date(now).toISOString().slice(0, 10)}.json`;
  const target = join(directory, name);
  await writeFile(`${target}.part`, JSON.stringify(dump));
  await copyFile(`${target}.part`, target);
  await rm(`${target}.part`, { force: true });
  for (const row of [...dump.tables.materials ?? [], ...dump.tables.voices ?? []]) {
    const file = String(row.file);
    const to = join(directory, "files", file);
    try { await stat(to); continue; } catch { /* not copied yet */ }
    await mkdir(dirname(to), { recursive: true });
    await copyFile(join(filesRoot, file), to).catch(() => undefined);
  }
  const limit = now - keepDays * 86_400_000;
  for (const entry of await readdir(directory)) {
    const match = /^content-backup-(\d{4}-\d{2}-\d{2})\.json$/.exec(entry);
    if (match !== null && Date.parse(match[1] as string) < limit) await rm(join(directory, entry), { force: true });
  }
  return target;
}

/**
 * Rows of a backup made before the planning queue (schema migration 7) in today's shape: spaces lose `final_review`, a
 * simple space's posts awaiting approval go back to In work, a team space's posts in final review move to the queue,
 * and members of a team space, who could all approve, start as approvers.
 */
function upgradeQueue(dump: BackupFile): void {
  const kinds = new Map<unknown, unknown>();
  for (const space of dump.tables.spaces ?? []) {
    kinds.set(space.id, space.kind);
    delete space.final_review;
  }
  for (const member of dump.tables.members ?? []) member.approver = kinds.get(member.space_id) === "team";
  for (const post of dump.tables.posts ?? []) {
    if (kinds.get(post.space_id) === "simple" && (post.col === "ready" || post.col === "final")) post.col = "work";
    else if (post.col === "final") post.col = "approved";
  }
}

/** Restores a backup into an empty database and file root. Refuses a database that already has spaces. */
export async function restore(db: Db, filesRoot: string, backupFile: string): Promise<{ tables: number; files: number }> {
  const dump = JSON.parse(await readFile(backupFile, "utf8")) as BackupFile;
  if (dump.format === BEFORE_QUEUE) upgradeQueue(dump);
  else if (![BACKUP_FORMAT, BEFORE_VOICES, BEFORE_FILES, BEFORE_VIDEO, BEFORE_ELEPHANTS].includes(dump.format)) throw new Error("not a content backup");
  await migrate(db);
  const [existing] = await db.query<{ n: number }>("select count(*) as n from spaces");
  if (Number(existing?.n ?? 0) > 0) throw new Error("the database is not empty");
  await db.tx(async (tx) => {
    for (const table of TABLES) {
      for (const row of dump.tables[table] ?? []) {
        const columns = Object.keys(row);
        const values = columns.map((column) => {
          const value = row[column];
          return value !== null && typeof value === "object" ? JSON.stringify(value) : value;
        });
        await tx.query(`insert into ${table} (${columns.join(", ")}) values (${columns.map((_, index) => `$${index + 1}`).join(", ")})`, values);
      }
    }
  });
  let files = 0;
  for (const row of [...dump.tables.materials ?? [], ...dump.tables.voices ?? []]) {
    const file = String(row.file);
    const from = join(dirname(backupFile), "files", file);
    const to = join(filesRoot, file);
    await mkdir(dirname(to), { recursive: true });
    try { await copyFile(from, to); files += 1; } catch { /* missing in the backup */ }
  }
  return { tables: TABLES.length, files };
}
