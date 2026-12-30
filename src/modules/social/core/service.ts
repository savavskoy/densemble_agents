import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { networks as defaultNetworks, type Connector, type NetworkRegistry, type PublishOutcome } from "../connectors/contract.js";
import { mediaStores as defaultMediaStores, type MediaStore, type MediaStoreRegistry } from "../media/store.js";
import { codeOf, describe, reasonFor, SocialError } from "../model/reasons.js";
import type { PostInput } from "../model/post.js";
import {
  CAPABILITIES, type Account, type Capability, type CapabilityHealth, type CommentState, type HealthState, type MediaItem,
  type NetworkCapabilities, type Post, type PostState, type Violation,
} from "../model/types.js";
import type { CoreOffer, DiagnosticSink, ModuleChat, ModuleJob, ModuleSchedule, Scope } from "../../core-api.js";
import type { SocialSettings } from "../settings.js";
import { checkPost } from "./check.js";
import { copyMedia, inspectMedia, within } from "./media-files.js";
import { writePreview } from "../preview/render.js";
import type { TrackedLinks } from "../api.js";
import { ExportsService } from "./exports.js";
import { limited, TIMED_OUT, type Deadline } from "./limit.js";
import { textStart } from "./text.js";
export { textStart };
import { SNAPSHOT_SLOTS, SocialStore, type PostRecord } from "./store.js";
import { hasLinks, LINKS_NOT_TRACKED, rewriteLinks } from "./tracking.js";

/** Same grace as the core scheduler: a post overdue by more than this is never published late (FR-014). */
export const MISSED_GRACE_MS = 120_000;
export const HEALTH_KEY = "health";
/** Job keys of the daily token renewal (`renew:<account>`) and metrics snapshots (`snap:<postId>:<slot>`). */
export const RENEW_PREFIX = "renew:";
export const SNAP_PREFIX = "snap:";
export const CLEANUP_PREFIX = "cleanup:";
const CLEANUP_RETRY_MS = 15 * 60_000;
const DAY_MS = 86_400_000;
const FIRST_RENEW_DELAY_MS = 10 * 60_000;
const RENEW_TIMEOUT_MS = 45_000;
const SNAPSHOT_TIMEOUT_MS = 45_000;
const SNAPSHOT_RETRY_MS = 15 * 60_000;
const SNAPSHOT_MAX_RETRIES = 2;
const SNAPSHOT_RECONCILE_MS = 8 * DAY_MS;
const RETRYABLE = new Set(["SOCIAL_NETWORK_UNREACHABLE", "SOCIAL_TELEGRAM_READER_FLOOD_WAIT", "SOCIAL_THREADS_RATE_LIMITED", "SOCIAL_INSTAGRAM_RATE_LIMITED", "SOCIAL_YOUTUBE_RATE_LIMITED", "SOCIAL_TIKTOK_RATE_LIMITED", "SOCIAL_TELEGRAM_RATE_LIMITED"]);
const FIRST_HEALTH_DELAY_MS = 60_000;
export const NOTICES_KEY = "notices";
const NOTICE_FIRST_RETRY_MS = 30_000;
const NOTICE_RETRY_MS = 300_000;
const NOTICE_KEEP_MS = 7 * 86_400_000;
const UNKNOWN_COPY_KEEP_MS = 30 * 86_400_000;
const HEALTH_TIMEOUT_MS = 30_000;
const PUBLISH_TIMEOUT_MS = 120_000;
const MEDIA_TTL_SECONDS = 6 * 3600;
export const OWNER_LOCAL = "owner-local";

export interface ServiceDeps {
  settings: SocialSettings;
  dataPath: string;
  schedule: ModuleSchedule;
  core: Pick<CoreOffer, "notifyOwner" | "secrets"> & { canNotifyOwner?: boolean };
  chat: ModuleChat;
  diagnostics: DiagnosticSink;
  deadline: Deadline;
  now?: () => number;
  networks?: NetworkRegistry;
  mediaStores?: MediaStoreRegistry;
  /** Connector call limits; defaults 30 s for health and the network's `publishTimeoutMs` (default 120 s) for publish. */
  timeouts?: { healthMs?: number; publishMs?: number };
  /** Tracked links from Densemble Analytics, looked up on every use (absent => links go out unchanged, FR-033). */
  trackedLinks?: () => TrackedLinks | undefined;
}

export interface ScheduleRequest {
  account: string;
  post: PostInput;
  /** Epoch ms. */
  at: number;
  /** Agent id, `owner-local` or `module:<id>`. */
  by: string;
  scope: Scope | null;
  workspace: string;
  /** The caller may name media files anywhere (the owner's own laptop session). */
  anywhere: boolean;
}

export interface ScheduleOutcome { post: PostRecord; duplicate: boolean; warnings: string[] }

export interface AccountHealth {
  id: string;
  network: string;
  displayName: string;
  state: HealthState;
  capabilities: { capability: Capability; state: HealthState; code: string; cause?: string; fix?: string }[];
  expiresAt?: number;
}

export interface CheckResult { valid: boolean; violations: Violation[]; limits: NetworkCapabilities }

const SEVERITY: Record<HealthState, number> = { ready: 0, degraded: 1, unavailable: 2, not_configured: 3 };
const worse = (a: CapabilityHealth, b: CapabilityHealth): CapabilityHealth => SEVERITY[b.state] > SEVERITY[a.state] ? b : a;
const NOT_CONFIGURED_CODES = new Set(["SOCIAL_CREDENTIALS_MISSING", "SOCIAL_NOT_CONFIGURED", "SOCIAL_NETWORK_UNKNOWN"]);
const FIXED_CODE = /^[A-Z][A-Z0-9_]{0,95}$/;
const READY: CapabilityHealth = { state: "ready", code: "SOCIAL_READY" };

interface Final { to: PostState; code: string | null; remoteId?: string; url?: string }

const sha = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** D3: hash of (account, content, time). Media enter by content hash, so a renamed copy is the same post. */
export function idempotencyKey(account: string, post: Post, dueAt: number): string {
  // The first comment and the title join the key only when present, so keys of posts without them stay as they were.
  return sha([account, post.text, post.formats, post.links,
    post.media.map((item) => [item.kind, item.sha256, item.durationSeconds ?? null, item.alt ?? null]), dueAt,
    ...(post.firstComment === undefined ? [] : [post.firstComment]),
    ...(post.title === undefined ? [] : [{ title: post.title }])]);
}

export class SocialService {
  readonly store: SocialStore;
  private readonly now: () => number;
  private readonly networks: NetworkRegistry;
  private readonly mediaStoreRegistry: MediaStoreRegistry;
  private readonly accounts: Map<string, Account>;
  private mediaStoreCache: { store: MediaStore | undefined; code?: string } | undefined;
  private stopped = false;
  private coordinatorReported = false;
  private flushing = false;

  private readonly deps: ServiceDeps;
  /** History, statistics, archive and export files (T014, T015). */
  readonly exports: ExportsService;

  constructor(deps: ServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.networks = deps.networks ?? defaultNetworks;
    this.mediaStoreRegistry = deps.mediaStores ?? defaultMediaStores;
    this.store = new SocialStore(deps.dataPath);
    this.accounts = new Map(deps.settings.accounts.map((account) => [account.id, account]));
    this.exports = new ExportsService(this);
  }

  /** Current time (the injected clock). */
  clock(): number { return this.now(); }
  get dataPath(): string { return this.deps.dataPath; }
  get core(): ServiceDeps["core"] { return this.deps.core; }
  limit<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> { return limited(promise, ms, this.deps.deadline); }

  // ---- lifecycle -------------------------------------------------------------------------------

  /** Registers handlers, then reconciles persisted state with the core scheduler (restart safety). */
  start(): void {
    this.deps.schedule.onDue((job) => this.dispatch(job, false));
    this.deps.schedule.onMissed((job) => this.dispatch(job, true));
    this.store.deleteHealthExcept([...this.accounts.keys()]);
    for (const record of this.store.byState("publishing")) {
      // A crash between "publishing" and the answer: never resend, ask the owner (FR-012).
      if (this.store.transition(record.id, ["publishing"], "outcome_unknown", this.now(), { code: "SOCIAL_INTERRUPTED" })) {
        this.announce(this.fresh(record.id), "outcome_unknown");
      }
    }
    for (const record of this.store.byCommentState("sending")) {
      // A crash while adding the first comment: never resend it (spec 017 FR-008).
      if (this.store.commentTransition(record.id, "sending", "unknown", this.now(), { code: "SOCIAL_INTERRUPTED" })) this.announceComment(this.fresh(record.id));
    }
    for (const record of this.store.unattemptedComments()) {
      // Stopped between the post and its comment: the comment was never sent, but the owner adds it (no late comment).
      if (this.store.commentTransition(record.id, null, "failed", this.now(), { code: "SOCIAL_INTERRUPTED" })) this.announceComment(this.fresh(record.id));
    }
    const jobs = new Map(this.deps.schedule.list().map((job) => [job.key, job]));
    for (const record of this.store.byState("scheduled")) {
      const job = jobs.get(record.id);
      if (job !== undefined) { if (job.dueAt !== record.dueAt) this.arm(record); continue; }
      if (record.dueAt < this.now() - MISSED_GRACE_MS) this.markMissed(record.id);
      else this.arm(record);
    }
    for (const job of jobs.values()) {
      if (job.key === HEALTH_KEY) continue;
      if (job.key.startsWith(CLEANUP_PREFIX)) continue;
      if (job.key.startsWith(RENEW_PREFIX)) { if (!this.accounts.has(job.key.slice(RENEW_PREFIX.length))) this.deps.schedule.cancel(job.key); continue; }
      if (job.key.startsWith(SNAP_PREFIX)) { if (this.store.get(job.key.slice(SNAP_PREFIX.length).split(":")[0] ?? "")?.state !== "published") this.deps.schedule.cancel(job.key); continue; }
      if (this.store.get(job.key)?.state !== "scheduled") this.deps.schedule.cancel(job.key);
    }
    this.markUnknownNetworks();
    this.armRenewals(new Set(jobs.keys()));
    this.reconcileSnapshots(new Set(jobs.keys()));
    if (!jobs.has(HEALTH_KEY)) this.armHealth(FIRST_HEALTH_DELAY_MS);
    // Notices raised while starting cannot be delivered yet: retry them shortly after start.
    this.armNoticeRetry(NOTICE_FIRST_RETRY_MS);
    this.store.pruneNotices(this.now() - NOTICE_KEEP_MS);
    for (const record of this.store.byState("outcome_unknown")) {
      if (record.updatedAt < this.now() - UNKNOWN_COPY_KEEP_MS) void this.removeCopies(record.id);
    }
  }

  stop(): void {
    this.stopped = true;
    this.store.close();
  }

  status(): string {
    const scheduled = this.store.byState("scheduled").length;
    const problems = this.store.healthRows().filter((row) => row.state !== "ready").length;
    const accounts = this.accountList().map((account) => `${account.id}=${this.storedState(account.id).state}`).join(", ");
    const failures = this.store.list({ limit: 50 }).filter((post) => post.code !== null)
      .slice(0, 5).map((post) => `${post.id}:${post.code}`).join(", ");
    return `accounts: ${this.accounts.size}, scheduled: ${scheduled}, problems: ${problems}; ${accounts}; recent failures: ${failures || "none"}`;
  }

  private arm(record: PostRecord): void {
    this.deps.schedule.at(record.id, record.dueAt, { postId: record.id });
  }

  private armHealth(delayMs: number): void {
    this.deps.schedule.at(HEALTH_KEY, this.now() + delayMs, { kind: "health" });
  }

  private async dispatch(job: ModuleJob, missed: boolean): Promise<void> {
    if (this.stopped) return;
    try {
      if (job.key === HEALTH_KEY) {
        // The next check is armed whatever happens to this one.
        try { await this.runHealth({ notify: true }); this.flushNotices(); } finally { this.armHealth(this.deps.settings.health.checkIntervalMinutes * 60_000); }
      } else if (job.key === NOTICES_KEY) {
        this.flushNotices();
        this.armNoticeRetry(NOTICE_RETRY_MS);
      } else if (job.key.startsWith(RENEW_PREFIX)) {
        await this.renewJob(job.key.slice(RENEW_PREFIX.length));
      } else if (job.key.startsWith(SNAP_PREFIX)) {
        await this.snapshotJob(job, missed);
      } else if (job.key.startsWith(CLEANUP_PREFIX)) {
        const handles = typeof job.payload === "object" && job.payload !== null && !Array.isArray(job.payload)
          ? job.payload["handles"] : undefined;
        if (Array.isArray(handles) && handles.every((handle): handle is string => typeof handle === "string")) {
          await this.cleanup(this.mediaStore().store, [...handles], job.key);
        } else this.deps.diagnostics.record("SOCIAL_CLEANUP_FAILED");
      } else if (missed) this.markMissed(job.key);
      else await this.publish(job.key);
    } catch {
      this.deps.diagnostics.record("SOCIAL_JOB_FAILED");
    }
  }

  // ---- lookups ---------------------------------------------------------------------------------

  account(id: string): Account | undefined { return this.accounts.get(id); }
  accountList(): Account[] { return [...this.accounts.values()]; }

  /** FR-035: the owner's laptop session or an agent listed on the account. No persona is built in. */
  permitted(agentId: string, account: Account, owner: boolean): boolean {
    if (!owner) return false;
    if (agentId === OWNER_LOCAL) return true;
    return account.permittedAgents.includes(agentId);
  }

  get(id: string): PostRecord | undefined { return this.store.get(id); }
  private fresh(id: string): PostRecord { return this.store.get(id)!; }

  list(filter: { accounts?: readonly string[]; state?: PostState; limit: number }): PostRecord[] { return this.store.list(filter); }

  /** Connector for an account, or the fixed code why there is none. Built per use so rotated secrets apply. */
  /** The account's network publishes a first comment itself (spec 017); false when its connector cannot be built. */
  publishesFirstComment(account: Account): boolean {
    const built = this.connector(account);
    return built.ok && built.connector.capabilities().firstComment !== undefined;
  }

  connector(account: Account): { ok: true; connector: Connector } | { ok: false; code: string } {
    const factory = this.networks.get(account.network);
    if (factory === undefined) return { ok: false, code: "SOCIAL_NETWORK_UNKNOWN" };
    try {
      const store = this.mediaStore();
      return { ok: true, connector: factory({
        account, now: this.now, mediaStore: store.store,
        secrets: { get: (name) => this.deps.core.secrets.get(`${account.id}_${name}`) },
      }) };
    } catch (error) {
      return { ok: false, code: codeOf(error) };
    }
  }

  private mediaStore(): { store: MediaStore | undefined; code?: string } {
    if (this.mediaStoreCache !== undefined) return this.mediaStoreCache;
    const config = this.deps.settings.mediaStore;
    let result: { store: MediaStore | undefined; code?: string };
    if (config === undefined) result = { store: undefined, code: "SOCIAL_MEDIA_STORE_MISSING" };
    else {
      const factory = this.mediaStoreRegistry.get(config.kind);
      if (factory === undefined) result = { store: undefined, code: "SOCIAL_MEDIA_STORE_UNKNOWN" };
      else {
        try { result = { store: factory({ options: config.options, now: this.now, secrets: this.deps.core.secrets }) }; }
        catch { result = { store: undefined, code: "SOCIAL_MEDIA_STORE_UNAVAILABLE" }; }
      }
    }
    this.mediaStoreCache = result;
    return result;
  }

  usable(account: string): { account: Account; connector: Connector } {
    const found = this.accounts.get(account);
    if (found === undefined) throw new SocialError("SOCIAL_ACCOUNT_UNKNOWN");
    const built = this.connector(found);
    if (!built.ok) throw new SocialError(built.code);
    return { account: found, connector: built.connector };
  }

  // ---- check and preview (T009) ------------------------------------------------------------------

  private async toPost(input: PostInput, workspace: string, anywhere: boolean): Promise<Post> {
    const media: MediaItem[] = [];
    for (const item of input.media) {
      media.push(await inspectMedia({ kind: item.kind, path: item.path, alt: item.alt, durationSeconds: item.durationSeconds }, workspace, anywhere));
    }
    const comment = input.firstComment?.trim() ?? "";
    const title = input.title?.trim() ?? "";
    return { ...(title === "" ? {} : { title }), text: input.text, formats: input.formats, links: input.links, media, ...(comment === "" ? {} : { firstComment: comment }) };
  }

  /** FR-008: network-agnostic check for other modules and abilities; never schedules or publishes. */
  async check(accountId: string, input: PostInput, workspace: string, anywhere = false): Promise<CheckResult> {
    const { connector } = this.usable(accountId);
    const post = await this.toPost(input, workspace, anywhere);
    const violations = checkPost(post, connector);
    return { valid: violations.length === 0, violations, limits: connector.capabilities() };
  }

  /** Writes a self-contained HTML page into `directory` (D6) and returns its path with the check result. */
  async preview(accountId: string, input: PostInput, workspace: string, anywhere: boolean, directory: string,
    options: { name?: string; at?: number } = {}): Promise<CheckResult & { path: string; warnings: string[] }> {
    const { account, connector } = this.usable(accountId);
    const original = await this.toPost(input, workspace, anywhere);
    // FR-033: the preview shows the links as they will go out; a preview has no post yet, so it uses a throwaway id.
    const { post, warnings } = await this.trackLinks(original, `preview-${randomUUID().slice(0, 8)}`);
    const violations = checkPost(post, connector);
    let rendered;
    try { rendered = connector.render(post); } catch { throw new SocialError("SOCIAL_CONNECTOR_ERROR"); }
    const safe = await this.safeDirectory(workspace, directory);
    const name = options.name ?? `${account.id}-${this.now()}-${randomUUID().slice(0, 6)}`;
    const snapshotId = `preview-${randomUUID()}`;
    try {
      const media: MediaItem[] = [];
      for (const [index, item] of rendered.media.entries()) media.push(await copyMedia(item, this.deps.dataPath, snapshotId, index, connector.capabilities().media.convertPhotos));
      const path = await writePreview(safe, name, {
        accountName: account.displayName, network: account.network, caps: connector.capabilities(), rendered: { ...rendered, media }, violations,
        scheduledFor: options.at === undefined ? undefined : this.formatTime(options.at),
      }, workspace);
      return { valid: violations.length === 0, violations, limits: connector.capabilities(), path, warnings };
    } finally { await this.removeCopies(snapshotId); }
  }

  /**
   * FR-033: links become tracked links tied to the post when Densemble Analytics offers them. Without it (or when a
   * link cannot be shortened) the links stay as they are and the result carries `links_not_tracked`.
   */
  private async trackLinks(post: Post, postId: string): Promise<{ post: Post; warnings: string[] }> {
    if (!hasLinks(post)) return { post, warnings: [] };
    let tracker: TrackedLinks | undefined;
    try { tracker = this.deps.trackedLinks?.(); } catch { tracker = undefined; }
    if (tracker === undefined) return { post, warnings: [LINKS_NOT_TRACKED] };
    const tracked = await rewriteLinks(post, (url) => tracker.shorten(url, postId));
    return { post: tracked.post, warnings: tracked.failed > 0 ? [LINKS_NOT_TRACKED] : [] };
  }

  /**
   * `directory` (absolute or relative to the workspace) must lie inside the workspace and no part of it may be a
   * symlink; missing parts are created. Returns the real path to write into.
   */
  async safeDirectory(workspace: string, directory: string): Promise<string> {
    const denied = new SocialError("SOCIAL_PREVIEW_PATH_DENIED");
    const rel = relative(resolve(workspace), resolve(workspace, directory));
    if (!within(resolve(workspace), resolve(workspace, directory)) || isAbsolute(rel)) throw denied;
    let current: string;
    try { current = await realpath(workspace); } catch { throw denied; }
    for (const segment of rel === "" ? [] : rel.split(sep)) {
      current = join(current, segment);
      try {
        const info = await lstat(current);
        if (info.isSymbolicLink() || !info.isDirectory()) throw denied;
      } catch (error) {
        if (error === denied) throw denied;
        try { await mkdir(current, { mode: 0o755 }); } catch { throw denied; }
      }
    }
    return current;
  }

  // ---- scheduling (T008) -----------------------------------------------------------------------

  async schedule(request: ScheduleRequest): Promise<ScheduleOutcome> {
    const { account, connector } = this.usable(request.account);
    if (!Number.isFinite(request.at) || request.at <= this.now()) throw new SocialError("SOCIAL_TIME_INVALID");
    const inspected = await this.toPost(request.post, request.workspace, request.anywhere);
    const violations = checkPost(inspected, connector);
    if (violations.length > 0) throw new SocialError("SOCIAL_POST_INVALID", violations);
    const idem = idempotencyKey(account.id, inspected, request.at);
    const existing = this.store.findLiveByIdem(idem);
    if (existing !== undefined) return { post: existing, duplicate: true, warnings: [] };

    const health = await this.checkAccount(account, false);
    const publishing = health.caps.publishing;
    if (publishing?.state === "unavailable" || publishing?.state === "not_configured") throw new SocialError(publishing.code);
    if (connector.capabilities().media.needsPublicUrl && inspected.media.length > 0) {
      const holder = this.mediaStore();
      if (holder.store === undefined) throw new SocialError(holder.code ?? "SOCIAL_MEDIA_STORE_MISSING");
      const checked = await this.limit(holder.store.check().catch(() => ({ ok: false } as const)),
        this.deps.timeouts?.healthMs ?? HEALTH_TIMEOUT_MS);
      if (checked === TIMED_OUT || !checked.ok) throw new SocialError("SOCIAL_MEDIA_STORE_UNAVAILABLE");
    }

    const id = `p-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    // Tracked links go in after the duplicate check (the key is made from what the caller sent) and are re-checked.
    const tracked = await this.trackLinks(inspected, id);
    if (tracked.post !== inspected) {
      const again = checkPost(tracked.post, connector);
      if (again.length > 0) throw new SocialError("SOCIAL_POST_INVALID", again);
    }
    let post: Post;
    try {
      post = { ...tracked.post, media: [] };
      for (const [index, item] of inspected.media.entries()) post.media.push(await copyMedia(item, this.deps.dataPath, id, index, connector.capabilities().media.convertPhotos));
      // A converted photo is checked again as it will go out (e.g. a PNG that becomes a JPEG over the size limit).
      if (post.media.some((item, index) => item.mimeType !== inspected.media[index]?.mimeType)) {
        const converted = checkPost(post, connector);
        if (converted.length > 0) throw new SocialError("SOCIAL_POST_INVALID", converted);
      }
    } catch (error) {
      await this.removeCopies(id);
      throw error;
    }
    const now = this.now();
    const record: PostRecord = {
      id, idem, account: account.id, network: account.network, state: "scheduled", dueAt: request.at, createdAt: now,
      updatedAt: now, scheduledBy: request.by, scope: request.scope, post, originalPost: inspected,
      remoteId: null, url: null, code: null, attempts: 0, revision: 0, comment: null,
    };
    try {
      this.store.insert(record);
    } catch {
      await this.removeCopies(id);
      const raced = this.store.findLiveByIdem(idem);
      if (raced !== undefined) return { post: raced, duplicate: true, warnings: [] };
      throw new SocialError("SOCIAL_STORAGE_FAILED");
    }
    try {
      this.arm(record);
    } catch {
      this.store.transition(id, ["scheduled"], "cancelled", this.now(), { code: "SOCIAL_STORAGE_FAILED" });
      await this.removeCopies(id);
      throw new SocialError("SOCIAL_STORAGE_FAILED");
    }
    return { post: record, duplicate: false, warnings: tracked.warnings };
  }

  async reschedule(id: string, at: number): Promise<PostRecord> {
    const record = this.store.get(id);
    if (record === undefined) throw new SocialError("SOCIAL_POST_NOT_FOUND");
    if (!Number.isFinite(at) || at <= this.now()) throw new SocialError("SOCIAL_TIME_INVALID");
    const idem = idempotencyKey(record.account, record.originalPost ?? record.post, at);
    let changed: boolean;
    try {
      changed = this.store.transition(id, ["scheduled", "missed"], "scheduled", this.now(), { dueAt: at, idem, code: null, bumpRevision: true });
    } catch {
      throw new SocialError("SOCIAL_POST_DUPLICATE");
    }
    if (!changed) throw new SocialError("SOCIAL_POST_NOT_CHANGEABLE");
    const updated = this.fresh(id);
    try {
      this.arm(updated);
    } catch {
      // Put the post and its old job back exactly as they were.
      this.store.transition(id, ["scheduled"], record.state, this.now(), { dueAt: record.dueAt, idem: record.idem, code: record.code });
      try { if (record.state === "scheduled") this.arm(record); else this.deps.schedule.cancel(id); } catch { /* the start reconcile rebuilds it */ }
      throw new SocialError("SOCIAL_STORAGE_FAILED");
    }
    return updated;
  }

  async cancel(id: string): Promise<PostRecord> {
    const record = this.store.get(id);
    if (record === undefined) throw new SocialError("SOCIAL_POST_NOT_FOUND");
    if (!this.store.transition(id, ["scheduled", "missed"], "cancelled", this.now(), {})) throw new SocialError("SOCIAL_POST_NOT_CHANGEABLE");
    this.deps.schedule.cancel(id);
    await this.removeCopies(id);
    return this.fresh(id);
  }

  private async removeCopies(id: string): Promise<void> {
    await rm(join(this.deps.dataPath, "media", id), { recursive: true, force: true }).catch(() => undefined);
  }

  // ---- publishing (D2, D5) ---------------------------------------------------------------------

  private markMissed(id: string): void {
    if (this.store.transition(id, ["scheduled"], "missed", this.now(), { code: "SOCIAL_MISSED" })) {
      this.deps.schedule.cancel(id);
      this.announce(this.fresh(id), "missed");
    }
  }

  /** Failed before any network call (or definitively rejected): terminal, so the media copy goes. */
  private fail(id: string, code: string, expectDueAt?: number): void {
    const changed = this.store.transition(id, ["scheduled", "publishing"], "failed", this.now(), { code, ...(expectDueAt === undefined ? {} : { expectDueAt }) });
    if (changed) { this.announce(this.fresh(id), "failed"); void this.removeCopies(id); }
  }

  /**
   * Publishes a due post at most once. The row moves scheduled -> publishing (persisted) BEFORE the network call;
   * a second delivery of the same job, or a restart, finds a different state and does nothing / ends unknown.
   * The transition is guarded by the planned time that was read, so a reschedule in between wins.
   */
  async publish(id: string): Promise<void> {
    const record = this.store.get(id);
    if (record === undefined || record.state !== "scheduled") return;
    if (record.dueAt > this.now()) { this.arm(record); return; } // fired early or stale: wait for the real time
    if (this.now() - record.dueAt > MISSED_GRACE_MS) { this.markMissed(id); return; }
    const account = this.accounts.get(record.account);
    if (account === undefined) return this.fail(id, "SOCIAL_ACCOUNT_UNKNOWN", record.dueAt);
    const built = this.connector(account);
    if (!built.ok) return this.fail(id, built.code, record.dueAt);
    const { connector } = built;

    const violations = (() => { try { return checkPost(record.post, connector); } catch { return [{ code: "SOCIAL_CONNECTOR_ERROR", message: "" }]; } })();
    if (violations.length > 0) return this.fail(id, "SOCIAL_POST_INVALID", record.dueAt);

    const handles: string[] = [];
    const cleanupKey = `${CLEANUP_PREFIX}${id}:${randomUUID().slice(0, 8)}`;
    const media: (MediaItem & { url?: string })[] = record.post.media.map((item) => ({ ...item }));
    let store: MediaStore | undefined;
    try {
      if (connector.capabilities().media.needsPublicUrl && media.length > 0) {
        const holder = this.mediaStore();
        store = holder.store;
        if (store === undefined) return this.fail(id, holder.code ?? "SOCIAL_MEDIA_STORE_MISSING", record.dueAt);
        for (const item of media) {
          const stored = await store.put({ path: item.path, mimeType: item.mimeType }, MEDIA_TTL_SECONDS);
          handles.push(stored.handle);
          this.deps.schedule.at(cleanupKey, this.now() + MEDIA_TTL_SECONDS * 1000, { handles: [...handles] });
          item.url = stored.url;
        }
      }
    } catch (error) {
      await this.cleanup(store, handles, cleanupKey);
      return this.fail(id, codeOf(error, "SOCIAL_MEDIA_STORE_UNAVAILABLE"), record.dueAt);
    }

    // The single guard: only one caller can win this transition, only for the planned time read above, and it is
    // written to disk before any network call.
    if (!this.store.transition(id, ["scheduled"], "publishing", this.now(), { attempt: true, expectDueAt: record.dueAt })) {
      await this.cleanup(store, handles, cleanupKey);
      return;
    }

    const limit = this.deps.timeouts?.publishMs ?? connector.capabilities().publishTimeoutMs ?? PUBLISH_TIMEOUT_MS;
    const attempt = Promise.resolve().then(() => connector.publish({ ...record.post, media }, record.idem)).then(
      (outcome) => this.settle(outcome), (error: unknown) => this.settle(undefined, error));
    const result = await this.limit(attempt, limit);
    if (result === TIMED_OUT) {
      // No answer in time: the post stays `publishing` (restart makes it outcome_unknown), the owner is told, and a
      // late answer is still recorded. Never resent.
      const waiting = this.fresh(id);
      this.tell(waiting, `Мережа не відповіла вчасно на публікацію ${id}: ${this.accountLabel(waiting)}, «${textStart(waiting.post.text)}». ` +
        "Результат невідомий; перевірте мережу вручну. Повторно не надсилатиму.", `social-timeout:${id}:${waiting.revision}`);
      void attempt.then((late) => this.finish(id, late, store, handles, cleanupKey, connector))
        .catch(() => this.deps.diagnostics.record("SOCIAL_JOB_FAILED"));
      return;
    }
    await this.finish(id, result, store, handles, cleanupKey, connector);
  }

  private settle(outcome?: PublishOutcome, error?: unknown): Final {
    if (outcome === undefined) return { to: "outcome_unknown", code: codeOf(error, "SOCIAL_OUTCOME_UNKNOWN") }; // thrown: unknowable
    if (outcome.status === "published") return { to: "published", code: null, remoteId: outcome.remoteId, ...(outcome.url === undefined ? {} : { url: outcome.url }) };
    if (outcome.status === "handed_over") return { to: "handed_over", remoteId: outcome.remoteId, code: FIXED_CODE.test(outcome.code) ? outcome.code : "SOCIAL_HANDED_OVER" };
    if (outcome.status === "rejected") return { to: "failed", code: FIXED_CODE.test(outcome.code) ? outcome.code : "SOCIAL_PUBLISH_REJECTED" };
    return { to: "outcome_unknown", code: FIXED_CODE.test(outcome.code) ? outcome.code : "SOCIAL_OUTCOME_UNKNOWN" };
  }

  private async finish(id: string, final: Final, store: MediaStore | undefined, handles: string[], cleanupKey: string,
    connector: Connector): Promise<void> {
    // Stopped meanwhile: the row stays `publishing`, so the next start turns it into outcome_unknown (never resent).
    if (this.stopped) return;
    const changed = this.store.transition(id, ["publishing"], final.to, this.now(), {
      code: final.code, ...(final.remoteId === undefined ? {} : { remoteId: final.remoteId }), ...(final.url === undefined ? {} : { url: final.url }),
    });
    if (!changed) return;
    // The first comment goes right after the post, before any cleanup, so it really is the first (spec 017).
    if (final.to === "published") await this.addComment(id, connector);
    // Links expire on their own; remove after publishing or failure (FR-017), keep for an unknown outcome.
    if (final.to !== "outcome_unknown") { await this.cleanup(store, handles, cleanupKey); await this.removeCopies(id); }
    if (final.to === "published") this.armSnapshots(this.fresh(id));
    this.announce(this.fresh(id), final.to);
  }

  /**
   * Adds a published post's first comment once (spec 017 FR-008): `sending` is written before the network call, so a
   * restart or a late answer never sends it again; an unanswered call ends `unknown`.
   */
  private async addComment(id: string, connector: Connector): Promise<void> {
    const record = this.fresh(id);
    const text = record.post.firstComment;
    if (text === undefined) return;
    if (!this.store.commentTransition(id, null, "sending", this.now())) return;
    let final: { to: CommentState; id?: string; code: string | null };
    if (record.remoteId === null) final = { to: "failed", code: "SOCIAL_OUTCOME_UNKNOWN" };
    else if (connector.comment === undefined) final = { to: "failed", code: "SOCIAL_FIRST_COMMENT_UNSUPPORTED" };
    else {
      const remoteId: string = record.remoteId;
      const attempt = Promise.resolve().then(() => connector.comment!(remoteId, text, `${record.idem}:comment`));
      const result = await this.limit(attempt.catch(() => undefined), this.deps.timeouts?.publishMs ?? PUBLISH_TIMEOUT_MS);
      if (result === TIMED_OUT || result === undefined) final = { to: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" };
      else if (result.status === "published") final = { to: "added", id: result.remoteId, code: null };
      else if (result.status === "rejected") final = { to: "failed", code: FIXED_CODE.test(result.code) ? result.code : "SOCIAL_PUBLISH_REJECTED" };
      else final = { to: "unknown", code: FIXED_CODE.test(result.code) ? result.code : "SOCIAL_OUTCOME_UNKNOWN" };
    }
    if (this.stopped) return; // stays `sending`: the next start makes it unknown
    if (this.store.commentTransition(id, "sending", final.to, this.now(), { ...(final.id === undefined ? {} : { id: final.id }), code: final.code })
      && final.to !== "added") this.announceComment(this.fresh(id));
  }

  /** A first comment not added: the owner gets the cause and the text to paste by hand (quiet for module posts, spec 014). */
  private announceComment(record: PostRecord): void {
    const code = record.comment?.code ?? "SOCIAL_OUTCOME_UNKNOWN";
    const head = record.comment?.state === "unknown" ? "невідомо, чи додано перший коментар" : "перший коментар не додано";
    this.tell(record, `Публікація ${record.id} вийшла (${this.accountLabel(record)}${record.url === null ? "" : `, ${record.url}`}), але ${head}. ` +
      `${code}: ${describe(code)} Додайте вручну: ${record.post.firstComment ?? ""}`, `social-comment:${record.id}`);
  }

  private async cleanup(store: MediaStore | undefined, handles: string[], key: string): Promise<void> {
    const failed: string[] = [];
    for (const handle of handles.splice(0)) {
      try {
        if (store === undefined) throw new SocialError("SOCIAL_MEDIA_STORE_UNAVAILABLE");
        await store.remove(handle);
      } catch { failed.push(handle); }
    }
    if (failed.length === 0) this.deps.schedule.cancel(key);
    else {
      this.deps.diagnostics.record("SOCIAL_CLEANUP_FAILED");
      this.deps.schedule.at(key, this.now() + CLEANUP_RETRY_MS, { handles: failed });
    }
  }

  // ---- notifications (FR-011) ------------------------------------------------------------------

  formatTime(epochMs: number): string {
    const zone = this.deps.settings.timeZone;
    const text = new Intl.DateTimeFormat("sv-SE", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(epochMs));
    return `${text} (${zone})`;
  }

  private accountLabel(record: PostRecord): string {
    const account = this.accounts.get(record.account);
    return `${account?.displayName ?? record.account} (${record.network})`;
  }

  /**
   * Persists the notice first, then tries to deliver it. A notice that could not be delivered stays pending and is
   * retried by `flushNotices`, so a notice raised while the service is still starting is not lost.
   * A post scheduled by a module is reported by that module (spec 014 FR-010): nothing is sent here.
   */
  private tell(record: PostRecord, text: string, key: string): void {
    if (record.scheduledBy.startsWith("module:")) return;
    // The owner's own computer has no chat of its own: the owner notice is the delivery.
    const scope = record.scope !== null && record.scheduledBy !== OWNER_LOCAL ? record.scope : null;
    this.store.addNotice({ key, text, scope, createdAt: this.now() });
    this.deliver(key);
  }

  /** Arms the retry job when notices are pending and none is armed (an armed one is not pushed out). */
  private armNoticeRetry(delayMs: number): void {
    if (this.flushing || this.store.pendingNotices().length === 0) return;
    if (this.deps.schedule.list().some((job) => job.key === NOTICES_KEY)) return;
    try { this.deps.schedule.at(NOTICES_KEY, this.now() + delayMs, { kind: "notices" }); } catch { /* retried on the next health tick */ }
  }

  /**
   * One delivery per notice (spec 014 FR-010): to the chat the post was scheduled from; to the coordinator only when
   * there is no such chat or it refuses the message.
   */
  private deliver(key: string): void {
    const notice = this.store.getNotice(key);
    if (notice === undefined) return;
    let sent = false;
    if (notice.scope !== null) {
      try { sent = this.deps.chat.send(notice.scope, notice.text, `${key}:chat`); } catch { sent = false; }
    }
    if (!sent) {
      if (this.deps.core.canNotifyOwner === false) {
        if (!this.coordinatorReported) { this.coordinatorReported = true; this.deps.diagnostics.record("SOCIAL_NO_COORDINATOR"); }
      } else {
        try { sent = this.deps.core.notifyOwner(notice.text, key); } catch { sent = false; }
      }
    }
    if (sent) { this.store.markNotice(key, "owner"); this.store.markNotice(key, "chat"); }
    this.armNoticeRetry(NOTICE_FIRST_RETRY_MS);
  }

  /** Retries every notice that was not delivered yet. */
  flushNotices(): void {
    this.flushing = true;
    try { for (const notice of this.store.pendingNotices()) this.deliver(notice.key); } finally { this.flushing = false; }
  }

  /** Only problems are announced (spec 014 FR-008, FR-009): scheduling and publishing are quiet. */
  private announce(record: PostRecord, state: PostState): void {
    const label = `${this.accountLabel(record)}, «${textStart(record.post.text)}»`;
    const code = record.code ?? "";
    let text: string;
    switch (state) {
      case "failed": text = `Не вдалося опублікувати ${record.id}: ${label}. ${code}: ${describe(code)}`; break;
      case "outcome_unknown": text = `Невідомо, чи вийшла публікація ${record.id}: ${label}. ${code}: ${describe(code)} Повторно не надсилатиму.`; break;
      case "handed_over": text = `Відео ${record.id} передано, але завершити публікацію маєте ви: ${label}. ${describe(code)}` +
        (record.post.text === "" ? "" : ` Підпис: ${record.post.text}`); break;
      case "missed": text = `Час публікації ${record.id} минув, поки Densemble не працював: ${label}, було ${this.formatTime(record.dueAt)}. ` +
        "Скажіть агентові: опублікувати зараз, новий час (social_reschedule) або скасувати (social_cancel)."; break;
      default: return;
    }
    this.tell(record, text, `social-outcome:${record.id}:${record.revision}:${record.attempts}:${state}`);
  }

  // ---- accounts without an installed network ------------------------------------------------------

  /** An account whose network has no connector is `not_configured` at once; the other accounts are untouched. */
  private markUnknownNetworks(): void {
    for (const account of this.accounts.values()) {
      if (this.networks.get(account.network) !== undefined) continue;
      this.deps.diagnostics.record("SOCIAL_NETWORK_UNKNOWN");
      const before = this.store.healthRows(account.id).find((row) => row.capability === "publishing");
      this.store.putHealth({ account: account.id, capability: "publishing", state: "not_configured", code: "SOCIAL_NETWORK_UNKNOWN",
        updatedAt: this.now(), notifiedCode: before?.code === "SOCIAL_NETWORK_UNKNOWN" ? before.notifiedCode : null, expiresAt: null });
    }
  }

  // ---- daily token renewal -----------------------------------------------------------------------

  /** One job per account that may renew (a connector with `renew`, or one that cannot be built yet); persisted by the core. */
  private armRenewals(existing: ReadonlySet<string>): void {
    for (const account of this.accounts.values()) {
      const key = `${RENEW_PREFIX}${account.id}`;
      if (existing.has(key) || this.networks.get(account.network) === undefined) continue;
      const built = this.connector(account);
      if (built.ok && built.connector.renew === undefined) continue;
      try { this.deps.schedule.at(key, this.now() + FIRST_RENEW_DELAY_MS, { kind: "renew", account: account.id }); } catch { /* armed again at the next start */ }
    }
  }

  private async renewJob(accountId: string): Promise<void> {
    const account = this.accounts.get(accountId);
    if (account === undefined) return;
    let again = true;
    try { again = await this.renewAccount(account); }
    finally {
      // Exactly one next run, a day later, whatever happened: no tight loop, and a crash here is repaired at start.
      if (again && !this.stopped) {
        try { this.deps.schedule.at(`${RENEW_PREFIX}${accountId}`, this.now() + DAY_MS, { kind: "renew", account: accountId }); } catch { /* start re-arms */ }
      }
    }
  }

  /** Returns false when the account's network has nothing to renew (no further runs needed). */
  private async renewAccount(account: Account): Promise<boolean> {
    const built = this.connector(account);
    if (!built.ok) return true; // not connected yet; health reports that, and tomorrow may differ
    const { connector } = built;
    if (connector.renew === undefined) return false;
    const before = this.store.renewal(account.id);
    try {
      const waited = await this.limit(connector.renew(), RENEW_TIMEOUT_MS);
      if (waited === TIMED_OUT) throw new SocialError("SOCIAL_NETWORK_UNREACHABLE");
      this.store.putRenewal({ account: account.id, code: null, updatedAt: this.now(), notifiedCode: null });
    } catch (error) {
      const code = codeOf(error, "SOCIAL_RENEW_FAILED");
      const since = before?.code === code ? before.updatedAt : this.now();
      let notified = before?.code === code ? before.notifiedCode : null;
      if (notified !== code) {
        const sent = this.sendOwner(`Соцмережі: не вдалося поновити доступ ${account.displayName} (${account.network}). ${describe(code)}`,
          `social-renew:${account.id}:${code}:${since}`);
        if (sent) notified = code;
      }
      this.store.putRenewal({ account: account.id, code, updatedAt: since, notifiedCode: notified });
      this.deps.diagnostics.record("SOCIAL_RENEW_FAILED");
    }
    return true;
  }

  /** Delivers a plain notice to the owner; false when it could not be delivered (the caller retries later). */
  private sendOwner(text: string, key: string): boolean {
    if (this.deps.core.canNotifyOwner === false) {
      if (!this.coordinatorReported) { this.coordinatorReported = true; this.deps.diagnostics.record("SOCIAL_NO_COORDINATOR"); }
      return false;
    }
    try { return this.deps.core.notifyOwner(text, key); } catch { return false; }
  }

  // ---- metrics snapshots at +1h, +1d, +7d (T015, FR-021) ---------------------------------------------

  /** Figures are recorded only for networks that give live statistics; a file-based source has no "live" figure. */
  private snapshotsPossible(account: Account): boolean {
    const built = this.connector(account);
    if (!built.ok || built.connector.readStats === undefined) return false;
    const source = built.connector.capabilities().stats.source;
    return source === "network" || source === "reader-account";
  }

  private armSnapshots(record: PostRecord): void {
    const account = this.accounts.get(record.account);
    if (account === undefined || record.remoteId === null || !this.snapshotsPossible(account)) return;
    for (const { slot, offsetMs } of SNAPSHOT_SLOTS) {
      try { this.deps.schedule.at(`${SNAP_PREFIX}${record.id}:${slot}`, record.updatedAt + offsetMs, { postId: record.id, slot, attempt: 0 }); } catch { /* repaired at start */ }
    }
  }

  /** After a crash between publishing and arming: arm the slots still in the future that have neither a job nor a row. */
  private reconcileSnapshots(existing: ReadonlySet<string>): void {
    for (const record of this.store.byState("published")) {
      if (record.updatedAt < this.now() - SNAPSHOT_RECONCILE_MS || record.remoteId === null) continue;
      const account = this.accounts.get(record.account);
      if (account === undefined) continue;
      const done = new Set(this.store.snapshots(record.id).map((row) => row.slot));
      const open = SNAPSHOT_SLOTS.filter(({ slot, offsetMs }) => !done.has(slot) && !existing.has(`${SNAP_PREFIX}${record.id}:${slot}`) && record.updatedAt + offsetMs > this.now());
      if (open.length === 0 || !this.snapshotsPossible(account)) continue;
      for (const { slot, offsetMs } of open) {
        try { this.deps.schedule.at(`${SNAP_PREFIX}${record.id}:${slot}`, record.updatedAt + offsetMs, { postId: record.id, slot, attempt: 0 }); } catch { /* next start */ }
      }
    }
  }

  private async snapshotJob(job: ModuleJob, missed: boolean): Promise<void> {
    const [postId, slot] = job.key.slice(SNAP_PREFIX.length).split(":");
    const slotInfo = SNAPSHOT_SLOTS.find((item) => item.slot === slot);
    const record = postId === undefined ? undefined : this.store.get(postId);
    if (record === undefined || slotInfo === undefined || record.state !== "published" || record.remoteId === null) return;
    const takenAt = this.now();
    // Overdue by more than the grace window (the service was off): a late figure would be mislabelled, so say it is missing.
    if (missed) { this.store.putSnapshot({ postId: record.id, slot: slotInfo.slot, takenAt, metrics: null, code: "SOCIAL_MISSED" }); return; }
    if (this.store.snapshots(record.id).some((row) => row.slot === slotInfo.slot && row.metrics !== null)) return;
    const account = this.accounts.get(record.account);
    let code: string | null = null;
    let metrics: Record<string, number> | null = null;
    if (account === undefined) code = "SOCIAL_ACCOUNT_UNKNOWN";
    else {
      const built = this.connector(account);
      if (!built.ok) code = built.code;
      else if (built.connector.readStats === undefined) code = "SOCIAL_CAPABILITY_UNSUPPORTED";
      else {
        try {
          const waited = await this.limit(built.connector.readStats({ from: record.dueAt - 10 * 60_000, to: record.updatedAt + 10 * 60_000 }), SNAPSHOT_TIMEOUT_MS);
          if (waited === TIMED_OUT) code = "SOCIAL_NETWORK_UNREACHABLE";
          else {
            const entry = waited.find((item) => item.remoteId === record.remoteId);
            if (entry === undefined || Object.keys(entry.metrics).length === 0) code = "SOCIAL_STATS_NO_DATA";
            else metrics = entry.metrics;
          }
        } catch (error) { code = codeOf(error, "SOCIAL_CONNECTOR_ERROR"); }
      }
    }
    this.store.putSnapshot({ postId: record.id, slot: slotInfo.slot, takenAt: this.now(), metrics, code });
    const attempt = typeof (job.payload as { attempt?: unknown } | null)?.attempt === "number" ? (job.payload as { attempt: number }).attempt : 0;
    if (metrics === null && code !== null && RETRYABLE.has(code) && attempt < SNAPSHOT_MAX_RETRIES && !this.stopped) {
      try { this.deps.schedule.at(job.key, this.now() + SNAPSHOT_RETRY_MS, { postId: record.id, slot: slotInfo.slot, attempt: attempt + 1 }); } catch { /* the failure row stays */ }
    }
  }

  // ---- health (T010) ---------------------------------------------------------------------------

  /** Checks one account in isolation: nothing it throws can reach another account. */
  private async checkAccount(account: Account, live: boolean): Promise<{ caps: Partial<Record<Capability, CapabilityHealth>>; expiresAt?: number }> {
    const factory = this.networks.get(account.network);
    if (factory === undefined) return { caps: { publishing: { state: "not_configured", code: "SOCIAL_NETWORK_UNKNOWN" } } };
    const built = this.connector(account);
    if (!built.ok) {
      return { caps: { publishing: { state: NOT_CONFIGURED_CODES.has(built.code) ? "not_configured" : "unavailable", code: built.code } } };
    }
    const { connector } = built;
    const caps = connector.capabilities();
    const declared: Capability[] = ["publishing", ...(caps.history !== "none" ? ["history" as const] : []),
      ...(caps.stats.source !== "none" ? ["statistics" as const] : [])];
    const result: Partial<Record<Capability, CapabilityHealth>> = {};
    for (const capability of declared) result[capability] = READY;
    let expiresAt: number | undefined;
    if (connector.health !== undefined) {
      try {
        const waited = await this.limit(connector.health(), this.deps.timeouts?.healthMs ?? HEALTH_TIMEOUT_MS);
        if (waited === TIMED_OUT) throw new SocialError("SOCIAL_HEALTH_TIMEOUT");
        const report = waited;
        for (const capability of declared) {
          const reported = report.capabilities[capability];
          if (reported !== undefined) result[capability] = {
            state: reported.state, code: FIXED_CODE.test(reported.code) ? reported.code : "SOCIAL_CONNECTOR_ERROR" };
        }
        expiresAt = report.expiresAt;
      } catch (error) {
        result["publishing"] = { state: "unavailable", code: codeOf(error, "SOCIAL_NETWORK_UNREACHABLE") };
      }
    }
    if (caps.media.needsPublicUrl) {
      const holder = this.mediaStore();
      let dependency: CapabilityHealth = READY;
      if (holder.store === undefined) dependency = { state: "degraded", code: holder.code ?? "SOCIAL_MEDIA_STORE_MISSING" };
      else if (live) {
        const waited = await this.limit(holder.store.check().catch(() => ({ ok: false } as const)), this.deps.timeouts?.healthMs ?? HEALTH_TIMEOUT_MS);
        const checked = waited === TIMED_OUT ? { ok: false } as const : waited;
        if (!checked.ok) dependency = { state: "degraded", code: "SOCIAL_MEDIA_STORE_UNAVAILABLE" };
      }
      result["publishing"] = worse(result["publishing"] ?? READY, dependency);
    }
    if (expiresAt !== undefined) {
      const warningDays = account.network === "linkedin" ? Math.max(7, this.deps.settings.health.expiryWarningDays)
        : this.deps.settings.health.expiryWarningDays;
      const warnAt = expiresAt - warningDays * 86_400_000;
      if (expiresAt <= this.now()) result["publishing"] = worse(result["publishing"] ?? READY, { state: "unavailable", code: "SOCIAL_CREDENTIALS_EXPIRED" });
      else if (warnAt <= this.now()) result["publishing"] = worse(result["publishing"] ?? READY, { state: "degraded", code: "SOCIAL_CREDENTIALS_EXPIRING" });
    }
    // A failed automatic renewal (daily job) keeps showing until a renewal succeeds.
    const renewal = this.store.renewal(account.id);
    if (renewal?.code != null) {
      result["publishing"] = worse(result["publishing"] ?? READY, { state: renewal.code === "SOCIAL_CREDENTIALS_EXPIRED" ? "unavailable" : "degraded", code: renewal.code });
    }
    return { caps: result, ...(expiresAt === undefined ? {} : { expiresAt }) };
  }

  /**
   * Live check of accounts (FR-029). Each account is isolated (D5). With `notify`, each new problem is announced to
   * the owner once (FR-030): a problem is announced again only after it was resolved or its code changed.
   */
  async runHealth(options: { accounts?: readonly string[]; notify: boolean }): Promise<AccountHealth[]> {
    const targets = [...this.accounts.values()].filter((account) => options.accounts === undefined || options.accounts.includes(account.id));
    const out: AccountHealth[] = [];
    const announce: string[] = [];
    const toMark: { account: string; capability: Capability; code: string }[] = [];
    for (const account of targets) {
      let checked: { caps: Partial<Record<Capability, CapabilityHealth>>; expiresAt?: number };
      try { checked = await this.checkAccount(account, true); }
      catch { checked = { caps: { publishing: { state: "unavailable", code: "SOCIAL_HEALTH_CHECK_FAILED" } } }; }
      const previous = new Map(this.store.healthRows(account.id).map((row) => [row.capability, row]));
      const rows: AccountHealth["capabilities"] = [];
      for (const capability of CAPABILITIES) {
        const state = checked.caps[capability];
        if (state === undefined) continue;
        const before = previous.get(capability);
        let notifiedCode = state.state === "ready" ? null : before?.notifiedCode ?? null;
        // The renewal job already told the owner about its own failure: not announced a second time here.
        if (capability === "publishing" && state.state !== "ready" && this.store.renewal(account.id)?.notifiedCode === state.code) notifiedCode = state.code;
        if (options.notify && state.state !== "ready" && notifiedCode !== state.code) {
          announce.push(`${account.displayName}: ${describe(state.code)}`);
          toMark.push({ account: account.id, capability, code: state.code });
        }
        this.store.putHealth({ account: account.id, capability, state: state.state, code: state.code, updatedAt: this.now(), notifiedCode, expiresAt: checked.expiresAt ?? null });
        rows.push(state.state === "ready" ? { capability, ...state } : { capability, ...state, cause: reasonFor(state.code).cause, fix: reasonFor(state.code).fix });
      }
      out.push({ id: account.id, network: account.network, displayName: account.displayName, state: this.accountState(rows), capabilities: rows,
        ...(checked.expiresAt === undefined ? {} : { expiresAt: checked.expiresAt }) });
    }
    if (announce.length > 0) {
      let sent = false;
      if (this.deps.core.canNotifyOwner === false) {
        if (!this.coordinatorReported) { this.coordinatorReported = true; this.deps.diagnostics.record("SOCIAL_NO_COORDINATOR"); }
      } else {
        try {
          sent = this.deps.core.notifyOwner(`Соцмережі: нова проблема.\n${announce.map((line) => `• ${line}`).join("\n")}`,
            `social-health:${this.now()}:${sha(announce).slice(0, 12)}`);
        } catch { sent = false; }
      }
      // Only a delivered notice counts as announced; otherwise the problem is announced again on the next check.
      if (sent) for (const mark of toMark) {
        const row = this.store.healthRows(mark.account).find((item) => item.capability === mark.capability);
        if (row !== undefined && row.code === mark.code) this.store.putHealth({ ...row, notifiedCode: mark.code });
      }
    }
    return out;
  }

  /** Account state from its capabilities: publishing decides; a lesser capability problem only degrades. */
  accountState(rows: readonly { capability: Capability; state: HealthState }[]): HealthState {
    const publishing = rows.find((row) => row.capability === "publishing")?.state ?? "unavailable";
    if (publishing !== "ready") return publishing;
    return rows.some((row) => row.state !== "ready") ? "degraded" : "ready";
  }

  /** Last stored state per account (no network calls). */
  storedState(accountId: string): { state: HealthState | "not_checked"; code?: string } {
    const account = this.accounts.get(accountId);
    if (account !== undefined && this.networks.get(account.network) === undefined) return { state: "not_configured", code: "SOCIAL_NETWORK_UNKNOWN" };
    const rows = this.store.healthRows(accountId);
    if (rows.length === 0) return { state: "not_checked" };
    const state = this.accountState(rows);
    const first = rows.find((row) => row.state !== "ready");
    return first === undefined ? { state } : { state, code: first.code };
  }

  /** Supported networks that no configured account uses, for the health report (FR-029). */
  unconfiguredNetworks(): string[] {
    const used = new Set(this.accountList().map((account) => account.network));
    return this.networks.networks().filter((network) => !used.has(network));
  }
}
