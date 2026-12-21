import type {
  AccountStats, Connector, ConnectorEnv, HealthReport, HistoryEntry, NetworkRegistry, Period, PublishOutcome, RenderedPost, StatsEntry,
} from "../contract.js";
import { SocialError } from "../../model/reasons.js";
import type { CapabilityHealth, NetworkCapabilities, Post, PublishablePost, Violation } from "../../model/types.js";
import { BotClient, type BotResult, type FetchLike, type RequestDeadline } from "./bot.js";
import { CAPABILITIES, PUBLISH_TIMEOUT_MS, mapApiError, postUrl as postUrlFor, publishPost, renderPost, validatePost } from "./publisher.js";
import {
  TelegramReaderError, createGramJsReader, memoryExportStore, normalizeChannelId, parseExport,
  type ExportStore, type ReaderFactory, type ReaderPost, type TelegramReader,
} from "./reader.js";

export { telegramReasons } from "./reasons.js";
export { resetMemoryExports, TelegramReaderError, type TelegramReader, type ReaderPost, type ReaderFactory, type ExportStore } from "./reader.js";

/** Test and wiring overrides; defaults are the real network and the real clock. */
export interface TelegramOptions {
  fetch?: FetchLike;
  /** Host scheduler only; no connector-local timers. */
  waitUntil?: (epochMs: number) => Promise<void>;
  deadline?: RequestDeadline;
  /** Module diagnostics: fixed codes and token-free metadata only. */
  report?: (code: string, metadata: Record<string, string | number | boolean>) => void;
  /** Legacy injection for offline tests; production must use core scheduling. */
  sleep?: (ms: number) => Promise<void>;
  readerFactory?: ReaderFactory;
  exportStore?: (accountId: string) => ExportStore;
  /** Where the "no reads until" flood-wait times live (default: in memory, lost on restart). */
  floodStore?: FloodStore;
  /** Pause between history pages (default 2 000 ms): reads are kept gentle. */
  pageDelayMs?: number;
}

/** Flood-wait memory: account id -> epoch ms until which no reads are made. The module plugs a persistent one. */
export interface FloodStore { get(accountId: string): number | undefined; set(accountId: string, until: number): void }

const READY: CapabilityHealth = { state: "ready", code: "SOCIAL_READY" };
const PAGE_SIZE = 50;
const MAX_PAGES = 6;
const READER_HEALTH_TIMEOUT_MS = 10_000;
/** Pause before resending a request that never reached Telegram, times the attempt number. */
const UNSENT_PAUSE_MS = 5_000;
const CHANNEL_PATTERN = /^(@[A-Za-z][A-Za-z0-9_]{4,31}|-100\d{5,})$/;

/** Shared across connector instances (they are rebuilt per use): account id -> epoch ms until which no reads are made. */
const floodUntil = new Map<string, number>();
const memoryFlood: FloodStore = { get: (id) => floodUntil.get(id), set: (id, until) => { floodUntil.set(id, until); } };
export function resetTelegramState(): void { floodUntil.clear(); }

const READER_FAILURE: Record<string, { state: CapabilityHealth["state"]; code: string }> = {
  flood_wait: { state: "degraded", code: "SOCIAL_TELEGRAM_READER_FLOOD_WAIT" },
  session_lost: { state: "unavailable", code: "SOCIAL_TELEGRAM_READER_SESSION_LOST" },
  banned: { state: "unavailable", code: "SOCIAL_TELEGRAM_READER_BANNED" },
  not_member: { state: "unavailable", code: "SOCIAL_TELEGRAM_READER_NOT_MEMBER" },
  followers_unavailable: { state: "unavailable", code: "SOCIAL_TELEGRAM_FOLLOWERS_UNAVAILABLE" },
  network: { state: "unavailable", code: "SOCIAL_NETWORK_UNREACHABLE" },
  other: { state: "unavailable", code: "SOCIAL_CONNECTOR_ERROR" },
};

function channelOf(env: ConnectorEnv): string {
  const fromOptions = env.account.options?.["channel"];
  // Retain compatibility with the setup CLI's account-scoped channel secret.
  const value = typeof fromOptions === "string" ? fromOptions : env.secrets.get("channel");
  if (value === undefined || value.trim() === "") throw new SocialError("SOCIAL_NOT_CONFIGURED");
  const channel = value.trim();
  if (!CHANNEL_PATTERN.test(channel)) throw new SocialError("SOCIAL_TELEGRAM_CHANNEL_INVALID");
  return channel;
}

/** GramJS operations do not accept AbortSignal; stop awaiting them when the host deadline fires. */
function untilReaderDeadline<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => {
      signal.removeEventListener("abort", abort);
      reject(new TelegramReaderError("network"));
    };
    signal.addEventListener("abort", abort, { once: true });
    work.then(
      (value) => { signal.removeEventListener("abort", abort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", abort); reject(error); },
    );
    if (signal.aborted) abort();
  });
}

class TelegramConnector implements Connector {
  readonly network = "telegram";

  private readonly bot: BotClient | undefined;
  private readonly channel: string;
  private readonly accountId: string;
  private readonly env: ConnectorEnv;
  private readonly options: TelegramOptions;
  private readonly exports: ExportStore;
  private historyComplete = false;

  constructor(env: ConnectorEnv, options: TelegramOptions) {
    const token = env.secrets.get("bot_token");
    this.channel = channelOf(env);
    this.env = env;
    this.options = options;
    this.accountId = env.account.id;
    this.bot = token === undefined || token.trim() === "" ? undefined
      : new BotClient(token.trim(), options.fetch ?? ((url, init) => fetch(url, init)), PUBLISH_TIMEOUT_MS, options.deadline);
    try { this.exports = (options.exportStore ?? memoryExportStore)(this.accountId); }
    catch { throw new SocialError("SOCIAL_STORAGE_FAILED"); }
  }

  private loadExports(): HistoryEntry[] {
    try { return this.exports.load(); } catch { throw new SocialError("SOCIAL_STORAGE_FAILED"); }
  }

  capabilities(): NetworkCapabilities { return CAPABILITIES; }
  validate(post: Post): Violation[] { return validatePost(post); }
  render(post: Post): RenderedPost { return renderPost(post); }

  /** The Bot API has no idempotency key, so the key is unused: ambiguity ends as `unknown`, never a resend. */
  async publish(post: PublishablePost, _idempotencyKey: string): Promise<PublishOutcome> {
    if (this.bot === undefined) return { status: "rejected", code: "SOCIAL_CREDENTIALS_MISSING" };
    const waitUntil = this.options.waitUntil;
    return publishPost(this.bot, this.channel, post, {
      ...(waitUntil === undefined ? {} : { pause: (attempt: number) => waitUntil(this.env.now() + UNSENT_PAUSE_MS * attempt) }),
      ...(this.options.report === undefined ? {} : { report: this.options.report }),
    });
  }

  readHistory(period: Period): Promise<HistoryEntry[]> { return this.history(period); }
  historyIsComplete(): boolean { return this.historyComplete; }
  readStats(period: Period): Promise<StatsEntry[]> { return this.stats(period); }
  async readAccountStats(): Promise<AccountStats> {
    return this.withReader(async (reader) => {
      const followers = await reader.readFollowers?.();
      if (followers === undefined || !Number.isSafeInteger(followers) || followers < 0) {
        throw new TelegramReaderError("followers_unavailable");
      }
      return { takenAt: this.env.now(), followers };
    });
  }
  importExport(file: string): Promise<{ imported: number }> { return this.importFile(file); }

  // ---- health ------------------------------------------------------------------------------------------

  async health(): Promise<HealthReport> {
    const publishing = await this.botHealth();
    const reader = await this.readerHealth();
    let history = reader;
    if (reader.state !== "ready") {
      try {
        if (this.loadExports().length > 0) history = { state: "degraded", code: reader.code };
      } catch {
        history = { state: "unavailable", code: "SOCIAL_STORAGE_FAILED" };
      }
    }
    return { capabilities: { publishing, history, statistics: reader } };
  }

  private async botHealth(): Promise<CapabilityHealth> {
    if (this.bot === undefined) return { state: "not_configured", code: "SOCIAL_CREDENTIALS_MISSING" };
    const me = await this.bot.call("getMe", {});
    const failure = this.botFailure(me);
    if (failure !== undefined) return failure;
    const botId = (me as Extract<BotResult, { kind: "ok" }>).result as { id?: unknown; is_bot?: unknown };
    if (typeof botId?.id !== "number" || !Number.isSafeInteger(botId.id) || botId.id <= 0 || botId.is_bot !== true) {
      return { state: "unavailable", code: "SOCIAL_TELEGRAM_BOT_TOKEN_INVALID" };
    }

    const chat = await this.bot.call("getChat", { chat_id: this.channel });
    const chatFailure = this.botFailure(chat, "SOCIAL_TELEGRAM_BOT_NOT_ADMIN");
    if (chatFailure !== undefined) return chatFailure;
    const infoChat = (chat as Extract<BotResult, { kind: "ok" }>).result as { id?: unknown; type?: unknown } | null;
    if (infoChat?.type !== "channel" || typeof infoChat.id !== "number" || !Number.isSafeInteger(infoChat.id) ||
      !String(infoChat.id).startsWith("-100") || (this.channel.startsWith("-100") && String(infoChat.id) !== this.channel)) {
      return { state: "unavailable", code: "SOCIAL_TELEGRAM_CHANNEL_INVALID" };
    }

    const member = await this.bot.call("getChatMember", { chat_id: this.channel, user_id: botId.id });
    const memberFailure = this.botFailure(member, "SOCIAL_TELEGRAM_BOT_NOT_ADMIN");
    if (memberFailure !== undefined) return memberFailure;
    const info = (member as Extract<BotResult, { kind: "ok" }>).result as { status?: unknown; can_post_messages?: unknown };
    if (info?.status === "creator") return READY;
    if (info?.status !== "administrator") return { state: "unavailable", code: "SOCIAL_TELEGRAM_BOT_NOT_ADMIN" };
    if (info.can_post_messages !== true) return { state: "unavailable", code: "SOCIAL_TELEGRAM_BOT_NO_POST_RIGHT" };
    return READY;
  }

  /** `undefined` when the call succeeded. */
  private botFailure(result: BotResult, onRefusal?: string): CapabilityHealth | undefined {
    if (result.kind === "ok") return undefined;
    if (result.kind === "ambiguous") return { state: "unavailable", code: "SOCIAL_NETWORK_UNREACHABLE" };
    const code = mapApiError(result);
    return { state: "unavailable", code: code === "SOCIAL_PUBLISH_REJECTED" && onRefusal !== undefined ? onRefusal : code };
  }

  private async readerHealth(): Promise<CapabilityHealth> {
    let deadline: ReturnType<RequestDeadline> | undefined;
    try {
      deadline = this.options.deadline?.(READER_HEALTH_TIMEOUT_MS);
      await this.withReader(async (reader) => { await reader.check(); }, deadline?.signal);
      if (deadline?.signal.aborted) throw new SocialError("SOCIAL_NETWORK_UNREACHABLE");
      return READY;
    } catch (error) {
      if (error instanceof SocialError) {
        if (error.code === "SOCIAL_TELEGRAM_READER_NOT_CONFIGURED") return { state: "not_configured", code: error.code };
        const known = Object.values(READER_FAILURE).find((f) => f.code === error.code);
        return { state: known?.state ?? "unavailable", code: error.code };
      }
      return { state: "unavailable", code: "SOCIAL_CONNECTOR_ERROR" };
    } finally {
      try { deadline?.cancel(); } catch { /* Do not replace the per-capability result on cleanup failure. */ }
    }
  }

  // ---- reader ------------------------------------------------------------------------------------------

  private readerCredentials(): { apiId: number; apiHash: string; session: string } {
    const id = this.env.secrets.get("reader_api_id")?.trim();
    const hash = this.env.secrets.get("reader_api_hash")?.trim();
    const session = this.env.secrets.get("reader_session")?.trim();
    const apiId = id !== undefined && /^\d{1,12}$/.test(id) ? Number(id) : undefined;
    if (apiId === undefined || apiId <= 0 || apiId > 2147483647 || hash === undefined || hash === "" || session === undefined || session === "") {
      throw new SocialError("SOCIAL_TELEGRAM_READER_NOT_CONFIGURED");
    }
    return { apiId, apiHash: hash, session };
  }

  /** Runs one reader task: respects a flood wait, always closes the reader, throws only `SocialError`. */
  private async withReader<T>(task: (reader: TelegramReader) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const credentials = this.readerCredentials();
    const flood = this.options.floodStore ?? memoryFlood;
    let blockedUntil: number;
    try { blockedUntil = Math.max(flood.get(this.accountId) ?? 0, memoryFlood.get(this.accountId) ?? 0); }
    catch { throw new SocialError("SOCIAL_STORAGE_FAILED"); }
    if (blockedUntil > this.env.now()) throw new SocialError("SOCIAL_TELEGRAM_READER_FLOOD_WAIT");
    let reader: TelegramReader | undefined;
    try {
      if (signal?.aborted) throw new TelegramReaderError("network");
      reader = (this.options.readerFactory ?? createGramJsReader)(credentials, this.channel);
      return await untilReaderDeadline(task(reader), signal);
    } catch (error) {
      if (error instanceof SocialError && [
        "SOCIAL_TELEGRAM_READER_SCHEDULER_REQUIRED", "SOCIAL_TELEGRAM_HISTORY_INCOMPLETE",
      ].includes(error.code)) throw error;
      const failure = error instanceof TelegramReaderError ? error : new TelegramReaderError("other");
      if (failure.kind === "flood_wait") {
        const seconds = failure.retryAfterSeconds;
        const until = this.env.now() + (seconds !== undefined && Number.isFinite(seconds) && seconds > 0 ? seconds : 60) * 1000;
        memoryFlood.set(this.accountId, until);
        try { flood.set(this.accountId, until); } catch { /* Keep the in-process block even when persistence fails. */ }
      }
      throw new SocialError(READER_FAILURE[failure.kind]?.code ?? "SOCIAL_CONNECTOR_ERROR");
    } finally {
      try {
        await untilReaderDeadline(Promise.resolve().then(() => reader?.close()), signal);
      } catch { /* Cleanup cannot outlive the reader-health budget or expose library errors. */ }
    }
  }

  private async readPosts(period: Period): Promise<ReaderPost[]> {
    return this.withReader(async (reader) => {
      const found: ReaderPost[] = [];
      let beforeId: number | undefined;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        if (page > 0) {
          const delay = this.options.pageDelayMs ?? 2000;
          if (this.options.waitUntil !== undefined) await this.options.waitUntil(this.env.now() + delay);
          else if (this.options.sleep !== undefined) await this.options.sleep(delay);
          else throw new SocialError("SOCIAL_TELEGRAM_READER_SCHEDULER_REQUIRED");
        }
        const posts = await reader.fetchPage({ limit: PAGE_SIZE,
          ...(beforeId === undefined ? { beforeDate: period.to } : { beforeId }) });
        if (posts.length === 0) break;
        for (const post of posts) if (post.service !== true && post.date >= period.from && post.date <= period.to) found.push(post);
        const oldest = posts.reduce((a, b) => (b.messageId < a.messageId ? b : a));
        if (oldest.date < period.from || posts.length < PAGE_SIZE) break;
        if (page === MAX_PAGES - 1) throw new SocialError("SOCIAL_TELEGRAM_HISTORY_INCOMPLETE");
        beforeId = oldest.messageId;
      }
      return found;
    });
  }

  /** One logical post per album: the album's lowest message id carries the data. */
  private groups(posts: ReaderPost[]): ReaderPost[][] {
    const byKey = new Map<string, ReaderPost[]>();
    for (const post of posts) {
      const key = post.groupId === undefined ? `m${post.messageId}` : `g${post.groupId}`;
      byKey.set(key, [...(byKey.get(key) ?? []), post]);
    }
    return [...byKey.values()].map((list) => list.sort((a, b) => a.messageId - b.messageId)).sort((a, b) => a[0]!.messageId - b[0]!.messageId);
  }

  private async history(period: Period): Promise<HistoryEntry[]> {
    this.historyComplete = false;
    let imported: HistoryEntry[];
    let storageError: unknown;
    try { imported = this.loadExports().filter((e) => e.publishedAt >= period.from && e.publishedAt <= period.to); }
    catch (error) { imported = []; storageError = error; }
    let live: HistoryEntry[] = [];
    let complete = false;
    const liveMessageIds = new Set<string>();
    try {
      live = this.groups(await this.readPosts(period)).map((list) => {
        const head = list[0]!;
        for (const post of list) liveMessageIds.add(String(post.messageId));
        return {
          remoteId: String(head.messageId), publishedAt: head.date,
          text: list.find((p) => p.text !== "")?.text ?? "",
          url: postUrlFor(this.channel, head.messageId),
          media: list.flatMap((p) => p.media),
        };
      });
      complete = true;
    } catch (error) {
      if (imported.length === 0) throw storageError ?? error; // no fallback data: say why
    }
    const merged = new Map<string, HistoryEntry>(imported.filter((e) => !liveMessageIds.has(e.remoteId)).map((e) => [e.remoteId, e]));
    for (const entry of live) merged.set(entry.remoteId, entry);
    const result = [...merged.values()].sort((a, b) => a.publishedAt - b.publishedAt);
    this.historyComplete = complete;
    return result;
  }

  private async stats(period: Period): Promise<StatsEntry[]> {
    const takenAt = this.env.now();
    return this.groups(await this.readPosts(period)).map((list) => {
      const head = list[0]!;
      const metrics: Record<string, number> = {};
      // Counters the network did not send are omitted, never reported as zero (FR-023).
      if (head.views !== undefined) metrics["views"] = head.views;
      if (head.forwards !== undefined) metrics["forwards"] = head.forwards;
      if (head.reactions !== undefined) metrics["reactions"] = head.reactions;
      if (head.comments !== undefined) metrics["comments"] = head.comments;
      return { remoteId: String(head.messageId), takenAt, metrics };
    });
  }

  // ---- export import -----------------------------------------------------------------------------------

  private async importFile(file: string): Promise<{ imported: number }> {
    let numericId: string;
    if (this.channel.startsWith("-100")) numericId = normalizeChannelId(this.channel);
    else {
      if (this.bot === undefined) throw new SocialError("SOCIAL_CREDENTIALS_MISSING");
      const chat = await this.bot.call("getChat", { chat_id: this.channel });
      if (chat.kind !== "ok") throw new SocialError(chat.kind === "api_error" ? mapApiError(chat) : "SOCIAL_NETWORK_UNREACHABLE");
      const info = chat.result as { id?: unknown; type?: unknown } | null;
      const id = info?.id;
      if (typeof id !== "number" || !Number.isSafeInteger(id) || !String(id).startsWith("-100") || info?.type !== "channel") {
        throw new SocialError("SOCIAL_TELEGRAM_CHANNEL_INVALID");
      }
      numericId = normalizeChannelId(id);
    }
    const entries = await parseExport(file, numericId, this.channel);
    const merged = new Map(this.loadExports().map((e) => [e.remoteId, e]));
    for (const entry of entries) merged.set(entry.remoteId, entry);
    try { this.exports.save([...merged.values()]); } catch { throw new SocialError("SOCIAL_STORAGE_FAILED"); }
    return { imported: entries.length };
  }
}

/** Builds the connector; throws `SocialError` with a fixed code when the account is not configured. */
export function createTelegramConnector(env: ConnectorEnv, options: TelegramOptions = {}): Connector & { historyIsComplete(): boolean } {
  return new TelegramConnector(env, options);
}

/** The lead wires this into the module's registry. */
export function register(registry: NetworkRegistry, options: TelegramOptions = {}): void {
  registry.register("telegram", (env) => createTelegramConnector(env, options));
}
