import { z } from "zod";
import type { AccountStats, Connector, ConnectorEnv, ConnectorFactory, HealthReport, HistoryEntry, NetworkRegistry, Period, PublishOutcome, RenderedPost, StatsEntry } from "../contract.js";
import { checkAgainst, violation } from "../../core/check.js";
import { SocialError, codeOf } from "../../model/reasons.js";
import type { CapabilityHealth, NetworkCapabilities, Post, PublishablePost, Violation } from "../../model/types.js";
import { asRecord, asString, type FetchLike } from "../threads/api.js";
import { hashToken } from "../threads/vault.js";
import { plainDeadline, putRange, type RequestDeadline } from "../upload.js";
import { YouTubeApi, classify, parseJson } from "./api.js";

export { YOUTUBE_REASONS } from "./reasons.js";

export const NETWORK = "youtube";
/** Secret names read (stored by the setup command as `<accountId>_<name>`). */
export const SECRET_NAMES = { refreshToken: "youtube_refresh_token", clientId: "client_id", clientSecret: "client_secret", channelId: "channel_id",
  refreshExpiresAt: "refresh_expires_at" } as const;

const MINUTE = 60_000;
const UPLOAD_MS = 120 * MINUTE;
const PROCESSING_MS = 5 * MINUTE;
const POLL_MS = 30_000;
const MAX_STALLS = 5;
const MAX_PAGES = 100; // 5000 videos

export const YOUTUBE_CAPABILITIES: NetworkCapabilities = {
  network: NETWORK,
  title: { maxChars: 100 },
  text: { maxChars: 5_000, formats: [], links: true },
  media: {
    maxItems: 1, maxPhotos: 0, maxVideos: 1, allowMix: false, photoMimeTypes: [],
    videoMimeTypes: ["video/mp4", "video/quicktime", "video/webm", "video/x-m4v"],
    maxPhotoBytes: 0, maxVideoBytes: 256 * 1024 ** 3, needsPublicUrl: false,
  },
  history: "network",
  stats: { source: "network", metrics: ["views", "likes", "comments", "subscribers_count"] },
  publishTimeoutMs: UPLOAD_MS + PROCESSING_MS + 5 * MINUTE,
};

const optionsSchema = z.object({
  privacy: z.enum(["public", "unlisted", "private"]).default("public"),
  /** The owner's own declaration to YouTube; when absent the channel's setting applies. */
  madeForKids: z.boolean().optional(),
  categoryId: z.string().regex(/^\d{1,3}$/).optional(),
}).strict();

export interface YouTubeOptions {
  fetch?: FetchLike;
  waitUntil?: (at: number) => Promise<void>;
  deadline?: RequestDeadline;
  requestTimeoutMs?: number;
}

interface AccessToken { base: string; token: string; expiresAt: number }
const UNKNOWN: PublishOutcome = { status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" };
const rejected = (code: string): PublishOutcome => ({ status: "rejected", code });

/** "PT1H2M3S" to seconds. */
export function isoSeconds(value: string | undefined): number | undefined {
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value ?? "");
  return match === null ? undefined : Number(match[1] ?? 0) * 86_400 + Number(match[2] ?? 0) * 3_600 + Number(match[3] ?? 0) * 60 + Number(match[4] ?? 0);
}

class YouTubeConnector implements Connector {
  readonly network = NETWORK;
  private readonly env: ConnectorEnv;
  private readonly settings: z.output<typeof optionsSchema>;
  private readonly options: YouTubeOptions;
  private readonly api: YouTubeApi;
  private readonly fetch: FetchLike;
  private readonly deadline: RequestDeadline;
  /** Access tokens by account, shared by the connectors of one registry (one is built per use). */
  private readonly tokens: Map<string, AccessToken>;

  constructor(env: ConnectorEnv, options: YouTubeOptions, settings: z.output<typeof optionsSchema>, tokens: Map<string, AccessToken>) {
    this.env = env;
    this.options = options;
    this.settings = settings;
    this.tokens = tokens;
    this.fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.deadline = options.deadline ?? plainDeadline;
    this.api = new YouTubeApi({ fetch: this.fetch, deadline: this.deadline, requestTimeoutMs: options.requestTimeoutMs ?? 30_000 });
  }

  capabilities(): NetworkCapabilities { return YOUTUBE_CAPABILITIES; }

  validate(post: Post): Violation[] {
    const found: Violation[] = [];
    if (!post.media.some((item) => item.kind === "video")) found.push(violation("SOCIAL_YOUTUBE_VIDEO_REQUIRED"));
    if (/[<>]/.test(`${post.title ?? ""}${post.text}`)) found.push(violation("SOCIAL_YOUTUBE_ANGLE_BRACKETS"));
    return found;
  }

  render(post: Post): RenderedPost {
    const notes = ["Вертикальне або квадратне відео до 3 хвилин YouTube сам покаже як Shorts; інше вийде звичайним відео."];
    if (this.settings.privacy !== "public") notes.push(`Доступ до відео: ${this.settings.privacy === "private" ? "приватне" : "за посиланням"}.`);
    if (post.formats.length > 0) notes.push("YouTube не підтримує форматування опису: воно буде відкинуто.");
    return { ...(post.title === undefined ? {} : { title: post.title }), text: post.text, formats: [], links: post.links, media: post.media, notes };
  }

  // ---- access ----

  private async token(): Promise<string> {
    const secret = (name: string): string => {
      const value = this.env.secrets.get(name);
      if (value === undefined || value === "") throw new SocialError("SOCIAL_CREDENTIALS_MISSING");
      return value;
    };
    const refreshToken = secret(SECRET_NAMES.refreshToken);
    const base = hashToken(refreshToken);
    const known = this.tokens.get(this.env.account.id);
    if (known !== undefined && known.base === base && known.expiresAt > this.env.now()) return known.token;
    const fresh = await this.api.refresh({ id: secret(SECRET_NAMES.clientId), secret: secret(SECRET_NAMES.clientSecret) }, refreshToken);
    this.tokens.set(this.env.account.id, { base, token: fresh.token, expiresAt: this.env.now() + fresh.expiresIn * 1000 - 5 * MINUTE });
    return fresh.token;
  }

  /** The token must belong to the channel that was connected. */
  private async channel(token: string): Promise<{ uploads: string; subscribers?: number }> {
    const { items } = await this.api.get("/channels", { part: "id,contentDetails,statistics", mine: "true" }, token);
    const item = asRecord(Array.isArray(items) ? items[0] : undefined);
    if (asString(item["id"]) === undefined || asString(item["id"]) !== this.env.secrets.get(SECRET_NAMES.channelId)) throw new SocialError("SOCIAL_YOUTUBE_ACCOUNT_MISMATCH");
    const uploads = asString(asRecord(asRecord(item["contentDetails"])["relatedPlaylists"])["uploads"]);
    if (uploads === undefined) throw new SocialError("SOCIAL_YOUTUBE_HISTORY_INCOMPLETE");
    const statistics = asRecord(item["statistics"]);
    const subscribers = Number(statistics["subscriberCount"] ?? NaN);
    return { uploads, ...(statistics["hiddenSubscriberCount"] === true || !Number.isSafeInteger(subscribers) ? {} : { subscribers }) };
  }

  // ---- publishing ----

  /** The core calls this once per post; a video is on the channel only after its last byte, so failures before it are rejections. */
  async publish(post: PublishablePost): Promise<PublishOutcome> {
    if (checkAgainst(post, YOUTUBE_CAPABILITIES).length > 0 || this.validate(post).length > 0) return rejected("SOCIAL_POST_INVALID");
    const file = post.media[0]!;
    let session: string;
    try {
      const token = await this.token();
      await this.channel(token);
      session = await this.api.startUpload({
        snippet: { title: post.title, description: post.text, ...(this.settings.categoryId === undefined ? {} : { categoryId: this.settings.categoryId }) },
        status: { privacyStatus: this.settings.privacy, ...(this.settings.madeForKids === undefined ? {} : { selfDeclaredMadeForKids: this.settings.madeForKids }) },
      }, file, token);
    } catch (error) { return rejected(codeOf(error, "SOCIAL_NETWORK_UNREACHABLE")); }
    const uploaded = await this.upload(session, file);
    if ("status" in uploaded) return uploaded;
    return await this.processed(uploaded.id);
  }

  private async upload(session: string, file: { path: string; bytes: number; mimeType: string }): Promise<PublishOutcome | { id: string }> {
    const until = this.env.now() + UPLOAD_MS;
    let offset = 0;
    // True while every byte may have arrived without a clear answer: then a lost session means "unknown".
    let complete = false;
    for (let stalls = 0; stalls <= MAX_STALLS && this.env.now() < until;) {
      let token: string;
      try { token = await this.token(); }
      catch (error) {
        if (complete) return UNKNOWN;
        if (codeOf(error) !== "SOCIAL_NETWORK_UNREACHABLE") return rejected(codeOf(error));
        stalls += 1;
        if (!await this.pause(stalls)) break;
        continue;
      }
      // After an interruption YouTube is asked what arrived; bytes are never sent again blindly.
      const answer: Awaited<ReturnType<typeof putRange>> = complete ? await this.api.uploadState(session, file.bytes, token)
        : await putRange({ fetch: this.fetch, url: session, path: file.path, start: offset, end: file.bytes - 1, deadline: this.deadline,
          timeoutMs: Math.max(1, until - this.env.now()),
          headers: { authorization: `Bearer ${token}`, "content-type": file.mimeType, "content-range": `bytes ${offset}-${file.bytes - 1}/${file.bytes}` } });
      if (answer === undefined || answer.status >= 500) {
        complete = true;
        stalls += 1;
        if (!await this.pause(stalls)) break;
        continue;
      }
      if (answer.status === 200 || answer.status === 201) {
        const id = asString(asRecord(parseJson(answer.text))["id"]);
        return id === undefined ? UNKNOWN : { id };
      }
      if (answer.status === 308) {
        const next: number = Number(/^bytes=0-(\d+)$/.exec(answer.headers.get("range") ?? "")?.[1] ?? -1) + 1;
        // Bytes are missing: the video does not exist yet, so the rest is sent. With all of them there, only the answer is awaited.
        complete = next >= file.bytes;
        if (next > offset && !complete) stalls = 0; else { stalls += 1; if (!await this.pause(stalls)) break; }
        if (!complete) offset = next;
        continue;
      }
      if (complete) return UNKNOWN;
      const code = classify(answer.status, parseJson(answer.text));
      return rejected(code === "SOCIAL_PUBLISH_REJECTED" ? "SOCIAL_YOUTUBE_UPLOAD_FAILED" : code);
    }
    return complete ? UNKNOWN : rejected("SOCIAL_YOUTUBE_UPLOAD_FAILED");
  }

  private async pause(attempt: number): Promise<boolean> {
    if (this.options.waitUntil === undefined) return true;
    try { await this.options.waitUntil(this.env.now() + Math.min(5 * MINUTE, 5_000 * 2 ** attempt)); return true; } catch { return false; }
  }

  /** A video YouTube refuses while processing (codec, duplicate, copyright) is not published; one still processing is. */
  private async processed(id: string): Promise<PublishOutcome> {
    const published: PublishOutcome = { status: "published", remoteId: id, url: `https://youtu.be/${id}` };
    const until = this.env.now() + PROCESSING_MS;
    while (this.options.waitUntil !== undefined && this.env.now() < until) {
      try {
        const { items } = await this.api.get("/videos", { part: "status", id }, await this.token());
        const state = asString(asRecord(asRecord(Array.isArray(items) ? items[0] : undefined)["status"])["uploadStatus"]);
        if (state === "failed" || state === "rejected") return rejected("SOCIAL_YOUTUBE_PROCESSING_FAILED");
        if (state === "processed") break;
      } catch { /* the video is uploaded; only its processing is unknown */ }
      try { await this.options.waitUntil(this.env.now() + POLL_MS); } catch { break; }
    }
    return published;
  }

  // ---- history and statistics ----

  private async videos(period: Period): Promise<{ id: string; at: number; item: Record<string, unknown> }[]> {
    if (!Number.isFinite(period.from) || !Number.isFinite(period.to) || period.from > period.to) throw new SocialError("SOCIAL_PERIOD_INVALID");
    const token = await this.token();
    const { uploads } = await this.channel(token);
    const found: { id: string; at: number; item: Record<string, unknown> }[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const list = await this.api.get("/playlistItems", { part: "contentDetails", playlistId: uploads, maxResults: "50", pageToken }, token);
      const entries = (Array.isArray(list["items"]) ? list["items"] : []).map((raw) => asRecord(asRecord(raw)["contentDetails"]));
      // The playlist follows upload order, not publishing order, so every page is read; only videos of the period are asked for.
      const ids = entries.filter((entry) => {
        const at = Date.parse(asString(entry["videoPublishedAt"]) ?? "");
        return at >= period.from && at <= period.to;
      }).flatMap((entry) => asString(entry["videoId"]) ?? []);
      if (ids.length > 0) {
        const { items } = await this.api.get("/videos", { part: "snippet,contentDetails,statistics", id: ids.join(","), maxResults: "50" }, token);
        for (const raw of Array.isArray(items) ? items : []) {
          const item = asRecord(raw);
          const id = asString(item["id"]);
          const at = Date.parse(asString(asRecord(item["snippet"])["publishedAt"]) ?? "");
          if (id === undefined || !Number.isFinite(at)) throw new SocialError("SOCIAL_YOUTUBE_HISTORY_INCOMPLETE");
          found.push({ id, at, item });
        }
      }
      pageToken = asString(list["nextPageToken"]);
      if (pageToken === undefined) return found;
    }
    throw new SocialError("SOCIAL_YOUTUBE_HISTORY_INCOMPLETE");
  }

  async readHistory(period: Period): Promise<HistoryEntry[]> {
    return (await this.videos(period)).map(({ id, at, item }) => {
      const snippet = asRecord(item["snippet"]);
      const seconds = isoSeconds(asString(asRecord(item["contentDetails"])["duration"]));
      return { remoteId: id, publishedAt: at, url: `https://youtu.be/${id}`,
        text: [asString(snippet["title"]), asString(snippet["description"])].filter(Boolean).join("\n\n"),
        media: [{ kind: "video", ...(seconds === undefined ? {} : { durationSeconds: seconds }) }] };
    });
  }

  async readStats(period: Period): Promise<StatsEntry[]> {
    const takenAt = this.env.now();
    return (await this.videos(period)).map(({ id, item }) => {
      const statistics = asRecord(item["statistics"]);
      const metrics: Record<string, number> = {};
      for (const [name, field] of [["views", "viewCount"], ["likes", "likeCount"], ["comments", "commentCount"]] as const) {
        const value = Number(statistics[field] ?? NaN); // counts are strings; a hidden one is absent, never zero
        if (Number.isSafeInteger(value)) metrics[name] = value;
      }
      return { remoteId: id, takenAt, metrics };
    });
  }

  async readAccountStats(): Promise<AccountStats> {
    const { subscribers } = await this.channel(await this.token());
    return { takenAt: this.env.now(), ...(subscribers === undefined ? {} : { followers: subscribers }) };
  }

  /** Reads the channel; the upload permission itself is checked by setup and shows only on a real upload. */
  async health(): Promise<HealthReport> {
    let state: CapabilityHealth = { state: "ready", code: "SOCIAL_READY" };
    try { await this.channel(await this.token()); }
    catch (error) {
      const code = codeOf(error, "SOCIAL_NETWORK_UNREACHABLE");
      state = { state: code === "SOCIAL_NETWORK_UNREACHABLE" || code === "SOCIAL_YOUTUBE_RATE_LIMITED" ? "degraded" : "unavailable", code };
    }
    const expiresAt = Number(this.env.secrets.get(SECRET_NAMES.refreshExpiresAt) ?? NaN);
    return { capabilities: { publishing: state, history: state, statistics: state }, ...(expiresAt > 0 ? { expiresAt } : {}) };
  }
}

export function createYouTubeFactory(options: YouTubeOptions = {}): ConnectorFactory {
  const tokens = new Map<string, AccessToken>();
  return (env) => {
    for (const name of [SECRET_NAMES.refreshToken, SECRET_NAMES.clientId, SECRET_NAMES.clientSecret, SECRET_NAMES.channelId]) {
      if (!env.secrets.get(name)) throw new SocialError("SOCIAL_CREDENTIALS_MISSING");
    }
    const settings = optionsSchema.safeParse(env.account.options ?? {});
    if (!settings.success) throw new SocialError("SOCIAL_YOUTUBE_OPTIONS_INVALID");
    return new YouTubeConnector(env, options, settings.data, tokens);
  };
}

export function register(registry: NetworkRegistry, options: YouTubeOptions = {}): void {
  registry.register(NETWORK, createYouTubeFactory(options));
}
