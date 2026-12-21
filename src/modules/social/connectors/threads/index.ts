import type {
  AccountStats, Connector, ConnectorEnv, ConnectorFactory, HealthReport, HistoryEntry, NetworkRegistry, Period, PublishOutcome, RenderedPost, StatsEntry,
} from "../contract.js";
import type { MediaStore } from "../../media/store.js";
import { SocialError, codeOf, describe } from "../../model/reasons.js";
import type { Capability, CapabilityHealth, NetworkCapabilities, Post, PublishablePost, PublishMedia, Violation } from "../../model/types.js";
import { ThreadsApi, ThreadsApiError, asNumber, asRecord, asString, type FetchLike } from "./api.js";
import { FileTokenVault, hashToken, type TokenRecord, type TokenVault } from "./vault.js";
import { checkAgainst } from "../../core/check.js";

export { THREADS_REASONS } from "./reasons.js";
export { FileTokenVault, MemoryTokenVault, type TokenRecord, type TokenVault } from "./vault.js";

export const NETWORK = "threads";
/** Secret names read (stored by the setup command as `<accountId>_<name>`). */
export const SECRET_NAMES = { token: "access_token", userId: "user_id", expiresAt: "token_expires_at", issuedAt: "token_issued_at" } as const;

const DAY_MS = 86_400_000;
const MEDIA_TTL_SECONDS = 3_600;
const POLL_MAX_MS = 300_000; // docs: poll at most 5 minutes

export interface ThreadsOptions {
  /** Injected transport; defaults to global fetch. */
  fetch?: FetchLike;
  /** Directory for the refreshed-token file (outside the workspace). Without it, `renew` refuses. */
  dataDir?: string;
  /** If given, `dataDir` inside it is refused. */
  workspaceRoot?: string;
  /** Replaces the file vault (tests). */
  vault?: TokenVault;
  /** Shared-core scheduler adapter. No connector-owned processing timers. */
  waitUntil?: (at: number) => Promise<void>;
  /** Legacy test adapter; production should use waitUntil. */
  sleep?: (ms: number) => Promise<void>;
  deadline?: (timeoutMs: number) => { signal: AbortSignal; cancel(): void };
  requestTimeoutMs?: number;
  pollIntervalMs?: number;
  /** Renew when less than this remains (default 20 days). */
  renewBeforeMs?: number;
}

export const THREADS_CAPABILITIES: NetworkCapabilities = {
  network: NETWORK,
  // Docs: 500 characters; emoji counted by UTF-8 bytes. Plain text only: no rich formatting in the API.
  text: { maxChars: 500, formats: [], links: true },
  media: {
    maxItems: 20, maxPhotos: 20, maxVideos: 20, allowMix: true, // carousel 2..20, images and videos together
    photoMimeTypes: ["image/jpeg", "image/png"], videoMimeTypes: ["video/mp4", "video/quicktime"],
    maxPhotoBytes: 8 * 1024 * 1024, maxVideoBytes: 1024 * 1024 * 1024, maxVideoSeconds: 300, needsPublicUrl: true,
  },
  history: "network",
  stats: { source: "network", metrics: ["views", "likes", "replies", "reposts", "quotes", "shares", "followers_count"] },
  // Batch processing is bounded at 8 minutes; allow transport and cleanup headroom.
  publishTimeoutMs: 600_000,
};

const URL_IN_TEXT = /(?:https?:\/\/|www\.)[^\s]+/g;

function utf8Length(text: string): number {
  let total = 0;
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)) {
    total += /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(segment) ? Buffer.byteLength(segment, "utf8") : [...segment].length;
  }
  return total;
}

function uniqueLinks(post: Post): string[] {
  return [...new Set([...(post.text.match(URL_IN_TEXT) ?? []), ...post.links.map((link) => link.url)]
    .map((url) => url.replace(/[.,!?;:)\]}]+$/, "")))];
}

const violation = (code: string, detail?: string): Violation =>
  detail === undefined ? { code, message: describe(code) } : { code, message: describe(code), detail };

interface TokenState { token: string; expiresAt?: number; issuedAt?: number }

function numberSecret(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function rejected(code: string): PublishOutcome { return { status: "rejected", code }; }

class ThreadsConnector implements Connector {
  readonly network = NETWORK;
  private readonly api: ThreadsApi;
  private readonly vault: TokenVault | undefined;
  private readonly waitUntil: ((at: number) => Promise<void>) | undefined;
  private readonly pollIntervalMs: number;
  private readonly renewBeforeMs: number;
  private memory: TokenRecord | undefined;
  private pendingPersistence = false;
  private renewing: Promise<{ expiresAt?: number }> | undefined;
  private readonly settled = new Map<string, PublishOutcome>();
  private readonly inFlight = new Map<string, Promise<PublishOutcome>>();

  private readonly env: ConnectorEnv;
  constructor(env: ConnectorEnv, options: ThreadsOptions, vault: TokenVault | undefined) {
    this.env = env;
    this.api = new ThreadsApi({ fetch: options.fetch ?? ((url, init) => fetch(url, init)), requestTimeoutMs: options.requestTimeoutMs ?? 30_000,
      ...(options.deadline === undefined ? {} : { deadline: options.deadline }) });
    this.vault = vault;
    this.waitUntil = options.waitUntil ?? (options.sleep === undefined ? undefined : (at) => options.sleep!(Math.max(0, at - env.now())));
    this.pollIntervalMs = Math.max(1000, options.pollIntervalMs ?? 60_000);
    this.renewBeforeMs = options.renewBeforeMs ?? 20 * DAY_MS;
  }

  capabilities(): NetworkCapabilities { return THREADS_CAPABILITIES; }

  validate(post: Post): Violation[] {
    const found: Violation[] = [];
    const length = utf8Length(post.text);
    if (length > THREADS_CAPABILITIES.text.maxChars) found.push(violation("SOCIAL_TEXT_TOO_LONG", `${length}/${THREADS_CAPABILITIES.text.maxChars}`));
    const links = uniqueLinks(post).length;
    if (links > 5) found.push(violation("SOCIAL_THREADS_TOO_MANY_LINKS", `${links}/5`));
    if (post.media.some((item) => item.alt !== undefined && [...item.alt].length > 1000)) found.push(violation("SOCIAL_THREADS_ALT_TOO_LONG"));
    // Hidden span targets cannot survive Threads' plain-text format without rewriting the approved text.
    if (post.links.some((link) => !post.text.includes(link.url))) found.push(violation("SOCIAL_THREADS_LINK_NOT_VISIBLE"));
    return found;
  }

  render(post: Post): RenderedPost {
    const notes: string[] = [];
    if (post.formats.length > 0) notes.push("Threads не підтримує форматування тексту: воно буде відкинуто.");
    if (post.links.some((link) => !post.text.includes(link.url))) notes.push("Threads не підтримує гіперпосилань у тексті: адреса видима лише якщо вона є в самому тексті.");
    if (post.media.length > 1) notes.push("Кілька медіа вийдуть каруселлю (до 20 елементів); текст стане підписом каруселі.");
    return { text: post.text, formats: [], links: post.links, media: post.media, notes };
  }

  // ---- token ---------------------------------------------------------------------------------------

  private async resolveToken(): Promise<TokenState> {
    const secret = this.env.secrets.get(SECRET_NAMES.token);
    if (secret === undefined || secret === "") throw new SocialError("SOCIAL_CREDENTIALS_MISSING");
    const base = hashToken(secret);
    if (this.memory !== undefined && this.memory.baseHash !== base) {
      this.memory = undefined;
      this.pendingPersistence = false;
    }
    let record = await this.vault?.read(this.env.account.id).catch(() => { throw new SocialError("SOCIAL_THREADS_TOKEN_STORE_FAILED"); });
    if (record?.baseHash !== base) record = undefined;
    if (this.memory?.baseHash === base && (record === undefined || this.memory.refreshedAt >= record.refreshedAt)) record = this.memory;
    if (record !== undefined) return { token: record.accessToken, expiresAt: record.expiresAt, issuedAt: record.refreshedAt };
    const expiresAt = numberSecret(this.env.secrets.get(SECRET_NAMES.expiresAt));
    const issuedAt = numberSecret(this.env.secrets.get(SECRET_NAMES.issuedAt));
    return { token: secret, ...(expiresAt === undefined ? {} : { expiresAt }), ...(issuedAt === undefined ? {} : { issuedAt }) };
  }

  private userPath(): string {
    const id = this.env.secrets.get(SECRET_NAMES.userId);
    if (id === undefined || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new SocialError("SOCIAL_THREADS_ACCOUNT_MISMATCH");
    return id;
  }

  private async identity(token: string): Promise<void> {
    const expected = this.userPath();
    const actual = asString(asRecord(await this.api.get("/me", { fields: "id" }, token))["id"]);
    if (actual !== expected) throw new SocialError("SOCIAL_THREADS_ACCOUNT_MISMATCH");
  }

  private async authorized(): Promise<TokenState> {
    const state = await this.resolveToken();
    if (state.expiresAt !== undefined && state.expiresAt <= this.env.now()) throw new SocialError("SOCIAL_CREDENTIALS_EXPIRED");
    await this.identity(state.token);
    return state;
  }

  async renew(): Promise<{ expiresAt?: number }> {
    this.renewing ??= this.doRenew().finally(() => { this.renewing = undefined; });
    return this.renewing;
  }

  private async doRenew(): Promise<{ expiresAt?: number }> {
    const baseHash = hashToken(this.env.secrets.get(SECRET_NAMES.token) ?? "");
    if (this.pendingPersistence && this.memory?.baseHash === baseHash) {
      try { await this.vault!.write(this.env.account.id, this.memory); }
      catch { throw new SocialError("SOCIAL_THREADS_TOKEN_STORE_FAILED"); }
      this.pendingPersistence = false;
    }
    const state = await this.resolveToken();
    const now = this.env.now();
    if (state.expiresAt !== undefined && state.expiresAt <= now) throw new SocialError("SOCIAL_CREDENTIALS_EXPIRED");
    // Too early to renew: nothing to do (also covers "token younger than 24 h", the docs' minimum age).
    if (state.expiresAt !== undefined && state.expiresAt - now > this.renewBeforeMs) return { expiresAt: state.expiresAt };
    if (state.issuedAt !== undefined && now - state.issuedAt < DAY_MS) return state.expiresAt === undefined ? {} : { expiresAt: state.expiresAt };
    // Without a place to keep the new token, do not refresh: the result could not be persisted.
    if (this.vault === undefined) throw new SocialError("SOCIAL_THREADS_TOKEN_STORE_FAILED");
    if (state.issuedAt === undefined || state.expiresAt === undefined) throw new SocialError("SOCIAL_THREADS_TOKEN_METADATA_MISSING");
    await this.identity(state.token);
    let body: Record<string, unknown>;
    try { body = asRecord(await this.api.get("/refresh_access_token", { grant_type: "th_refresh_token" }, state.token)); }
    catch (error) {
      const code = codeOf(error, "SOCIAL_THREADS_REFRESH_FAILED");
      throw new SocialError(code === "SOCIAL_CREDENTIALS_EXPIRED" || code === "SOCIAL_NETWORK_UNREACHABLE" ? code : "SOCIAL_THREADS_REFRESH_FAILED");
    }
    const token = typeof body["access_token"] === "string" && body["access_token"] !== "" ? body["access_token"] : undefined;
    const seconds = asNumber(body["expires_in"]);
    if (token === undefined || seconds === undefined || seconds <= 0 || seconds > 60 * 86400) throw new SocialError("SOCIAL_THREADS_REFRESH_FAILED");
    const record: TokenRecord = { accessToken: token, expiresAt: now + seconds * 1000, refreshedAt: now, baseHash };
    this.memory = record; // keep working this session even if the file cannot be written
    this.pendingPersistence = true;
    try { await this.vault.write(this.env.account.id, record); }
    catch { throw new SocialError("SOCIAL_THREADS_TOKEN_STORE_FAILED"); }
    this.pendingPersistence = false;
    return { expiresAt: record.expiresAt };
  }

  // ---- publishing ----------------------------------------------------------------------------------

  async publish(post: PublishablePost, idempotencyKey: string): Promise<PublishOutcome> {
    const known = this.settled.get(idempotencyKey);
    if (known !== undefined) return known;
    let running = this.inFlight.get(idempotencyKey);
    if (running === undefined) {
      running = this.publishOnce(post).catch((): PublishOutcome => ({ status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" }))
        .then((outcome) => { if (outcome.status !== "rejected") this.settled.set(idempotencyKey, outcome); return outcome; })
        .finally(() => { this.inFlight.delete(idempotencyKey); });
      this.inFlight.set(idempotencyKey, running);
    }
    return running;
  }

  private async publishOnce(post: PublishablePost): Promise<PublishOutcome> {
    const deadline = this.env.now() + 480_000;
    if (checkAgainst(post, THREADS_CAPABILITIES).length > 0 || this.validate(post).length > 0) return rejected("SOCIAL_POST_INVALID");
    // Fallback path: the module's core service always puts media into the store and passes `item.url`, so in the module
    // this branch is not reached; it stays for standalone use of the connector (and its tests). It removes only what it created.
    const store: MediaStore | undefined = this.env.mediaStore;
    if (post.media.some((item) => item.url === undefined) && store === undefined) return rejected("SOCIAL_MEDIA_STORE_MISSING");
    let state: TokenState;
    try { state = await this.authorized(); } catch (error) { return rejected(codeOf(error, "SOCIAL_CREDENTIALS_MISSING")); }

    const handles: string[] = [];
    try {
      const urls: string[] = [];
      try {
        for (const item of post.media) {
          if (item.url !== undefined) { urls.push(item.url); continue; }
          const stored = await store!.put({ path: item.path, mimeType: item.mimeType }, MEDIA_TTL_SECONDS);
          handles.push(stored.handle);
          urls.push(stored.url);
        }
      } catch (error) { return rejected(codeOf(error, "SOCIAL_MEDIA_STORE_UNAVAILABLE")); }

      let containerId: string;
      try { containerId = await this.createContainers(post, urls, state.token, deadline); }
      catch (error) {
        if (codeOf(error) === "SOCIAL_OUTCOME_UNKNOWN") return { status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" };
        return rejected(codeOf(error, "SOCIAL_PUBLISH_REJECTED"));
      }

      if (this.env.now() >= deadline) return rejected("SOCIAL_THREADS_PROCESSING_TIMEOUT");
      return await this.sendPublish(containerId, state.token);
    } finally {
      if (store !== undefined) for (const handle of handles) await store.remove(handle).catch(() => undefined);
    }
  }

  private async createContainers(post: PublishablePost, urls: string[], token: string, deadline: number): Promise<string> {
    const user = this.userPath();
    const mediaFields = (item: PublishMedia, url: string): Record<string, string | undefined> =>
      item.kind === "photo" ? { media_type: "IMAGE", image_url: url, alt_text: item.alt } : { media_type: "VIDEO", video_url: url, alt_text: item.alt };
    const createId = async (params: Record<string, string | undefined>): Promise<string> => {
      if (this.env.now() >= deadline) throw new SocialError("SOCIAL_THREADS_PROCESSING_TIMEOUT");
      const id = asString(asRecord(await this.api.post(`/${user}/threads`, params, token))["id"]);
      if (id === undefined) throw new SocialError("SOCIAL_PUBLISH_REJECTED");
      return id;
    };
    const text = post.text === "" ? undefined : post.text;

    if (post.media.length === 0) {
      const id = await createId({ media_type: "TEXT", text, auto_publish_text: "false" });
      await this.waitFinished(id, token, deadline);
      return id;
    }
    if (post.media.length === 1) {
      const id = await createId({ ...mediaFields(post.media[0]!, urls[0]!), text });
      await this.waitFinished(id, token, deadline);
      return id;
    }
    const children: string[] = [];
    for (let index = 0; index < post.media.length; index += 1) {
      const id = await createId({ ...mediaFields(post.media[index]!, urls[index]!), is_carousel_item: "true" });
      children.push(id);
    }
    await this.waitFinished(children, token, deadline);
    const id = await createId({ media_type: "CAROUSEL", children: children.join(","), text });
    await this.waitFinished(id, token, deadline);
    return id;
  }

  /** Polls the container until FINISHED (docs: IN_PROGRESS, FINISHED, PUBLISHED, ERROR, EXPIRED). */
  private async waitFinished(containerId: string | string[], token: string, deadline: number): Promise<void> {
    const pending = new Set(typeof containerId === "string" ? [containerId] : containerId);
    const start = this.env.now();
    const attempts = Math.max(1, Math.ceil(POLL_MAX_MS / this.pollIntervalMs));
    for (let attempt = 0; attempt <= attempts; attempt += 1) {
      if (this.env.now() - start > POLL_MAX_MS) break;
      for (const id of pending) {
        if (this.env.now() >= deadline || this.env.now() - start > POLL_MAX_MS) throw new SocialError("SOCIAL_THREADS_PROCESSING_TIMEOUT");
        const body = asRecord(await this.api.get(`/${encodeURIComponent(id)}`, { fields: "status,error_message" }, token));
        const status = asString(body["status"]);
        if (status === "FINISHED") { pending.delete(id); continue; }
        if (status === "PUBLISHED") throw new SocialError("SOCIAL_OUTCOME_UNKNOWN");
        if (status !== "IN_PROGRESS") throw new SocialError("SOCIAL_THREADS_CONTAINER_FAILED");
      }
      if (pending.size === 0) return;
      if (attempt === attempts || this.env.now() - start >= POLL_MAX_MS) break;
      if (this.waitUntil === undefined) throw new SocialError("SOCIAL_THREADS_SCHEDULER_MISSING");
      await this.waitUntil(Math.min(deadline, start + POLL_MAX_MS, this.env.now() + this.pollIntervalMs));
    }
    throw new SocialError("SOCIAL_THREADS_PROCESSING_TIMEOUT");
  }

  private async sendPublish(containerId: string, token: string): Promise<PublishOutcome> {
    let body: Record<string, unknown>;
    try { body = asRecord(await this.api.post(`/${this.userPath()}/threads_publish`, { creation_id: containerId }, token)); }
    catch (error) {
      // A definite refusal (the network answered 4xx) is a rejection; anything unanswered or a server error is unknown, never retried.
      if (error instanceof ThreadsApiError && !error.sent) return rejected(error.code);
      return { status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" };
    }
    const remoteId = asString(body["id"]);
    if (remoteId === undefined) return { status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" };
    let url: string | undefined;
    try { url = asString(asRecord(await this.api.get(`/${encodeURIComponent(remoteId)}`, { fields: "permalink" }, token))["permalink"]); } catch { url = undefined; }
    return { status: "published", remoteId, ...(url === undefined ? {} : { url }) };
  }

  // ---- history and statistics ----------------------------------------------------------------------

  private async listPosts(period: Period, token: string): Promise<{ id: string; at: number; text: string; url?: string; type: string; children: string[] }[]> {
    if (!Number.isFinite(period.from) || !Number.isFinite(period.to) || period.from > period.to) throw new SocialError("SOCIAL_PERIOD_INVALID");
    const since = Math.max(1688540400, Math.floor(period.from / 1000) - 1);
    const until = Math.min(Math.floor(this.env.now() / 1000), Math.floor(period.to / 1000) + 1);
    if (until <= since) return [];
    const found: { id: string; at: number; text: string; url?: string; type: string; children: string[] }[] = [];
    const cursors = new Set<string>();
    const seen = new Set<string>();
    let after: string | undefined;
    for (let page = 0; page < 200; page += 1) {
      const body = asRecord(await this.api.get(`/${this.userPath()}/threads`, {
        fields: "id,media_type,permalink,text,timestamp,children", limit: "50",
        since: String(since), until: String(until), after,
      }, token));
      if (!Array.isArray(body["data"])) throw new SocialError("SOCIAL_THREADS_HISTORY_INCOMPLETE");
      const data = body["data"];
      for (const raw of data) {
        const item = asRecord(raw);
        const id = asString(item["id"]);
        const stamp = asString(item["timestamp"]);
        const type = asString(item["media_type"]) ?? "TEXT_POST";
        if (type === "REPOST_FACADE") continue;
        if (id === undefined || stamp === undefined) throw new SocialError("SOCIAL_THREADS_HISTORY_INCOMPLETE");
        const at = Date.parse(stamp.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
        if (!Number.isFinite(at)) throw new SocialError("SOCIAL_THREADS_HISTORY_INCOMPLETE");
        if (at < period.from || at > period.to || seen.has(id)) continue;
        seen.add(id);
        const kids = Array.isArray(asRecord(item["children"])["data"]) ? asRecord(item["children"])["data"] as unknown[] : [];
        if (type === "CAROUSEL_ALBUM" && (kids.length < 2 || asRecord(asRecord(item["children"])["paging"])["next"] !== undefined)) {
          throw new SocialError("SOCIAL_THREADS_HISTORY_INCOMPLETE");
        }
        const children: string[] = [];
        for (const rawKid of kids) {
          const kid = asRecord(rawKid);
          let childType = asString(kid["media_type"]);
          if (childType === undefined) {
            const childId = asString(kid["id"]);
            if (childId === undefined) throw new SocialError("SOCIAL_THREADS_HISTORY_INCOMPLETE");
            childType = asString(asRecord(await this.api.get(`/${encodeURIComponent(childId)}`, { fields: "media_type" }, token))["media_type"]);
          }
          if (childType === undefined) throw new SocialError("SOCIAL_THREADS_HISTORY_INCOMPLETE");
          children.push(childType);
        }
        const url = asString(item["permalink"]);
        found.push({ id, at, text: asString(item["text"]) ?? "", ...(url === undefined ? {} : { url }), type,
          children });
      }
      after = asString(asRecord(asRecord(body["paging"])["cursors"])["after"]);
      if (data.length === 0) return found;
      if (after === undefined) {
        if (asRecord(body["paging"])["next"] !== undefined) throw new SocialError("SOCIAL_THREADS_HISTORY_INCOMPLETE");
        return found;
      }
      if (cursors.has(after)) throw new SocialError("SOCIAL_THREADS_HISTORY_INCOMPLETE");
      cursors.add(after);
    }
    throw new SocialError("SOCIAL_THREADS_HISTORY_INCOMPLETE");
  }

  async readHistory(period: Period): Promise<HistoryEntry[]> {
    const { token } = await this.authorized();
    const kind = (type: string): { kind: string }[] => type === "TEXT_POST" ? [] : [{ kind: type === "IMAGE" ? "photo" : type === "VIDEO" ? "video" : type === "AUDIO" ? "audio" : "unknown" }];
    const posts = await this.listPosts(period, token).catch((error: unknown) => { throw new SocialError(codeOf(error, "SOCIAL_NETWORK_UNREACHABLE")); });
    // The API gives the type only; duration and size are not provided for posts, so they are omitted (nothing is downloaded).
    return posts.map((post) => ({
      remoteId: post.id, publishedAt: post.at, text: post.text, ...(post.url === undefined ? {} : { url: post.url }),
      media: post.type === "CAROUSEL_ALBUM" ? post.children.flatMap((child) => child === "" ? [{ kind: "carousel_item" }] : kind(child)) : kind(post.type),
    }));
  }

  private async insightsFor(id: string, token: string): Promise<Record<string, number>> {
    const metrics = ["views", "likes", "replies", "reposts", "quotes", "shares"];
    const read = (body: unknown): Record<string, number> => {
      const out: Record<string, number> = {};
      const data = Array.isArray(asRecord(body)["data"]) ? asRecord(body)["data"] as unknown[] : [];
      for (const raw of data) {
        const entry = asRecord(raw);
        const name = asString(entry["name"]);
        const values = Array.isArray(entry["values"]) ? entry["values"] as unknown[] : [];
        const value = asNumber(asRecord(values[0])["value"]) ?? asNumber(asRecord(entry["total_value"])["value"]);
        if (name !== undefined && metrics.includes(name) && value !== undefined && value >= 0) out[name] = value;
      }
      return out;
    };
    try { return read(await this.api.get(`/${encodeURIComponent(id)}/insights`, { metric: metrics.join(",") }, token)); }
    catch (error) {
      if (!(error instanceof ThreadsApiError) || error.status !== 400 || error.code !== "SOCIAL_PUBLISH_REJECTED") throw error;
      // Some metrics are "in development": ask one by one and keep what works.
      const out: Record<string, number> = {};
      for (const metric of metrics) {
        try { Object.assign(out, read(await this.api.get(`/${encodeURIComponent(id)}/insights`, { metric }, token))); }
        catch (error) {
          if (!(error instanceof ThreadsApiError) || error.status !== 400 || error.code !== "SOCIAL_PUBLISH_REJECTED") throw error;
        }
      }
      return out;
    }
  }

  async readStats(period: Period): Promise<StatsEntry[]> {
    const { token } = await this.authorized();
    const takenAt = this.env.now();
    try {
      const posts = await this.listPosts(period, token);
      const entries: StatsEntry[] = [];
      for (const post of posts) {
        const metrics = await this.insightsFor(post.id, token);
        if (Object.keys(metrics).length === 0) throw new SocialError("SOCIAL_STATS_NO_DATA");
        entries.push({ remoteId: post.id, takenAt, metrics });
      }
      return entries;
    } catch (error) { throw new SocialError(codeOf(error, "SOCIAL_NETWORK_UNREACHABLE")); }
  }

  async readAccountStats(): Promise<AccountStats> {
    const { token } = await this.authorized();
    const takenAt = this.env.now();
    try {
      const followers = await this.followers(token);
      return { takenAt, ...(followers === undefined ? {} : { followers }) };
    } catch (error) { throw new SocialError(codeOf(error, "SOCIAL_NETWORK_UNREACHABLE")); }
  }

  private async followers(token: string): Promise<number | undefined> {
    try {
      const body = asRecord(await this.api.get(`/${this.userPath()}/threads_insights`, { metric: "followers_count" }, token));
      const data = Array.isArray(body["data"]) ? body["data"] : [];
      const first = asRecord(data.find((item) => asRecord(item)["name"] === "followers_count"));
      const count = asNumber(asRecord(first["total_value"])["value"]);
      return count !== undefined && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
    } catch (error) {
      if (error instanceof ThreadsApiError && error.status === 400 && error.code === "SOCIAL_PUBLISH_REJECTED") return undefined;
      throw error;
    }
  }

  // ---- health ---------------------------------------------------------------------------------------

  /** Non-mutating capability probes; `permissions` is inferred, not a debug-token scope dump. */
  async health(): Promise<HealthReport & { permissions: string[] }> {
    let state: TokenState;
    try { state = await this.authorized(); }
    catch (error) {
      const code = codeOf(error, "SOCIAL_NETWORK_UNREACHABLE");
      const failure: CapabilityHealth = { state: code === "SOCIAL_NETWORK_UNREACHABLE" || code === "SOCIAL_THREADS_RATE_LIMITED" ? "degraded" : "unavailable", code };
      return { capabilities: { publishing: failure, history: failure, statistics: failure }, permissions: [] };
    }
    const ok: CapabilityHealth = { state: "ready", code: "SOCIAL_READY" };
    const probe = async (path: string, params: Record<string, string>, quota = false): Promise<CapabilityHealth> => {
      try {
        const body = asRecord(await this.api.get(path, params, state.token));
        if (!Array.isArray(body["data"])) throw new SocialError("SOCIAL_NETWORK_UNREACHABLE");
        if (quota) {
          const item = asRecord(body["data"][0]);
          const used = asNumber(item["quota_usage"]);
          const limit = asNumber(asRecord(item["config"])["quota_total"]);
          if (used === undefined || limit === undefined) throw new SocialError("SOCIAL_NETWORK_UNREACHABLE");
          if (used >= limit) return { state: "unavailable", code: "SOCIAL_THREADS_RATE_LIMITED" };
        }
        return ok;
      }
      catch (error) {
        const code = codeOf(error, "SOCIAL_NETWORK_UNREACHABLE");
        return { state: code === "SOCIAL_NETWORK_UNREACHABLE" || code === "SOCIAL_THREADS_RATE_LIMITED" ? "degraded" : "unavailable", code };
      }
    };
    const user = this.userPath();
    const [history, publishing, statistics] = await Promise.all([
      probe(`/${user}/threads`, { fields: "id", limit: "1" }),
      probe(`/${user}/threads_publishing_limit`, { fields: "quota_usage,config" }, true),
      probe(`/${user}/threads_insights`, { metric: "followers_count" }),
    ]);
    const capabilities: Partial<Record<Capability, CapabilityHealth>> = { publishing, history, statistics };
    const permissions: string[] = [];
    if (history.state === "ready") permissions.push("threads_basic");
    if (publishing.state === "ready") permissions.push("threads_content_publish");
    if (statistics.state === "ready") permissions.push("threads_manage_insights");
    if (this.pendingPersistence || (this.vault === undefined && (state.expiresAt === undefined || state.expiresAt - this.env.now() <= this.renewBeforeMs))) {
      for (const capability of ["publishing", "history", "statistics"] as const) {
        if (capabilities[capability]?.state === "ready") capabilities[capability] = { state: "degraded", code: "SOCIAL_THREADS_TOKEN_STORE_FAILED" };
      }
    }
    if (state.expiresAt === undefined || state.issuedAt === undefined) {
      for (const capability of ["publishing", "history", "statistics"] as const) {
        if (capabilities[capability]?.state === "ready") capabilities[capability] = { state: "degraded", code: "SOCIAL_THREADS_TOKEN_METADATA_MISSING" };
      }
    }
    return { capabilities, permissions, ...(state.expiresAt === undefined ? {} : { expiresAt: state.expiresAt }) };
  }
}

/** Factory for the registry. Throws SOCIAL_CREDENTIALS_MISSING when the access token secret is absent. */
export function createThreadsFactory(options: ThreadsOptions = {}): ConnectorFactory {
  return (env) => {
    const token = env.secrets.get(SECRET_NAMES.token);
    if (token === undefined || token === "") throw new SocialError("SOCIAL_CREDENTIALS_MISSING");
    const vault = options.vault ?? (options.dataDir === undefined ? undefined : new FileTokenVault(options.dataDir, options.workspaceRoot));
    return new ThreadsConnector(env, options, vault);
  };
}

export function register(registry: NetworkRegistry, options: ThreadsOptions = {}): void {
  registry.register(NETWORK, createThreadsFactory(options));
}
