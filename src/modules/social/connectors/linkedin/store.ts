import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { z } from "zod";
import { archiveSha256Schema } from "./options.js";

const historySchema = z.object({
  remoteId: z.string(),
  publishedAt: z.number(),
  text: z.string(),
  url: z.string().optional(),
  media: z.array(z.object({ kind: z.string() })),
  sourceArchiveSha256: archiveSha256Schema.optional(),
});
const statSchema = z.object({
  remoteId: z.string(),
  takenAt: z.number(),
  publishedAt: z.number().optional(),
  metrics: z.record(z.string(), z.number()),
});
export const exportDataSchema = z.object({
  v: z.literal(1),
  posts: z.record(z.string(), historySchema),
  stats: z.array(statSchema),
});
export type ExportData = z.infer<typeof exportDataSchema>;

export const emptyData = (): ExportData => ({ v: 1, posts: {}, stats: [] });

/** Where imported export data lives. Only ever replaced by a strictly larger merge of the old data (never loses rows). */
export interface ExportStore {
  load(): Promise<ExportData>;
  save(data: ExportData): Promise<void>;
}

export function memoryExportStore(): ExportStore {
  let data = emptyData();
  return { load: async () => structuredClone(data), save: async (next) => { data = structuredClone(next); } };
}

/** JSON file with atomic replace (write temp file, then rename). */
export function fileExportStore(path: string): ExportStore {
  return {
    async load() {
      let raw: string;
      try { raw = await readFile(path, "utf8"); } catch (error) {
        if ((error as { code?: string }).code === "ENOENT") return emptyData();
        throw error;
      }
      return exportDataSchema.parse(JSON.parse(raw));
    },
    async save(data) {
      await mkdir(dirname(path), { recursive: true });
      const tmp = `${path}.${randomUUID()}.pending`;
      try {
        await writeFile(tmp, JSON.stringify(exportDataSchema.parse(data)), { encoding: "utf8", mode: 0o600, flag: "wx" });
        await rename(tmp, path);
      } finally { await unlink(tmp).catch(() => undefined); }
    },
  };
}
