/**
 * Temporary media storage (D10, FR-017): for networks that fetch media by link. Kind-based registry:
 * a new implementation registers a factory under its `kind` and is chosen by `settings.mediaStore.kind`;
 * connectors only see this interface.
 */
export interface MediaFile { path: string; mimeType: string }
export interface StoredMedia {
  /** One-time, expiring, not guessable URL the network can fetch. */
  url: string;
  /** Opaque handle for `remove`. */
  handle: string;
}
export interface MediaStoreCheck { ok: boolean; code?: string }

export interface MediaStore {
  readonly kind: string;
  /** Uploads a copy that expires after `ttlSeconds` (> 0). */
  put(file: MediaFile, ttlSeconds: number): Promise<StoredMedia>;
  /** Idempotent: removing an unknown or already removed handle is not an error. */
  remove(handle: string): Promise<void>;
  /** Live check of credentials and access; never throws, never exposes secrets. */
  check(): Promise<MediaStoreCheck>;
}

export interface MediaStoreEnv {
  options: Record<string, unknown>;
  secrets: { get(name: string): string | undefined };
  now(): number;
}
export type MediaStoreFactory = (env: MediaStoreEnv) => MediaStore;

export class MediaStoreRegistry {
  private readonly factories = new Map<string, MediaStoreFactory>();
  register(kind: string, factory: MediaStoreFactory): this {
    if (this.factories.has(kind)) throw new Error("MEDIA_STORE_ALREADY_REGISTERED");
    this.factories.set(kind, factory);
    return this;
  }
  get(kind: string): MediaStoreFactory | undefined { return this.factories.get(kind); }
  kinds(): string[] { return [...this.factories.keys()].sort(); }
}

/** Registry the built-in implementations register into (Cloudflare R2 comes later). */
export const mediaStores = new MediaStoreRegistry();
