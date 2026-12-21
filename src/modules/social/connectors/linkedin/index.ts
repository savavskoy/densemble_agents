import type { ConnectorEnv, ConnectorFactory, NetworkRegistry } from "../contract.js";
import { SocialError } from "../../model/reasons.js";
import type { FetchLike, HttpFailure } from "./api.js";
import { DEFAULT_API_VERSION, LinkedInConnector, NETWORK } from "./connector.js";
import { memoryExportStore, type ExportStore } from "./store.js";
import { linkedinAccountOptionsSchema } from "./options.js";

export { LINKEDIN_CAPABILITIES, LinkedInConnector, NETWORK, STAT_METRICS } from "./connector.js";
export { linkedinReasons } from "./reasons.js";
export { fileExportStore, memoryExportStore, type ExportData, type ExportStore } from "./store.js";
export { escapeCommentary } from "./text.js";
export { redact, type HttpFailure } from "./api.js";
export { linkedinAccountOptionsSchema } from "./options.js";

/** Test and wiring overrides; everything has a production default. */
export interface LinkedInOptions {
  fetch?: FetchLike;
  /** Imported history and statistics. Default: in memory (lost on restart); the lead wires `fileExportStore(<module data>/linkedin-<accountId>.json)`. */
  exportStore?: (env: ConnectorEnv) => ExportStore;
  /** `Linkedin-Version` header, YYYYMM. */
  apiVersion?: string;
  sleep?: (ms: number) => Promise<void>;
  /** Host scheduler wait; no connector-owned timers. */
  waitUntil?: (epochMs: number) => Promise<void>;
  /** Host-owned HTTP timeout; otherwise the host must bound the entire operation. */
  deadline?: (timeoutMs: number) => { signal: AbortSignal; cancel(): void };
  pollEveryMs?: number;
  pollMaxMs?: number;
  /** Failed LinkedIn answers (status >= 400, redacted) per account; the lead appends them to a local log. */
  httpFailure?: (accountId: string, failure: HttpFailure) => void;
}

/**
 * Secrets read (per account, stored as `<accountId>_<name>`): `access_token`, `person_id` (OpenID `sub`), `expires_at`
 * (epoch ms; optional but needed for the 7-day warning). No refresh: LinkedIn gives programmatic refresh tokens only to
 * selected partners, so `renew` is not implemented.
 */
export function createLinkedInFactory(options: LinkedInOptions = {}): ConnectorFactory {
  const stores = new Map<string, ExportStore>();
  return (env) => {
    const accountOptions = linkedinAccountOptionsSchema.safeParse(env.account.options ?? {});
    if (!accountOptions.success) throw new SocialError("LINKEDIN_OPTIONS_INVALID");
    const token = env.secrets.get("access_token") ?? "";
    const personId = env.secrets.get("person_id") ?? "";
    const rawExpiry = Number(env.secrets.get("expires_at"));
    let store = stores.get(env.account.id);
    if (store === undefined) { store = options.exportStore?.(env) ?? memoryExportStore(); stores.set(env.account.id, store); }
    return new LinkedInConnector({
      account: env.account, accessToken: token, personId,
      trustedExportSha256: accountOptions.data.trustedExportSha256,
      expiresAt: Number.isFinite(rawExpiry) && rawExpiry > 0 ? rawExpiry : undefined,
      now: env.now, fetch: options.fetch ?? ((url, init) => fetch(url, init)), store,
      apiVersion: options.apiVersion ?? DEFAULT_API_VERSION,
      sleep: options.sleep ?? (options.waitUntil === undefined
        ? async () => { throw new SocialError("LINKEDIN_POLLING_UNAVAILABLE"); }
        : (ms) => options.waitUntil!(env.now() + ms)),
      ...(options.deadline === undefined ? {} : { deadline: options.deadline }),
      ...(options.httpFailure === undefined ? {} : { report: (failure: HttpFailure) => options.httpFailure!(env.account.id, failure) }),
      pollEveryMs: options.pollEveryMs ?? 5_000, pollMaxMs: options.pollMaxMs ?? 300_000,
    });
  };
}

export function register(registry: NetworkRegistry, options: LinkedInOptions = {}): void {
  registry.register(NETWORK, createLinkedInFactory(options));
}
