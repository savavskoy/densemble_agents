import { z } from "zod";

function validTimeZone(zone: string): boolean {
  try { new Intl.DateTimeFormat("en", { timeZone: zone }); return true; } catch { return false; }
}

export const contentSettingsSchema = z.object({
  web: z.object({
    /** 127.0.0.1 on the owner's own computer (FR-006). */
    host: z.string().trim().min(1).max(253).default("127.0.0.1"),
    port: z.number().int().min(1024).max(65535).default(4710),
  }).strict().default({ host: "127.0.0.1", port: 4710 }),
  /** `embedded`: Postgres inside the module's data folder (PGlite). `server`: a Postgres server at the secret `databaseUrl`. */
  database: z.object({ kind: z.enum(["embedded", "server"]).default("embedded") }).strict().default({ kind: "embedded" }),
  /** `local`: the board on the owner's computer, opened from a keyed link; the visitor is the owner. */
  auth: z.object({ mode: z.literal("local").default("local") }).strict().default({ mode: "local" }),
  /** The owner as recorded on approvals and edits. Defaults to the core `ownerName`. */
  owner: z.object({
    email: z.string().trim().toLowerCase().email().default("owner@local"),
    name: z.string().trim().min(1).max(80).optional(),
  }).strict().default({ email: "owner@local" }),
  timeZone: z.string().refine(validTimeZone).default("UTC"),
  maxUploadMegabytes: z.number().int().min(1).max(16_384).default(2_048),
  /** Daily backup (FR-026) to a folder that is not on the same disk as the data, e.g. a synced cloud folder. */
  backup: z.object({
    directory: z.string().trim().min(1).max(1_024).optional(),
    keepDays: z.number().int().min(1).max(365).default(14),
  }).strict().default({ keepDays: 14 }),
}).strict();

export type ContentSettings = z.output<typeof contentSettingsSchema>;
