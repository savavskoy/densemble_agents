/** Shared post model (FR-005), accounts, capabilities and states. No network specifics here. */

/** A network id as used in settings and the connector registry, e.g. "telegram". */
export type Network = string;

export const NETWORK_ID = /^[a-z][a-z0-9-]{0,31}$/;
export const ACCOUNT_ID = /^[a-z][a-z0-9-]{0,31}$/;

export type FormatType = "bold" | "italic" | "underline" | "strike" | "code" | "spoiler";
export const FORMAT_TYPES: readonly FormatType[] = ["bold", "italic", "underline", "strike", "code", "spoiler"];

/** Offsets are UTF-16 code units of `text` (JS string indices), `end` exclusive. */
export interface FormatSpan { start: number; end: number; type: FormatType }
export interface LinkSpan {
  start: number;
  end: number;
  url: string;
  /** Original destination when `url` was replaced with a tracked link. */
  destination?: string;
}

export type MediaKind = "photo" | "video";

export interface MediaItem {
  kind: MediaKind;
  /** Absolute path of the file (the module's own copy once scheduled). */
  path: string;
  mimeType: string;
  bytes: number;
  sha256?: string;
  durationSeconds?: number;
  alt?: string;
  /** Pixel size of a photo, when it could be read. */
  width?: number;
  height?: number;
}

export interface Post {
  /** Title of a network that has one (`NetworkCapabilities.title`, e.g. YouTube); never blank. */
  title?: string;
  text: string;
  formats: FormatSpan[];
  links: LinkSpan[];
  /** Ordered: the order is the order on the network. */
  media: MediaItem[];
  /** Tracking provenance is metadata, not hidden hyperlink formatting. */
  trackedLinks?: { url: string; destination: string }[];
  /** Comment the module adds under the post once it is out (spec 017 FR-008); never blank. */
  firstComment?: string;
}

/** What a connector receives: media may carry a temporary one-time URL for networks that fetch by link. */
export interface PublishMedia extends MediaItem { url?: string }
export interface PublishablePost extends Omit<Post, "media"> { media: PublishMedia[] }

export type HistorySource = "network" | "reader-account" | "export-file" | "none";

export interface MediaLimits {
  maxItems: number;
  maxPhotos: number;
  maxVideos: number;
  /** Photos and videos in one post. */
  allowMix: boolean;
  photoMimeTypes: readonly string[];
  videoMimeTypes: readonly string[];
  maxPhotoBytes: number;
  maxVideoBytes: number;
  maxVideoSeconds?: number;
  /**
   * Photo types the module converts to `convertPhotosTo` in its own copy at scheduling, so they pass although they are
   * not in `photoMimeTypes` (spec 017: PNG and WebP become JPEG for Instagram).
   */
  convertPhotos?: { from: readonly string[]; to: string };
  /** The network fetches media by link: needs a `MediaStore`. */
  needsPublicUrl: boolean;
}

/** FR-003: what a network supports. */
export interface NetworkCapabilities {
  network: Network;
  text: { maxChars: number; formats: readonly FormatType[]; links: boolean };
  /** The network shows a separate, required title (YouTube); absent: it refuses one. */
  title?: { maxChars: number };
  media: MediaLimits;
  history: HistorySource;
  stats: { source: HistorySource; metrics: readonly string[] };
  /** Longest wait for `publish` before the outcome is treated as unknown (default 120 000). */
  publishTimeoutMs?: number;
  /** The network publishes a post's first comment itself, right after the post (spec 017); absent: it refuses one. */
  firstComment?: { maxChars: number };
}

export interface Account {
  id: string;
  network: Network;
  displayName: string;
  permittedAgents: readonly string[];
  /** Network-specific, non-secret settings (e.g. Telegram `channel`). Always present for accounts from settings. */
  options?: Readonly<Record<string, unknown>>;
}

/** `handed_over`: the network took the content, but the owner has to finish publishing in its app (TikTok drafts). */
export type PostState = "scheduled" | "publishing" | "published" | "handed_over" | "failed" | "outcome_unknown" | "missed" | "cancelled";

/** The first comment of a published post (spec 017): `sending` is written before the network call, so it is sent once. */
export type CommentState = "sending" | "added" | "failed" | "unknown";

export interface Violation {
  /** Fixed code from the reasons table. */
  code: string;
  /** Ukrainian cause and fix, from the reasons table. */
  message: string;
  /** Optional scalar context, e.g. "1200/500". */
  detail?: string;
}

export type HealthState = "ready" | "degraded" | "unavailable" | "not_configured";
export type Capability = "publishing" | "history" | "statistics";
export const CAPABILITIES: readonly Capability[] = ["publishing", "history", "statistics"];

export interface CapabilityHealth { state: HealthState; code: string }
