import { readFile } from "node:fs/promises";
import type { PublishOutcome, RenderedPost } from "../contract.js";
import { describe } from "../../model/reasons.js";
import type { FormatSpan, FormatType, LinkSpan, NetworkCapabilities, Post, PublishablePost, Violation } from "../../model/types.js";
import { BotClient, type BotResult } from "./bot.js";
import { telegramReasons } from "./reasons.js";

/** Limits from the Bot API docs (see RESEARCH.md). Megabyte limits are rounded DOWN to decimal MB (conservative). */
export const TEXT_LIMIT = 4096;
export const CAPTION_LIMIT = 1024;
export const ALBUM_MAX = 10;
export const PHOTO_MAX_BYTES = 10_000_000;
export const VIDEO_MAX_BYTES = 50_000_000;
export const PUBLISH_TIMEOUT_MS = 300_000;

export const CAPABILITIES: NetworkCapabilities = {
  network: "telegram",
  text: { maxChars: TEXT_LIMIT, formats: ["bold", "italic", "underline", "strike", "code", "spoiler"], links: true },
  media: {
    maxItems: ALBUM_MAX, maxPhotos: ALBUM_MAX, maxVideos: ALBUM_MAX, allowMix: true,
    photoMimeTypes: ["image/jpeg", "image/png"], videoMimeTypes: ["video/mp4"],
    maxPhotoBytes: PHOTO_MAX_BYTES, maxVideoBytes: VIDEO_MAX_BYTES, needsPublicUrl: false,
  },
  history: "reader-account",
  stats: { source: "reader-account", metrics: ["views", "forwards", "reactions", "comments"] },
  publishTimeoutMs: PUBLISH_TIMEOUT_MS + 15_000,
};

const ENTITY: Record<FormatType, string> = {
  bold: "bold", italic: "italic", underline: "underline", strike: "strikethrough", code: "code", spoiler: "spoiler",
};

interface Entity { type: string; offset: number; length: number; url?: string }

/** Offsets in `Post` are UTF-16 units, exactly what Telegram entities use. */
export function toEntities(formats: readonly FormatSpan[], links: readonly LinkSpan[]): Entity[] {
  const all: Entity[] = [
    ...formats.map((f) => ({ type: ENTITY[f.type], offset: f.start, length: f.end - f.start })),
    ...links.map((l) => ({ type: "text_link", offset: l.start, length: l.end - l.start, url: l.url })),
  ];
  return all.sort((a, b) => a.offset - b.offset || b.length - a.length);
}

function violation(code: string, detail?: string): Violation {
  const reason = telegramReasons[code];
  const message = reason === undefined ? describe(code) : `${reason.cause} ${reason.fix}`;
  return detail === undefined ? { code, message } : { code, message, detail };
}

const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }): boolean => a.start < b.end && b.start < a.end;

/** Telegram-specific checks beyond the generic ones: caption limit with media, `code` cannot be combined. */
export function validatePost(post: Post): Violation[] {
  const found: Violation[] = [];
  const limit = post.media.length > 0 ? CAPTION_LIMIT : TEXT_LIMIT;
  if (post.text.length > limit) {
    found.push(violation("SOCIAL_TEXT_TOO_LONG", `${post.text.length}/${limit}`));
  }
  const spans = [...post.formats, ...post.links];
  if (post.formats.some((format, i) => format.type === "code" && spans.some((other, j) => i !== j && overlaps(format, other)))) {
    found.push(violation("SOCIAL_FORMAT_UNSUPPORTED", "code+other"));
  }
  if (spans.some((a, i) => spans.slice(i + 1).some((b) =>
    overlaps(a, b) && !(a.start <= b.start && a.end >= b.end) && !(b.start <= a.start && b.end >= a.end)))) {
    found.push(violation("SOCIAL_FORMAT_UNSUPPORTED", "crossing-entities"));
  }
  if (post.links.some((a, i) => post.links.slice(i + 1).some((b) => overlaps(a, b)))) {
    found.push(violation("SOCIAL_FORMAT_UNSUPPORTED", "nested-links"));
  }
  return found;
}

export function renderPost(post: Post): RenderedPost {
  const notes: string[] = [];
  if (post.media.length > 1 && post.text !== "") notes.push("Текст стане підписом альбому й відображатиметься під першим елементом.");
  if (post.media.length > 0 && post.text !== "") notes.push(`З медіа текст не може бути довшим за ${CAPTION_LIMIT} символів.`);
  if (post.links.length > 0) notes.push("Посилання стануть текстовими посиланнями; Telegram може додати попередній перегляд першого посилання.");
  return { text: post.text, formats: post.formats, links: post.links, media: post.media, notes };
}

/** Public link to a post: @username channels have a stable link, numeric ids only open for members. */
export function postUrl(channel: string, messageId: number): string {
  if (channel.startsWith("@")) return `https://t.me/${channel.slice(1)}/${messageId}`;
  return `https://t.me/c/${channel.replace(/^-100/, "")}/${messageId}`;
}

const rejected = (code: string): PublishOutcome => ({ status: "rejected", code });
const unknown = (): PublishOutcome => ({ status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" });

/** Maps a definite Bot API refusal to a fixed code. Descriptions are matched, never returned. */
export function mapApiError(result: Extract<BotResult, { kind: "api_error" }>): string {
  const d = result.description;
  if (result.errorCode === 401) return "SOCIAL_TELEGRAM_BOT_TOKEN_INVALID";
  if (result.errorCode === 429) return "SOCIAL_TELEGRAM_RATE_LIMITED";
  if (result.errorCode === 413 || d.includes("too big") || d.includes("too large")) return "SOCIAL_MEDIA_TOO_LARGE";
  if (result.errorCode === 403 || d.includes("chat not found") || d.includes("not enough rights") || d.includes("no rights") || d.includes("not a member")) {
    return "SOCIAL_TELEGRAM_BOT_NOT_ADMIN";
  }
  if (d.includes("message is too long") || d.includes("caption is too long")) return "SOCIAL_TEXT_TOO_LONG";
  return "SOCIAL_PUBLISH_REJECTED";
}

function messageIds(result: unknown): number[] {
  const list = Array.isArray(result) ? result : [result];
  const ids: number[] = [];
  for (const item of list) {
    const id = typeof item === "object" && item !== null ? (item as { message_id?: unknown }).message_id : undefined;
    if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) ids.push(id);
  }
  return ids;
}

/** Attempts when the connection itself failed (Telegram never saw the request), so a resend cannot duplicate. */
export const UNSENT_ATTEMPTS = 3;

export interface PublishHooks {
  /** Pause before resending an unsent request; the host scheduler, never a local timer. Absent: resend at once. */
  pause?: (attempt: number) => Promise<void>;
  /** Fixed, token-free diagnostics for each request that got no usable answer. */
  report?: (code: string, metadata: Record<string, string | number | boolean>) => void;
}

/**
 * Publishes once (the Bot API has no idempotency key): an ambiguous answer is `unknown` and is never resent.
 * Only a request that never left this machine (DNS, refused, connect timeout) is tried again, at most
 * `UNSENT_ATTEMPTS` times, and ends `rejected` if the network stays down.
 * Files are read BEFORE the request, so a failure to read is a clean `rejected`.
 */
export async function publishPost(bot: BotClient, channel: string, post: PublishablePost, hooks: PublishHooks = {}): Promise<PublishOutcome> {
  const entities = toEntities(post.formats, post.links);
  const withEntities = entities.length > 0 ? { entities: JSON.stringify(entities) } : {};
  let method: string;
  let body: Record<string, unknown> | FormData;

  if (post.media.length === 0) {
    method = "sendMessage";
    body = { chat_id: channel, text: post.text, ...(entities.length > 0 ? { entities } : {}) };
  } else {
    const form = new FormData();
    form.set("chat_id", channel);
    const files: { blob: Blob; name: string }[] = [];
    try {
      for (const item of post.media) {
        const bytes = await readFile(item.path);
        files.push({ blob: new Blob([new Uint8Array(bytes)], { type: item.mimeType }), name: item.kind === "photo" ? "photo" : "video" });
      }
    } catch {
      return rejected("SOCIAL_MEDIA_COPY_FAILED");
    }
    if (post.media.length === 1) {
      const item = post.media[0]!;
      method = item.kind === "photo" ? "sendPhoto" : "sendVideo";
      form.set(item.kind, files[0]!.blob, `${item.kind}.bin`);
      if (post.text !== "") form.set("caption", post.text);
      if (entities.length > 0) form.set("caption_entities", withEntities.entities!);
      if (item.kind === "video") {
        form.set("supports_streaming", "true");
        if (item.durationSeconds !== undefined) form.set("duration", String(Math.max(1, Math.round(item.durationSeconds))));
      }
    } else {
      method = "sendMediaGroup";
      const media = post.media.map((item, index) => ({
        type: item.kind,
        media: `attach://f${index}`,
        ...(item.kind === "video" ? { supports_streaming: true, ...(item.durationSeconds === undefined ? {} : { duration: Math.max(1, Math.round(item.durationSeconds)) }) } : {}),
        ...(index === 0 && post.text !== "" ? { caption: post.text, ...(entities.length > 0 ? { caption_entities: entities } : {}) } : {}),
      }));
      form.set("media", JSON.stringify(media));
      files.forEach((file, index) => form.set(`f${index}`, file.blob, `f${index}.bin`));
    }
    body = form;
  }

  let result: BotResult;
  for (let attempt = 1; ; attempt += 1) {
    result = await bot.call(method, body);
    if (result.kind !== "ambiguous") break;
    try { hooks.report?.("SOCIAL_TELEGRAM_NO_ANSWER", { method, reason: result.reason, sent: result.sent, attempt }); } catch { /* Diagnostics never change the outcome. */ }
    if (result.sent) return unknown();
    if (attempt >= UNSENT_ATTEMPTS) return rejected("SOCIAL_NETWORK_UNREACHABLE");
    try { await hooks.pause?.(attempt); } catch { return rejected("SOCIAL_NETWORK_UNREACHABLE"); }
  }
  if (result.kind === "api_error") return rejected(mapApiError(result));
  const ids = messageIds(result.result);
  // A "success" we cannot read is still ambiguous: the post may be live.
  if (ids.length !== Math.max(1, post.media.length) || new Set(ids).size !== ids.length) return unknown();
  const first = Math.min(...ids);
  return { status: "published", remoteId: String(first), url: postUrl(channel, first) };
}
