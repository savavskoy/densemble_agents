import { z } from "zod";
import type { AccountStats, Connector, ConnectorEnv, ConnectorFactory, HealthReport, HistoryEntry, NetworkRegistry, Period, PublishOutcome, RenderedPost, StatsEntry } from "../contract.js";
import { checkAgainst, violation } from "../../core/check.js";
import { SocialError, codeOf } from "../../model/reasons.js";
import type { CapabilityHealth, NetworkCapabilities, Post, PublishablePost, PublishMedia, Violation } from "../../model/types.js";
import { asNumber, asRecord, asString, type FetchLike } from "../threads/api.js";
import type { TokenVault } from "../threads/vault.js";
import { plainDeadline, putRange, type RequestDeadline } from "../upload.js";
import { TikTokApi } from "./api.js";
import { SECRET_NAMES, TikTokFileTokenVault, TikTokSessions } from "./session.js";

export { TIKTOK_REASONS } from "./reasons.js";

export const NETWORK = "tiktok";
const MINUTE = 60_000;
const DAY_MS = 86_400_000;
const MIB = 1024 * 1024;
/** Up to this size a video goes in one piece; above it in pieces of `CHUNK`, the last one also taking the remainder. */
const SINGLE_MAX = 64 * MIB;
const CHUNK = 32 * MIB;
const UPLOAD_MS = 55 * MINUTE; // the upload address lives one hour
const STATUS_MS = 15 * MINUTE;
const POLL_MS = 15_000;
const PUBLIC_ID_POLLS = 8;
const MAX_PAGES = 250; // 5000 videos

export const TIKTOK_CAPABILITIES: NetworkCapabilities = {
  network: NETWORK,
  text: { maxChars: 2_200, formats: [], links: true },
  media: {
    maxItems: 1, maxPhotos: 0, maxVideos: 1, allowMix: false, photoMimeTypes: [],
    videoMimeTypes: ["video/mp4", "video/quicktime", "video/webm"],
    maxPhotoBytes: 0, maxVideoBytes: 4 * 1024 * MIB, maxVideoSeconds: 600, needsPublicUrl: false,
  },
  history: "network",
  stats: { source: "network", metrics: ["views", "likes", "comments", "shares", "followers_count"] },
  publishTimeoutMs: UPLOAD_MS + STATUS_MS + 5 * MINUTE,
};

const interactions = { disableComment: z.boolean().default(false), disableDuet: z.boolean().default(false), disableStitch: z.boolean().default(false) };
/** `privacy` has no default: TikTok requires the account's owner to choose it. */
const optionsSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("draft") }).strict(),
  z.object({ mode: z.literal("direct"), privacy: z.enum(["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "FOLLOWER_OF_CREATOR", "SELF_ONLY"]), ...interactions }).strict(),
]);
type Settings = z.output<typeof optionsSchema>;

export interface TikTokOptions {
  fetch?: FetchLike;
  /** Directory for the refreshed-token file (outside the workspace). Without it access cannot be refreshed. */
  dataDir?: string;
  vault?: TokenVault;
  waitUntil?: (at: number) => Promise<void>;
  deadline?: RequestDeadline;
  requestTimeoutMs?: number;
}

const rejected = (code: string): PublishOutcome => ({ status: "rejected", code });
const UNKNOWN: PublishOutcome = { status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" };

/** Inclusive byte ranges of the pieces, in order. */
export function chunks(bytes: number): { size: number; ranges: { start: number; end: number }[] } {
  if (bytes <= SINGLE_MAX) return { size: bytes, ranges: [{ start: 0, end: bytes - 1 }] };
  const count = Math.floor(bytes / CHUNK);
  return { size: CHUNK, ranges: Array.from({ length: count }, (_, index) => ({ start: index * CHUNK, end: index === count - 1 ? bytes - 1 : (index + 1) * CHUNK - 1 })) };
}

function failCode(reason: string | undefined): string {
  if (reason?.startsWith("spam_risk") === true) return "SOCIAL_TIKTOK_SPAM_LIMIT";
  if (reason === "auth_removed") return "SOCIAL_CREDENTIALS_EXPIRED";
  if (["duration_check_failed", "file_format_check_failed", "frame_rate_check_failed", "picture_size_check_failed"].includes(reason ?? "")) return "SOCIAL_TIKTOK_VIDEO_REFUSED";
  return "SOCIAL_PUBLISH_REJECTED";
}

class TikTokConnector implements Connector {
  readonly network = NETWORK;
  private readonly env: ConnectorEnv;
  private readonly options: TikTokOptions;
  private readonly settings: Settings;
  private readonly sessions: TikTokSessions;
  private readonly fetch: FetchLike;
  private readonly deadline: RequestDeadline;
  private readonly api: TikTokApi;

  constructor(env: ConnectorEnv, options: TikTokOptions, settings: Settings, sessions: TikTokSessions) {
    this.env = env;
    this.options = options;
    this.settings = settings;
    this.sessions = sessions;
    this.fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.deadline = options.deadline ?? plainDeadline;
    this.api = new TikTokApi({ fetch: this.fetch, deadline: this.deadline, requestTimeoutMs: options.requestTimeoutMs ?? 30_000 });
  }

  capabilities(): NetworkCapabilities { return TIKTOK_CAPABILITIES; }

  validate(post: Post): Violation[] {
    const found: Violation[] = [];
    if (!post.media.some((item) => item.kind === "video")) found.push(violation("SOCIAL_TIKTOK_VIDEO_REQUIRED"));
    // TikTok counts UTF-16 units, so an emoji takes two.
    if (post.text.length > TIKTOK_CAPABILITIES.text.maxChars && [...post.text].length <= TIKTOK_CAPABILITIES.text.maxChars) {
      found.push(violation("SOCIAL_TEXT_TOO_LONG", `${post.text.length}/${TIKTOK_CAPABILITIES.text.maxChars}`));
    }
    return found;
  }

  render(post: Post): RenderedPost {
    const notes = [this.settings.mode === "draft"
      ? "Відео прийде у «Вхідні» застосунку TikTok; підпис треба вставити й опублікувати там."
      : `Відео вийде одразу, доступ: ${this.settings.privacy}.`];
    if (post.links.length > 0 || /https?:\/\//.test(post.text)) notes.push("Посилання в підписі TikTok не клікабельні.");
    if (post.formats.length > 0) notes.push("TikTok не підтримує форматування тексту: воно буде відкинуто.");
    return { text: post.text, formats: [], links: post.links, media: post.media, notes };
  }

  private async token(): Promise<string> { return (await this.sessions.record(this.env, this.api)).accessToken; }

  async renew(): Promise<{ expiresAt?: number }> {
    const record = await this.sessions.record(this.env, this.api, 7 * DAY_MS);
    return { expiresAt: record.refreshExpiresAt };
  }

  // ---- publishing ----

  /** The core calls this once per post; TikTok acts only on a complete upload, so failures before its last piece are rejections. */
  async publish(post: PublishablePost): Promise<PublishOutcome> {
    if (checkAgainst(post, TIKTOK_CAPABILITIES).length > 0 || this.validate(post).length > 0) return rejected("SOCIAL_POST_INVALID");
    const file = post.media[0]!;
    const { size, ranges } = chunks(file.bytes);
    const source = { source: "FILE_UPLOAD", video_size: file.bytes, chunk_size: size, total_chunk_count: ranges.length };
    let started: Record<string, unknown>;
    let username: string | undefined;
    try {
      const token = await this.token();
      if (this.settings.mode === "draft") started = await this.api.call("POST", "/post/publish/inbox/video/init/", token, { source_info: source });
      else {
        const creator = await this.api.call("POST", "/post/publish/creator_info/query/", token);
        username = asString(creator["creator_username"]);
        const levels = creator["privacy_level_options"];
        if (!Array.isArray(levels) || !levels.includes(this.settings.privacy)) return rejected("SOCIAL_TIKTOK_PRIVACY_NOT_ALLOWED");
        const longest = asNumber(creator["max_video_post_duration_sec"]);
        if (longest !== undefined && file.durationSeconds !== undefined && file.durationSeconds > longest) return rejected("SOCIAL_TIKTOK_VIDEO_TOO_LONG");
        started = await this.api.call("POST", "/post/publish/video/init/", token, { source_info: source, post_info: {
          title: post.text, privacy_level: this.settings.privacy, disable_comment: this.settings.disableComment, disable_duet: this.settings.disableDuet,
          disable_stitch: this.settings.disableStitch, brand_content_toggle: false, brand_organic_toggle: false,
        } });
      }
    } catch (error) { return rejected(codeOf(error, "SOCIAL_NETWORK_UNREACHABLE")); }
    const publishId = asString(started["publish_id"]);
    const uploadUrl = asString(started["upload_url"]);
    if (publishId === undefined || uploadUrl?.startsWith("https://") !== true) return rejected("SOCIAL_TIKTOK_UPLOAD_FAILED");
    if (!await this.upload(uploadUrl, file, ranges)) return rejected("SOCIAL_TIKTOK_UPLOAD_FAILED");
    return this.settled(publishId, username);
  }

  /** False when TikTok certainly has no complete video. An unanswered last piece counts as sent: the status then tells. */
  private async upload(url: string, file: PublishMedia, ranges: readonly { start: number; end: number }[]): Promise<boolean> {
    const until = this.env.now() + UPLOAD_MS;
    for (const [index, { start, end }] of ranges.entries()) {
      if (this.env.now() >= until) return false;
      const last = index === ranges.length - 1;
      const answer = await putRange({ fetch: this.fetch, url, path: file.path, start, end, deadline: this.deadline, timeoutMs: until - this.env.now(),
        headers: { "content-type": file.mimeType, "content-range": `bytes ${start}-${end}/${file.bytes}` } });
      if (last) return answer === undefined || answer.status < 300 || answer.status >= 500;
      if (answer === undefined || answer.status >= 300) return false;
    }
    return false;
  }

  private async settled(publishId: string, username: string | undefined): Promise<PublishOutcome> {
    const until = this.env.now() + STATUS_MS;
    let publicIdPolls = 0;
    for (;;) {
      try {
        const data = await this.api.call("POST", "/post/publish/status/fetch/", await this.token(), { publish_id: publishId });
        const status = asString(data["status"]);
        if (status === "FAILED") return rejected(failCode(asString(data["fail_reason"])));
        if (status === "SEND_TO_USER_INBOX") return { status: "handed_over", remoteId: publishId, code: "SOCIAL_TIKTOK_IN_INBOX" };
        if (status === "PUBLISH_COMPLETE") {
          const ids = data["publicaly_available_post_id"]; // TikTok's own spelling
          const id = Array.isArray(ids) && ids.length > 0 ? String(ids[0]) : undefined;
          if (id !== undefined) return { status: "published", remoteId: id, ...(username === undefined ? {} : { url: `https://www.tiktok.com/@${username}/video/${id}` }) };
          // The public id comes only for a public post, after moderation: wait a little, then report the post without a link.
          const isPublic = this.settings.mode === "direct" && this.settings.privacy === "PUBLIC_TO_EVERYONE";
          publicIdPolls += 1;
          if (!isPublic || publicIdPolls > PUBLIC_ID_POLLS) return { status: "published", remoteId: publishId };
        }
      } catch { /* a status that cannot be read now is asked for again */ }
      const published: PublishOutcome = publicIdPolls > 0 ? { status: "published", remoteId: publishId } : UNKNOWN;
      if (this.options.waitUntil === undefined || this.env.now() >= until) return published;
      try { await this.options.waitUntil(this.env.now() + POLL_MS); } catch { return published; }
    }
  }

  // ---- history and statistics (public videos only) ----

  private async videos(period: Period): Promise<{ id: string; at: number; item: Record<string, unknown> }[]> {
    if (!Number.isFinite(period.from) || !Number.isFinite(period.to) || period.from > period.to) throw new SocialError("SOCIAL_PERIOD_INVALID");
    const token = await this.token();
    const fields = "id,create_time,share_url,video_description,duration,view_count,like_count,comment_count,share_count";
    const found: { id: string; at: number; item: Record<string, unknown> }[] = [];
    let cursor: number | undefined = period.to + 1000;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const data = await this.api.call("POST", `/video/list/?fields=${fields}`, token, { max_count: 20, cursor });
      if (!Array.isArray(data["videos"])) throw new SocialError("SOCIAL_TIKTOK_HISTORY_INCOMPLETE");
      let older = false;
      for (const raw of data["videos"]) {
        const item = asRecord(raw);
        const seconds = asNumber(item["create_time"]);
        if (item["id"] === undefined || seconds === undefined) throw new SocialError("SOCIAL_TIKTOK_HISTORY_INCOMPLETE");
        const at = seconds * 1000;
        if (at < period.from) older = true;
        else if (at <= period.to) found.push({ id: String(item["id"]), at, item });
      }
      if (older || data["has_more"] !== true) return found; // newest first
      const next = asNumber(data["cursor"]);
      if (next === undefined || next >= cursor) throw new SocialError("SOCIAL_TIKTOK_HISTORY_INCOMPLETE");
      cursor = next;
    }
    throw new SocialError("SOCIAL_TIKTOK_HISTORY_INCOMPLETE");
  }

  async readHistory(period: Period): Promise<HistoryEntry[]> {
    return (await this.videos(period)).map(({ id, at, item }) => {
      const url = asString(item["share_url"]);
      const seconds = asNumber(item["duration"]);
      return { remoteId: id, publishedAt: at, text: asString(item["video_description"]) ?? "", ...(url === undefined ? {} : { url }),
        media: [{ kind: "video", ...(seconds === undefined ? {} : { durationSeconds: seconds }) }] };
    });
  }

  async readStats(period: Period): Promise<StatsEntry[]> {
    const takenAt = this.env.now();
    return (await this.videos(period)).map(({ id, item }) => {
      const metrics: Record<string, number> = {};
      for (const [name, field] of [["views", "view_count"], ["likes", "like_count"], ["comments", "comment_count"], ["shares", "share_count"]] as const) {
        const value = asNumber(item[field]);
        if (value !== undefined) metrics[name] = value;
      }
      return { remoteId: id, takenAt, metrics };
    });
  }

  private async user(): Promise<Record<string, unknown>> {
    return asRecord((await this.api.call("GET", "/user/info/?fields=open_id,follower_count", await this.token()))["user"]);
  }

  async readAccountStats(): Promise<AccountStats> {
    const followers = asNumber((await this.user())["follower_count"]);
    return { takenAt: this.env.now(), ...(followers === undefined ? {} : { followers }) };
  }

  async health(): Promise<HealthReport> {
    const ready: CapabilityHealth = { state: "ready", code: "SOCIAL_READY" };
    const missing: CapabilityHealth = { state: "unavailable", code: "SOCIAL_TIKTOK_PERMISSION_MISSING" };
    try {
      const record = await this.sessions.record(this.env, this.api);
      if (asString((await this.user())["open_id"]) !== this.env.secrets.get(SECRET_NAMES.openId)) throw new SocialError("SOCIAL_TIKTOK_PERMISSION_MISSING");
      const granted = (this.env.secrets.get(SECRET_NAMES.scope) ?? "").split(",");
      const list = granted.includes("video.list") ? ready : missing;
      return { expiresAt: record.refreshExpiresAt, capabilities: { history: list, statistics: list,
        publishing: granted.includes(this.settings.mode === "draft" ? "video.upload" : "video.publish") ? ready : missing } };
    } catch (error) {
      const code = codeOf(error, "SOCIAL_NETWORK_UNREACHABLE");
      const failure: CapabilityHealth = { state: code === "SOCIAL_NETWORK_UNREACHABLE" || code === "SOCIAL_TIKTOK_RATE_LIMITED" ? "degraded" : "unavailable", code };
      return { capabilities: { publishing: failure, history: failure, statistics: failure } };
    }
  }
}

export function createTikTokFactory(options: TikTokOptions = {}): ConnectorFactory {
  const sessions = new TikTokSessions(options.vault ?? (options.dataDir === undefined ? undefined : new TikTokFileTokenVault(options.dataDir)));
  return (env) => {
    for (const name of [SECRET_NAMES.refreshToken, SECRET_NAMES.clientKey, SECRET_NAMES.clientSecret, SECRET_NAMES.openId]) {
      if (!env.secrets.get(name)) throw new SocialError("SOCIAL_CREDENTIALS_MISSING");
    }
    const settings = optionsSchema.safeParse({ mode: "draft", ...env.account.options });
    if (!settings.success) throw new SocialError("SOCIAL_TIKTOK_OPTIONS_INVALID");
    return new TikTokConnector(env, options, settings.data, sessions);
  };
}

export function register(registry: NetworkRegistry, options: TikTokOptions = {}): void {
  registry.register(NETWORK, createTikTokFactory(options));
}
