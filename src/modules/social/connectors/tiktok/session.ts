import type { ConnectorEnv } from "../contract.js";
import { SocialError } from "../../model/reasons.js";
import { FileTokenVault, hashToken, type TokenRecord, type TokenVault } from "../threads/vault.js";
import type { TikTokApi } from "./api.js";

/** Secret names read (stored by the setup command as `<accountId>_<name>`). */
export const SECRET_NAMES = { refreshToken: "tiktok_refresh_token", clientKey: "client_key",
  clientSecret: "client_secret", openId: "open_id", scope: "scope" } as const;

/** `expiresAt` is the access token's; the vault keeps the extra fields as they are. */
export interface TikTokRecord extends TokenRecord { refreshToken: string; refreshExpiresAt: number }

export class TikTokFileTokenVault extends FileTokenVault {
  constructor(dataDir: string) { super(dataDir, undefined, { prefix: "tiktok", code: "SOCIAL_TIKTOK_TOKEN_STORE_FAILED" }); }
}

const MARGIN_MS = 5 * 60_000;

/**
 * Access of the accounts of one registry. TikTok replaces the refresh token on every refresh and refuses the old one, so
 * refreshes of an account never overlap and the new token is saved before it is used. Shared because the core builds a
 * connector per use.
 */
export class TikTokSessions {
  private readonly vault: TokenVault | undefined;
  private readonly memory = new Map<string, TikTokRecord>();
  private readonly unsaved = new Set<string>();
  private readonly refreshing = new Map<string, Promise<TikTokRecord>>();
  constructor(vault: TokenVault | undefined) { this.vault = vault; }

  /** The latest record, if it comes from the token now in the secrets file (connecting again wins). */
  private async current(env: ConnectorEnv, base: string): Promise<TikTokRecord | undefined> {
    const known = this.memory.get(env.account.id);
    if (known?.baseHash === base) return known;
    const stored = await this.vault?.read(env.account.id) as TikTokRecord | undefined;
    if (stored?.baseHash !== base) return undefined;
    if (typeof stored.refreshToken !== "string" || typeof stored.refreshExpiresAt !== "number") throw new SocialError("SOCIAL_TIKTOK_TOKEN_STORE_FAILED");
    this.memory.set(env.account.id, stored);
    return stored;
  }

  private async save(id: string, record: TikTokRecord): Promise<void> {
    this.unsaved.add(id);
    if (this.vault === undefined) throw new SocialError("SOCIAL_TIKTOK_TOKEN_STORE_FAILED");
    await this.vault.write(id, record);
    this.unsaved.delete(id);
  }

  /** A record whose access token still works; `olderThanMs` also refreshes one that old. */
  async record(env: ConnectorEnv, api: TikTokApi, olderThanMs = Infinity): Promise<TikTokRecord> {
    const id = env.account.id;
    const running = this.refreshing.get(id);
    if (running !== undefined) return running;
    const work = this.load(env, api, olderThanMs).finally(() => { this.refreshing.delete(id); });
    this.refreshing.set(id, work);
    return work;
  }

  private async load(env: ConnectorEnv, api: TikTokApi, olderThanMs: number): Promise<TikTokRecord> {
    const id = env.account.id;
    const secret = env.secrets.get(SECRET_NAMES.refreshToken);
    const key = env.secrets.get(SECRET_NAMES.clientKey);
    const clientSecret = env.secrets.get(SECRET_NAMES.clientSecret);
    if (!secret || !key || !clientSecret) throw new SocialError("SOCIAL_CREDENTIALS_MISSING");
    const base = hashToken(secret);
    const known = await this.current(env, base);
    // A token TikTok already replaced lives only in memory until it is saved: try again before anything else.
    if (known !== undefined && this.unsaved.has(id)) await this.save(id, known);
    const now = env.now();
    if (known !== undefined && known.expiresAt - MARGIN_MS > now && now - known.refreshedAt < olderThanMs) return known;
    // Without a place to keep the new refresh token, refreshing would lose the access for good.
    if (this.vault === undefined) throw new SocialError("SOCIAL_TIKTOK_TOKEN_STORE_FAILED");
    const answer = await api.refresh({ key, secret: clientSecret }, known?.refreshToken ?? secret);
    const record: TikTokRecord = { accessToken: answer.accessToken, expiresAt: now + answer.expiresIn * 1000, refreshedAt: now, baseHash: base,
      refreshToken: answer.refreshToken, refreshExpiresAt: now + answer.refreshExpiresIn * 1000 };
    this.memory.set(id, record);
    await this.save(id, record);
    return record;
  }
}
