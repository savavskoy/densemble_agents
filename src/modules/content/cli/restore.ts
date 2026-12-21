#!/usr/bin/env node
// Restores a daily backup (FR-026) into an empty board: `npm run content-restore -- <backup.json> <module data folder>`,
// or into a Postgres server with CONTENT_DATABASE_URL set. Stop Densemble first.
import { join } from "node:path";
import { restore } from "../core/backup.js";
import { openEmbedded, openServer } from "../db/db.js";

const [backupFile, dataPath] = process.argv.slice(2);
if (backupFile === undefined || dataPath === undefined) {
  process.stderr.write("usage: content-restore <content-backup-YYYY-MM-DD.json> <module data folder, e.g. data/modules/content>\n");
  process.exit(2);
}
const url = process.env.CONTENT_DATABASE_URL;
const db = url === undefined ? await openEmbedded(join(dataPath, "db")) : await openServer(url);
try {
  const result = await restore(db, join(dataPath, "files"), backupFile);
  process.stdout.write(`restored ${result.tables} tables and ${result.files} files\n`);
} catch (error) {
  process.stderr.write(`restore failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
} finally {
  await db.close();
}
