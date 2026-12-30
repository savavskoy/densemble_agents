import type { MediaStore } from "../media/store.js";
import type {
  Account, Capability, CapabilityHealth, FormatSpan, LinkSpan, MediaItem, NetworkCapabilities, Post,
  PublishablePost, Violation,
} from "../model/types.js";

/** The network's view of a post, shown by the preview (FR-007). Connectors only restructure; HTML is built by the core. */
export interface RenderedPost {
  title?: string;
  text: string;
  formats: FormatSpan[];
  links: LinkSpan[];
  media: MediaItem[];
  /** Plain-text notes, e.g. "formatting X is dropped on this network" (Ukrainian). */
  notes: string[];
}

/**
 * Result of a publish attempt. `rejected`: the network definitely did not publish (post becomes `failed`).
 * `unknown`: sent but no certain answer (post becomes `outcome_unknown`, never resent).
 * `handed_over`: the network took the content, but only the owner can finish publishing in its app; `code` says how.
 * A thrown error counts as `unknown`.
 */
export type PublishOutcome =
  | { status: "published"; remoteId: string; url?: string }
  | { status: "handed_over"; remoteId: string; code: string }
  | { status: "rejected"; code: string }
  | { status: "unknown"; code: string };

export interface HealthReport {
  /** States of the capabilities the connector declares; missing ones default to ready. */
  capabilities: Partial<Record<Capability, CapabilityHealth>>;
  /** Epoch ms when the account's access expires, when known. */
  expiresAt?: number;
}

export interface Period { from: number; to: number }
export interface HistoryEntry { remoteId: string; publishedAt: number; text: string; url?: string; media: { kind: string; durationSeconds?: number; bytes?: number }[] }
export interface StatsEntry { remoteId: string; takenAt: number; metrics: Record<string, number> }
export interface AccountStats { takenAt: number; followers?: number }

/**
 * One network for one account (D1). A missing optional method means that capability is not declared,
 * not an error. A connector never logs or returns credentials.
 */
export interface Connector {
  readonly network: string;
  capabilities(): NetworkCapabilities;
  /** Network-specific checks beyond the generic limits check. */
  validate(post: Post): Violation[];
  render(post: Post): RenderedPost;
  /**
   * Publishes once. `idempotencyKey` is stable for the post; a connector that can pass it to the network
   * should. The core never calls publish twice for one post.
   */
  publish(post: PublishablePost, idempotencyKey: string): Promise<PublishOutcome>;
  /**
   * Adds the post's first comment under the published post `remoteId`; required when the capabilities declare
   * `firstComment`. `published.remoteId` is the comment's id. The core calls it at most once per post.
   */
  comment?(remoteId: string, text: string, idempotencyKey: string): Promise<PublishOutcome>;
  readHistory?(period: Period): Promise<HistoryEntry[]>;
  /** False when the last history read used an incomplete fallback or truncated page. */
  historyIsComplete?(): boolean;
  readStats?(period: Period): Promise<StatsEntry[]>;
  readAccountStats?(): Promise<AccountStats>;
  importExport?(file: string): Promise<{ imported: number }>;
  health?(): Promise<HealthReport>;
  /** Renews access where the network allows it automatically. */
  renew?(): Promise<{ expiresAt?: number }>;
}

/** What a connector factory receives. `secrets.get("token")` reads the account's own key (`<accountId>_token`). */
export interface ConnectorEnv {
  account: Account;
  secrets: { get(name: string): string | undefined };
  mediaStore?: MediaStore | undefined;
  now(): number;
}

/** Throw `SocialError("SOCIAL_CREDENTIALS_MISSING")` (or another fixed code) when the account cannot be built. */
export type ConnectorFactory = (env: ConnectorEnv) => Connector;

/** Network registry: new networks plug in here without touching abilities or other connectors (SC-006). */
export class NetworkRegistry {
  private readonly factories = new Map<string, ConnectorFactory>();
  register(network: string, factory: ConnectorFactory): this {
    if (this.factories.has(network)) throw new Error("NETWORK_ALREADY_REGISTERED");
    this.factories.set(network, factory);
    return this;
  }
  get(network: string): ConnectorFactory | undefined { return this.factories.get(network); }
  networks(): string[] { return [...this.factories.keys()].sort(); }
}

/** Registry the built-in connectors register into (none yet). */
export const networks = new NetworkRegistry();
