import { z } from "zod";

function validTimeZone(zone: string): boolean {
  try { new Intl.DateTimeFormat("en", { timeZone: zone }); return true; } catch { return false; }
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** An origin with no path, query or credentials, e.g. `https://board.example.com`; plain http only on a loopback address. */
const publicUrl = z.string().trim().url().max(2_000).transform((value, ctx) => {
  const url = new URL(value);
  const bare = url.username === "" && url.password === "" && url.pathname === "/" && url.search === "" && url.hash === "";
  if (!bare || !(url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname)))) {
    ctx.addIssue({ code: "custom", message: "publicUrl" });
    return z.NEVER;
  }
  return url.origin;
});

const auth = z.union([
  /** `local`: the board on the owner's computer, opened from a keyed link; the visitor is the owner. */
  z.object({ mode: z.literal("local").default("local") }).strict(),
  /**
   * `google`: a board on a server for a team. People sign in with Google and are known by their Google email. The
   * OAuth client's secret is the secret `modules.content.googleClientSecret`; its redirect URI is
   * `<web.publicUrl>/auth/callback`. Setup: DEPLOY.md.
   */
  z.object({
    mode: z.literal("google"),
    clientId: z.string().trim().regex(/^[\w.-]{1,400}\.apps\.googleusercontent\.com$/),
    sessionDays: z.number().int().min(1).max(365).default(30),
  }).strict(),
]);

export const contentSettingsSchema = z.object({
  web: z.object({
    /** 127.0.0.1 on the owner's own computer (FR-006); on a server too, behind a reverse proxy that serves `publicUrl`. */
    host: z.string().trim().min(1).max(253).default("127.0.0.1"),
    port: z.number().int().min(1024).max(65535).default(4710),
    /** The address people open, e.g. `https://board.example.com`. Required with `auth.mode: "google"`. */
    publicUrl: publicUrl.optional(),
  }).strict().default({ host: "127.0.0.1", port: 4710 }),
  /** `embedded`: Postgres inside the module's data folder (PGlite). `server`: a Postgres server at the secret `databaseUrl`. */
  database: z.object({ kind: z.enum(["embedded", "server"]).default("embedded") }).strict().default({ kind: "embedded" }),
  auth: auth.default({ mode: "local" }),
  /** The owner as recorded on approvals and edits. Defaults to the core `ownerName`. */
  owner: z.object({
    email: z.string().trim().toLowerCase().email().default("owner@local"),
    name: z.string().trim().min(1).max(80).optional(),
  }).strict().default({ email: "owner@local" }),
  timeZone: z.string().refine(validTimeZone).default("UTC"),
  maxUploadMegabytes: z.number().int().min(1).max(16_384).default(2_048),
  /** Spec 021 FR-084: under this free part of the disk (percent), elephant files with a source are freed. */
  freeDiskPercent: z.number().int().min(1).max(90).default(15),
  /** Daily backup (FR-026) to a folder that is not on the same disk as the data, e.g. a synced cloud folder. */
  backup: z.object({
    directory: z.string().trim().min(1).max(1_024).optional(),
    keepDays: z.number().int().min(1).max(365).default(14),
  }).strict().default({ keepDays: 14 }),
}).strict().superRefine((settings, ctx) => {
  if (settings.auth.mode !== "google") return;
  // Signed-in people are matched by email, so the owner must be the owner's own Google address.
  if (settings.web.publicUrl === undefined) ctx.addIssue({ code: "custom", path: ["web", "publicUrl"], message: "required with google" });
  if (settings.owner.email === "owner@local") ctx.addIssue({ code: "custom", path: ["owner", "email"], message: "required with google" });
});

export type ContentSettings = z.output<typeof contentSettingsSchema>;
