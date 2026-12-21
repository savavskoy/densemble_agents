import { readFile } from "node:fs/promises";
import type { Connector, HealthReport, HistoryEntry, Period, PublishOutcome, RenderedPost, StatsEntry } from "../contract.js";
import { SocialError, codeOf, describe } from "../../model/reasons.js";
import type { Account, Capability, CapabilityHealth, NetworkCapabilities, Post, PublishablePost, Violation } from "../../model/types.js";
import { LinkedInClient, NoAnswer, failure, jsonBody, type FetchLike, type HttpFailure } from "./api.js";
import { historyFrom, importExportFile, statsFrom, trustedData } from "./importers.js";
import type { ExportData, ExportStore } from "./store.js";
import { escapeCommentary } from "./text.js";

export const NETWORK = "linkedin";
export const DEFAULT_API_VERSION = "202611";

export const STAT_METRICS = ["impressions", "engagements", "reactions", "comments", "reposts", "members_reached"] as const;

const MIN_VIDEO_BYTES = 75 * 1024;
const MIN_VIDEO_SECONDS = 3;
const PUBLISH_TIMEOUT_MS = 900_000;

/** Limits come from the LinkedIn docs read on 2026-12-05 (see RESEARCH.md); the ones marked there are conservative guesses. */
export const LINKEDIN_CAPABILITIES: NetworkCapabilities = {
  network: NETWORK,
  text: { maxChars: 3000, formats: [], links: false },
  media: {
    maxItems: 20, maxPhotos: 20, maxVideos: 1, allowMix: false,
    photoMimeTypes: ["image/jpeg", "image/png", "image/gif"], videoMimeTypes: ["video/mp4"],
    maxPhotoBytes: 5 * 1024 * 1024, maxVideoBytes: 500 * 1024 * 1024, maxVideoSeconds: 30 * 60, needsPublicUrl: false,
  },
  history: "export-file",
  stats: { source: "export-file", metrics: STAT_METRICS },
  publishTimeoutMs: PUBLISH_TIMEOUT_MS,
};

export interface LinkedInDeps {
  account: Account;
  accessToken: string;
  personId: string;
  expiresAt: number | undefined;
  now: () => number;
  fetch: FetchLike;
  store: ExportStore;
  apiVersion: string;
  sleep: (ms: number) => Promise<void>;
  pollEveryMs: number;
  pollMaxMs: number;
  trustedExportSha256: readonly string[];
  deadline?: (timeoutMs: number) => { signal: AbortSignal; cancel(): void };
  /** Every LinkedIn answer with status >= 400, redacted (never the token). */
  report?: (failure: HttpFailure) => void;
}

const READY: CapabilityHealth = { state: "ready", code: "SOCIAL_READY" };

export class LinkedInConnector implements Connector {
  readonly network = NETWORK;
  private readonly client: LinkedInClient;
  private readonly outcomes = new Map<string, Promise<PublishOutcome>>();

  private readonly d: LinkedInDeps;

  constructor(deps: LinkedInDeps) {
    this.d = deps;
    const d = deps;
    this.client = new LinkedInClient({ fetch: d.fetch, token: d.accessToken, version: d.apiVersion, sleep: d.sleep, pollEveryMs: d.pollEveryMs, pollMaxMs: d.pollMaxMs,
      ...(d.deadline === undefined ? {} : { deadline: d.deadline }), ...(d.report === undefined ? {} : { report: d.report }) });
  }

  capabilities(): NetworkCapabilities { return LINKEDIN_CAPABILITIES; }

  validate(post: Post): Violation[] {
    const found: Violation[] = [];
    const v = (code: string, detail: string): void => { found.push({ code, message: describe(code), detail }); };
    post.media.forEach((item, i) => {
      if (item.kind === "video" && (item.bytes < MIN_VIDEO_BYTES || (item.durationSeconds !== undefined && item.durationSeconds < MIN_VIDEO_SECONDS))) v("LINKEDIN_VIDEO_TOO_SHORT", `#${i + 1}`);
    });
    return found;
  }

  render(post: Post): RenderedPost {
    const notes: string[] = [];
    if (post.formats.length > 0) notes.push("LinkedIn не підтримує форматування тексту через API: воно буде відкинуте.");
    if (post.links.length > 0) notes.push("Посилання у тексті будуть звичайним текстом, без прихованих гіперпосилань.");
    if (post.media.length > 0) notes.push("Фото та відео завантажуються в LinkedIn напряму; фото й відео в одному дописі не поєднуються.");
    return { text: post.text, formats: [], links: [], media: post.media, notes };
  }

  publish(post: PublishablePost, idempotencyKey: string): Promise<PublishOutcome> {
    const known = this.outcomes.get(idempotencyKey);
    if (known !== undefined) return known;
    const attempt = this.run(post);
    this.outcomes.set(idempotencyKey, attempt);
    return attempt;
  }

  private async run(post: PublishablePost): Promise<PublishOutcome> {
    const createBefore = Date.now() + PUBLISH_TIMEOUT_MS - 60_000;
    if (!this.d.accessToken || !this.d.personId) return { status: "rejected", code: "SOCIAL_CREDENTIALS_MISSING" };
    if (this.d.expiresAt !== undefined && this.d.expiresAt <= this.d.now()) return { status: "rejected", code: "SOCIAL_CREDENTIALS_EXPIRED" };
    const photos = post.media.filter((m) => m.kind === "photo");
    const videos = post.media.filter((m) => m.kind === "video");
    if (photos.length > 0 && videos.length > 0) return { status: "rejected", code: "SOCIAL_MEDIA_MIX_NOT_ALLOWED" };
    if (videos.length > 1 || photos.length > 20) return { status: "rejected", code: "SOCIAL_MEDIA_TOO_MANY" };
    const owner = `urn:li:person:${this.d.personId}`;

    // Step 1: uploads. No post exists yet, so any failure here is a definite "rejected" and is safe to retry by hand.
    let content: Record<string, unknown> | undefined;
    try {
      if (photos.length > 0) {
        const urns: string[] = [];
        for (const photo of photos) urns.push(await this.client.uploadImage(owner, photo, (path) => readFile(path)));
        const alt = (i: number): Record<string, string> => { const text = photos[i]?.alt; return text === undefined || text === "" ? {} : { altText: text }; };
        content = urns.length === 1
          ? { media: { id: urns[0], ...alt(0) } }
          : { multiImage: { images: urns.map((id, i) => ({ id, ...alt(i) })) } };
      } else if (videos.length === 1) {
        content = { media: { id: await this.client.uploadVideo(owner, videos[0]!) } };
      }
    } catch (error) {
      return { status: "rejected", code: codeOf(error, "LINKEDIN_UPLOAD_FAILED") };
    }
    // Never begin a write after the host has already timed out the upload phase.
    if (Date.now() >= createBefore) return { status: "rejected", code: "SOCIAL_NETWORK_UNREACHABLE" };

    // Step 2: the one and only create call. From here on an unclear answer is `unknown`, never retried.
    const body = {
      author: owner, commentary: escapeCommentary(post.text), visibility: "PUBLIC",
      distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
      ...(content === undefined ? {} : { content }),
      lifecycleState: "PUBLISHED", isReshareDisabledByAuthor: false,
    };
    let reply;
    try { reply = await this.client.rest("POST", "/rest/posts", body); } catch (error) {
      if (error instanceof NoAnswer) return { status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" };
      return { status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" };
    }
    if (reply.status === 201) {
      const id = reply.headers.get("x-restli-id");
      if (id === null || !/^urn:li:(share|ugcPost):\d+$/.test(id)) return { status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" };
      const state = jsonBody(reply)?.["lifecycleState"];
      if (state === "PUBLISH_FAILED") return { status: "rejected", code: "SOCIAL_PUBLISH_REJECTED" };
      if (state !== undefined && state !== "PUBLISHED") return { status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" };
      return { status: "published", remoteId: id, url: `https://www.linkedin.com/feed/update/${id}/` };
    }
    if (reply.status === 400 || reply.status === 422) {
      return { status: "rejected", code: reply.body.includes("FIELD_LENGTH_TOO_LONG") ? "SOCIAL_TEXT_TOO_LONG" : "SOCIAL_PUBLISH_REJECTED" };
    }
    if (reply.status === 401 || reply.status === 403 || reply.status === 429) return { status: "rejected", code: failure(reply.status).code };
    return { status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" }; // 409, 5xx and anything unexpected: may have been created
  }

  // --- export files (history and statistics: never read from LinkedIn automatically) ---

  async importExport(file: string): Promise<{ imported: number }> {
    return importExportFile(file, this.d.account.displayName, this.d.store, this.d.now, this.d.trustedExportSha256);
  }

  private async loaded(): Promise<ExportData> {
    try { return trustedData(await this.d.store.load(), this.d.trustedExportSha256); } catch { throw new SocialError("LINKEDIN_EXPORT_STORE_FAILED"); }
  }

  async readHistory(period: Period): Promise<HistoryEntry[]> {
    const data = await this.loaded();
    if (Object.keys(data.posts).length === 0) throw new SocialError("LINKEDIN_EXPORT_NOT_IMPORTED");
    return historyFrom(data, period.from, period.to);
  }

  /** Figures are as of the export date (`takenAt`), not live. */
  async readStats(period: Period): Promise<StatsEntry[]> {
    const data = await this.loaded();
    if (data.stats.length === 0) throw new SocialError("LINKEDIN_EXPORT_NOT_IMPORTED");
    return statsFrom(data, period.from, period.to);
  }

  async health(): Promise<HealthReport> {
    const capabilities: Partial<Record<Capability, CapabilityHealth>> = { publishing: await this.publishingHealth() };
    try {
      const data = await this.loaded();
      const missing: CapabilityHealth = { state: "not_configured", code: "LINKEDIN_EXPORT_NOT_IMPORTED" };
      capabilities.history = Object.keys(data.posts).length > 0 ? READY : missing;
      capabilities.statistics = data.stats.length > 0 ? READY : missing;
    } catch {
      const broken: CapabilityHealth = { state: "degraded", code: "LINKEDIN_EXPORT_STORE_FAILED" };
      capabilities.history = broken; capabilities.statistics = broken;
    }
    return { capabilities, ...(this.d.expiresAt === undefined ? {} : { expiresAt: this.d.expiresAt }) };
  }

  private async publishingHealth(): Promise<CapabilityHealth> {
    if (!this.d.accessToken || !this.d.personId) return { state: "not_configured", code: "SOCIAL_CREDENTIALS_MISSING" };
    if (this.d.expiresAt !== undefined && this.d.expiresAt <= this.d.now()) return { state: "unavailable", code: "SOCIAL_CREDENTIALS_EXPIRED" };
    let reply;
    try { reply = await this.client.userinfo(); } catch { return { state: "degraded", code: "SOCIAL_NETWORK_UNREACHABLE" }; }
    if (reply.status === 200) {
      if (jsonBody(reply)?.["sub"] !== this.d.personId) return { state: "unavailable", code: "LINKEDIN_PERSON_MISMATCH" };
      if (this.d.expiresAt === undefined) return { state: "degraded", code: "LINKEDIN_EXPIRY_UNKNOWN" };
      return this.d.expiresAt !== undefined && this.d.expiresAt - this.d.now() <= 7 * 86_400_000
        ? { state: "degraded", code: "SOCIAL_CREDENTIALS_EXPIRING" } : READY;
    }
    if (reply.status === 401) return { state: "unavailable", code: "SOCIAL_CREDENTIALS_EXPIRED" };
    if (reply.status === 403) return { state: "unavailable", code: "LINKEDIN_ACCESS_DENIED" };
    return { state: "degraded", code: "SOCIAL_NETWORK_UNREACHABLE" };
  }
}
