import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { MediaStoreRegistry } from "../media/store.js";
import { register as registerR2 } from "../media/r2/index.js";
import { SocialError } from "../model/reasons.js";
import { NetworkRegistry } from "./contract.js";
import { fileExportStore, register as registerLinkedIn, type HttpFailure } from "./linkedin/index.js";
import { register as registerTelegram, type ExportStore, type FloodStore } from "./telegram/index.js";
import { register as registerThreads } from "./threads/index.js";
import { register as registerInstagram } from "./instagram/index.js";
import { register as registerYouTube } from "./youtube/index.js";
import { register as registerTikTok } from "./tiktok/index.js";
import type { ScheduledOperations } from "../core/operations.js";

const entrySchema = z.object({
  remoteId: z.string(), publishedAt: z.number(), text: z.string(), url: z.string().optional(),
  media: z.array(z.object({ kind: z.string(), durationSeconds: z.number().optional(), bytes: z.number().optional() })),
});
const floodSchema = z.record(z.string(), z.number());

function readJson(path: string): unknown {
  let raw: string;
  try { raw = readFileSync(path, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new SocialError("SOCIAL_STORAGE_FAILED");
  }
  try { return JSON.parse(raw); } catch { throw new SocialError("SOCIAL_STORAGE_FAILED"); }
}

function writeJson(path: string, data: unknown): void {
  try {
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(data), { mode: 0o600 });
    renameSync(temp, path);
  } catch { throw new SocialError("SOCIAL_STORAGE_FAILED"); }
}

/** Telegram Desktop export entries kept in a JSON file (synchronous, as the connector's `ExportStore` is). */
export function fileTelegramExportStore(path: string): ExportStore {
  return {
    load() {
      const raw = readJson(path);
      if (raw === undefined) return [];
      const parsed = z.array(entrySchema).safeParse(raw);
      if (!parsed.success) throw new SocialError("SOCIAL_STORAGE_FAILED");
      return parsed.data.map((entry) => ({ remoteId: entry.remoteId, publishedAt: entry.publishedAt, text: entry.text,
        ...(entry.url === undefined ? {} : { url: entry.url }),
        media: entry.media.map((item) => ({ kind: item.kind, ...(item.durationSeconds === undefined ? {} : { durationSeconds: item.durationSeconds }),
          ...(item.bytes === undefined ? {} : { bytes: item.bytes }) })) }));
    },
    save(entries) { writeJson(path, entries); },
  };
}

/** A corrupt flood-wait file must not cause another request before Telegram's required pause. */
export function fileFloodStore(path: string): FloodStore {
  const read = (): Record<string, number> => {
    const raw = readJson(path);
    if (raw === undefined) return {};
    const parsed = floodSchema.safeParse(raw);
    if (!parsed.success) throw new SocialError("SOCIAL_STORAGE_FAILED");
    return parsed.data;
  };
  return {
    get: (accountId) => read()[accountId],
    set(accountId, until) { writeJson(path, { ...read(), [accountId]: until }); },
  };
}

const FAILURE_LOG_BYTES = 1_048_576;

/**
 * Appends failed network answers (already redacted: no token, no signed URLs) as JSON lines to a local file the owner
 * can read; the host log only gets a fixed code, since host diagnostics carry no text. One previous file is kept.
 */
export function failureLog(path: string, report?: (code: string, metadata: Record<string, string | number | boolean>) => void) {
  return (accountId: string, failure: HttpFailure): void => {
    try {
      mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
      try { if (statSync(path).size > FAILURE_LOG_BYTES) renameSync(path, `${path}.1`); } catch { /* no file yet */ }
      appendFileSync(path, `${JSON.stringify({ time: new Date().toISOString(), account: accountId, ...failure })}\n`, { mode: 0o600 });
    } catch { /* the log is best effort */ }
    report?.("LINKEDIN_HTTP_ERROR", {});
  };
}

/**
 * The module's own registries for one start: the built-in networks and the Cloudflare R2 media store, with
 * everything that must survive a restart kept under `dataPath` (never inside a workspace). Built per start, so a
 * second start (tests, reload) never hits "already registered".
 */
export function createBuiltinRegistries(dataPath: string, timing: Pick<ScheduledOperations, "waitUntil" | "deadline">,
  report?: (code: string, metadata: Record<string, string | number | boolean>) => void): { networks: NetworkRegistry; mediaStores: MediaStoreRegistry } {
  const networks = new NetworkRegistry();
  const mediaStores = new MediaStoreRegistry();
  registerTelegram(networks, {
    ...timing,
    ...(report === undefined ? {} : { report }),
    exportStore: (accountId) => fileTelegramExportStore(join(dataPath, `telegram-${accountId}-export.json`)),
    floodStore: fileFloodStore(join(dataPath, "telegram-flood.json")),
  });
  registerThreads(networks, { ...timing, dataDir: join(dataPath, "tokens") });
  registerInstagram(networks, { ...timing, dataDir: join(dataPath, "tokens") });
  registerYouTube(networks, timing);
  registerTikTok(networks, { ...timing, dataDir: join(dataPath, "tokens") });
  registerLinkedIn(networks, {
    ...timing,
    exportStore: (env) => fileExportStore(join(dataPath, `linkedin-${env.account.id}.json`)),
    httpFailure: failureLog(join(dataPath, "linkedin-errors.log"), report),
  });
  registerR2(mediaStores, { deadline: timing.deadline });
  return { networks, mediaStores };
}
