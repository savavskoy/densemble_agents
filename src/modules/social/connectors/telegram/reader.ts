import { readFile, stat } from "node:fs/promises";
import { z } from "zod";
import type { HistoryEntry } from "../contract.js";
import { SocialError } from "../../model/reasons.js";
import { postUrl } from "./publisher.js";

/** Why the reader cannot work. Mapped to fixed codes by the connector. */
export type ReaderFailure = "flood_wait" | "session_lost" | "banned" | "not_member" | "followers_unavailable" | "network" | "other";

export class TelegramReaderError extends Error {
  readonly kind: ReaderFailure;
  readonly retryAfterSeconds: number | undefined;
  constructor(kind: ReaderFailure, retryAfterSeconds?: number) {
    super(`TELEGRAM_READER_${kind.toUpperCase()}`);
    this.kind = kind;
    this.retryAfterSeconds = retryAfterSeconds;
    this.name = "TelegramReaderError";
  }
}

export interface ReaderPost {
  messageId: number;
  /** Epoch ms. */
  date: number;
  text: string;
  /** Messages of one album share this id. */
  groupId?: string;
  /** Service messages advance pagination but are never exported as posts. */
  service?: boolean;
  views?: number;
  forwards?: number;
  /** Sum of all reaction counts; absent when the network sent none. */
  reactions?: number;
  /** Comment count; absent when comments are not enabled. */
  comments?: number;
  media: { kind: string; durationSeconds?: number; bytes?: number }[];
}

/**
 * The only door to MTProto. The library behind it is replaceable; implementations must read only (never send),
 * make few small requests and throw `TelegramReaderError`, never raw library errors.
 */
export interface TelegramReader {
  /** Cheap liveness check: session valid and the channel visible. */
  check(): Promise<void>;
  /** One page of posts, newest first, strictly older than `beforeId` when given. */
  fetchPage(page: { beforeId?: number; beforeDate?: number; limit: number }): Promise<ReaderPost[]>;
  /** Optional channel participant count; never requests administrator-only analytics. */
  readFollowers?(): Promise<number | undefined>;
  close(): Promise<void>;
}

export interface ReaderCredentials { apiId: number; apiHash: string; session: string }
export type ReaderFactory = (credentials: ReaderCredentials, channel: string) => TelegramReader;

// ---- GramJS adapter (library `telegram`, loaded lazily so tests and publishing never touch it) -----------

const BAN_ERRORS = ["USER_DEACTIVATED_BAN", "USER_DEACTIVATED", "PHONE_NUMBER_BANNED"];
const SESSION_ERRORS = ["AUTH_KEY_UNREGISTERED", "AUTH_KEY_INVALID", "SESSION_REVOKED", "SESSION_EXPIRED", "AUTH_KEY_DUPLICATED"];
const MEMBER_ERRORS = ["CHANNEL_PRIVATE", "CHANNEL_INVALID", "USERNAME_NOT_OCCUPIED", "USERNAME_INVALID", "PEER_ID_INVALID", "CHAT_ID_INVALID", "USER_BANNED_IN_CHANNEL"];

export function mapLibraryError(error: unknown): TelegramReaderError {
  if (error instanceof TelegramReaderError) return error;
  const e = error as { errorMessage?: unknown; message?: unknown; seconds?: unknown; code?: unknown } | null;
  const text = `${typeof e?.errorMessage === "string" ? e.errorMessage : ""} ${typeof e?.message === "string" ? e.message : ""}`.toUpperCase();
  const flood = /FLOOD(?:_PREMIUM)?_WAIT_?(\d+)?/.exec(text);
  if (flood !== null || typeof e?.seconds === "number") {
    const seconds = typeof e?.seconds === "number" ? e.seconds : flood?.[1] !== undefined ? Number(flood[1]) : 60;
    return new TelegramReaderError("flood_wait", seconds);
  }
  if (BAN_ERRORS.some((m) => text.includes(m))) return new TelegramReaderError("banned");
  if (SESSION_ERRORS.some((m) => text.includes(m))) return new TelegramReaderError("session_lost");
  if (MEMBER_ERRORS.some((m) => text.includes(m))) return new TelegramReaderError("not_member");
  if (/ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|TIMEOUT|CONNECTION|NETWORK/.test(text)) return new TelegramReaderError("network");
  return new TelegramReaderError("other");
}

interface GramMessage {
  className?: string; id: number; date: number; message?: string; groupedId?: { toString(): string };
  views?: number; forwards?: number;
  replies?: { comments?: boolean; replies?: number };
  reactions?: { results?: { count?: number }[] };
  media?: { className?: string; document?: { size?: unknown; attributes?: { className?: string; duration?: number }[] } };
}
interface GramClient {
  connect(): Promise<unknown>; disconnect(): Promise<unknown>; setLogLevel(level: unknown): void;
  getMe(): Promise<unknown>; getEntity(entity: string): Promise<unknown>;
  getDialogs(params: { limit: number }): Promise<unknown>;
  getMessages(entity: unknown, params: { limit: number; offsetId?: number; offsetDate?: number; waitTime: number }): Promise<GramMessage[]>;
}

function mediaOf(message: GramMessage): ReaderPost["media"] {
  const media = message.media;
  if (media === undefined || media === null) return [];
  if (media.className === "MessageMediaPhoto") return [{ kind: "photo" }];
  if (media.className === "MessageMediaDocument") {
    const video = media.document?.attributes?.find((a) => a.className === "DocumentAttributeVideo");
    const size = Number(media.document?.size);
    return [{ kind: video === undefined ? "document" : "video",
      ...(video?.duration === undefined ? {} : { durationSeconds: video.duration }), ...(Number.isFinite(size) ? { bytes: size } : {}) }];
  }
  return [{ kind: "other" }];
}

/**
 * Reader on GramJS (`telegram` 2.26.22). Read-only: it only calls getMe, getEntity, getDialogs and getMessages.
 * Library flood auto-sleep is disabled so a flood wait surfaces at once and is respected by the connector.
 */
export function createGramJsReader(credentials: ReaderCredentials, channel: string): TelegramReader {
  let client: GramClient | undefined;
  let entity: unknown;
  let closed = false;

  async function connected(): Promise<GramClient> {
    if (closed) throw new TelegramReaderError("network");
    if (client !== undefined) return client;
    try {
      const lib = await import("telegram");
      const created = new lib.TelegramClient(new lib.sessions.StringSession(credentials.session), credentials.apiId, credentials.apiHash, {
        connectionRetries: 1, requestRetries: 1, floodSleepThreshold: 0, autoReconnect: false,
      }) as unknown as GramClient;
      created.setLogLevel("none");
      client = created;
      await created.connect();
      if (closed) {
        await created.disconnect().catch(() => undefined);
        throw new TelegramReaderError("network");
      }
      const me = await created.getMe() as { id?: unknown; bot?: boolean; deleted?: boolean } | null;
      if (closed) throw new TelegramReaderError("network");
      if (me == null || me.bot === true || me.deleted === true || !/^[1-9]\d*$/.test(String(me.id))) {
        throw new TelegramReaderError("session_lost");
      }
      return created;
    } catch (error) { throw mapLibraryError(error); }
  }

  async function resolve(c: GramClient): Promise<unknown> {
    if (closed) throw new TelegramReaderError("network");
    if (entity !== undefined) return entity;
    let resolved: unknown;
    try { resolved = await c.getEntity(channel); } catch (first) {
      // Only a missing local access-hash cache justifies another read. Never retry a flood/ban/session error.
      if (closed || !channel.startsWith("-100") || !(first instanceof Error) ||
        !/could not find the input entity/i.test(first.message)) throw first;
      await c.getDialogs({ limit: 100 }); // fills the access-hash cache for a numeric id
      if (closed) throw new TelegramReaderError("network");
      resolved = await c.getEntity(channel);
    }
    if (closed) throw new TelegramReaderError("network");
    const info = resolved as { id?: unknown; broadcast?: boolean; megagroup?: boolean; left?: boolean } | null;
    if (info === null || info.broadcast !== true || info.megagroup === true || info.left === true ||
      !/^[1-9]\d*$/.test(String(info.id)) ||
      (channel.startsWith("-100") && String(info.id) !== normalizeChannelId(channel))) {
      throw new TelegramReaderError("not_member");
    }
    entity = resolved;
    return entity;
  }

  return {
    async check() {
      try { const c = await connected(); await resolve(c); } catch (error) { throw mapLibraryError(error); }
    },
    async readFollowers() {
      try {
        const c = await connected();
        const info = await resolve(c) as { participantsCount?: unknown };
        return typeof info.participantsCount === "number" && Number.isSafeInteger(info.participantsCount) && info.participantsCount >= 0
          ? info.participantsCount : undefined;
      } catch (error) { throw mapLibraryError(error); }
    },
    async fetchPage({ beforeId, beforeDate, limit }) {
      try {
        const c = await connected();
        const messages = await c.getMessages(await resolve(c), { limit, waitTime: 0,
          ...(beforeId === undefined ? {} : { offsetId: beforeId }),
          ...(beforeDate === undefined ? {} : { offsetDate: Math.floor(beforeDate / 1000) + 1 }) });
        return messages.filter((m) => Number.isSafeInteger(m.id) && m.id > 0).map((m): ReaderPost => {
          const reactions = m.reactions?.results?.reduce((sum, r) => sum + (r.count ?? 0), 0);
          return {
            messageId: m.id, date: m.date * 1000, text: m.message ?? "",
            ...(m.className === "Message" ? {} : { service: true }),
            ...(m.groupedId === undefined ? {} : { groupId: m.groupedId.toString() }),
            ...(typeof m.views === "number" ? { views: m.views } : {}),
            ...(typeof m.forwards === "number" ? { forwards: m.forwards } : {}),
            ...(m.reactions !== undefined && reactions !== undefined ? { reactions } : {}),
            ...(m.replies?.comments === true && typeof m.replies.replies === "number" ? { comments: m.replies.replies } : {}),
            media: mediaOf(m),
          };
        });
      } catch (error) { throw mapLibraryError(error); }
    },
    async close() {
      closed = true;
      const c = client; client = undefined; entity = undefined;
      if (c !== undefined) await c.disconnect().catch(() => undefined);
    },
  };
}

// ---- Telegram Desktop export (result.json) ------------------------------------------------------------------

const exportSchema = z.object({
  type: z.string(),
  id: z.union([z.number(), z.string()]),
  messages: z.array(z.record(z.string(), z.unknown())),
}).passthrough();

const MAX_EXPORT_BYTES = 200_000_000;

export function normalizeChannelId(id: string | number): string {
  return String(id).replace(/^-100/, "").replace(/^-/, "");
}

function flatten(text: unknown): string {
  if (typeof text === "string") return text;
  if (!Array.isArray(text)) return "";
  return text.map((part) => typeof part === "string" ? part : typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "").join("");
}

function exportMedia(message: Record<string, unknown>): HistoryEntry["media"] {
  const num = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) ? v : undefined;
  if (typeof message["photo"] === "string") { const b = num(message["photo_file_size"]); return [{ kind: "photo", ...(b === undefined ? {} : { bytes: b }) }]; }
  if (typeof message["file"] === "string") {
    const kind = message["media_type"] === "video_file" ? "video" : typeof message["media_type"] === "string" ? message["media_type"] : "document";
    const b = num(message["file_size"]); const d = num(message["duration_seconds"]);
    return [{ kind, ...(d === undefined ? {} : { durationSeconds: d }), ...(b === undefined ? {} : { bytes: b }) }];
  }
  return [];
}

/**
 * Parses a Telegram Desktop channel export and checks it belongs to `expectedNumericId` (the channel's id with
 * or without the -100 prefix). Errors carry fixed codes only, never paths or content.
 */
export async function parseExport(file: string, expectedNumericId: string, channel: string): Promise<HistoryEntry[]> {
  let raw: string;
  try {
    if ((await stat(file)).size > MAX_EXPORT_BYTES) throw new Error("big");
    raw = await readFile(file, "utf8");
  } catch { throw new SocialError("SOCIAL_TELEGRAM_EXPORT_INVALID"); }
  let parsed: z.infer<typeof exportSchema>;
  try { parsed = exportSchema.parse(JSON.parse(raw)); } catch { throw new SocialError("SOCIAL_TELEGRAM_EXPORT_INVALID"); }
  if (!["public_channel", "private_channel"].includes(parsed.type)) throw new SocialError("SOCIAL_TELEGRAM_EXPORT_MISMATCH");
  if (!/^(?:-100)?[1-9]\d*$/.test(String(parsed.id)) ||
    (typeof parsed.id === "number" && !Number.isSafeInteger(parsed.id))) throw new SocialError("SOCIAL_TELEGRAM_EXPORT_INVALID");
  if (normalizeChannelId(parsed.id) !== normalizeChannelId(expectedNumericId)) throw new SocialError("SOCIAL_TELEGRAM_EXPORT_MISMATCH");
  const entries: HistoryEntry[] = [];
  const ids = new Set<number>();
  for (const message of parsed.messages) {
    if (message["type"] === "service") continue;
    if (message["type"] !== "message" || typeof message["id"] !== "number" ||
      !Number.isSafeInteger(message["id"]) || message["id"] <= 0) throw new SocialError("SOCIAL_TELEGRAM_EXPORT_INVALID");
    const unix = Number(message["date_unixtime"]);
    const date = message["date"];
    const publishedAt = Number.isFinite(unix) && unix > 0 ? unix * 1000
      : typeof date === "string" && /(?:Z|[+-]\d\d:\d\d)$/.test(date) ? Date.parse(date) : NaN;
    if (!Number.isFinite(publishedAt) || publishedAt <= 0 ||
      (typeof message["text"] !== "string" && !Array.isArray(message["text"]))) throw new SocialError("SOCIAL_TELEGRAM_EXPORT_INVALID");
    if (Array.isArray(message["text"]) && message["text"].some((part: unknown) =>
      typeof part !== "string" && (typeof part !== "object" || part === null || typeof (part as { text?: unknown }).text !== "string"))) {
      throw new SocialError("SOCIAL_TELEGRAM_EXPORT_INVALID");
    }
    if (ids.has(message["id"])) throw new SocialError("SOCIAL_TELEGRAM_EXPORT_INVALID");
    ids.add(message["id"]);
    entries.push({ remoteId: String(message["id"]), publishedAt, text: flatten(message["text"]), url: postUrl(channel, message["id"]), media: exportMedia(message) });
  }
  return entries;
}

/** Where imported export entries live between connector instances (the lead may plug persistent storage). */
export interface ExportStore { load(): HistoryEntry[]; save(entries: HistoryEntry[]): void }

const memoryExports = new Map<string, HistoryEntry[]>();
export function memoryExportStore(accountId: string): ExportStore {
  return { load: () => memoryExports.get(accountId) ?? [], save: (entries) => { memoryExports.set(accountId, entries); } };
}
export function resetMemoryExports(): void { memoryExports.clear(); }
