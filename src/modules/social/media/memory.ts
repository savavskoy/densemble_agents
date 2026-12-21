import { randomBytes } from "node:crypto";
import type { MediaFile, MediaStore, MediaStoreCheck, MediaStoreFactory, StoredMedia } from "./store.js";

/** In-memory `MediaStore` for tests and local runs; nothing leaves the process. Kind `memory`. */
export class MemoryMediaStore implements MediaStore {
  readonly kind = "memory";
  private readonly items = new Map<string, { url: string; expiresAt: number; file: MediaFile }>();
  healthy = true;
  private readonly now: () => number;
  constructor(now: () => number = Date.now) { this.now = now; }

  async put(file: MediaFile, ttlSeconds: number): Promise<StoredMedia> {
    if (!(ttlSeconds > 0)) throw new Error("MEDIA_STORE_TTL_INVALID");
    const handle = randomBytes(16).toString("hex");
    const url = `memory://store/${randomBytes(24).toString("hex")}`;
    this.items.set(handle, { url, expiresAt: this.now() + ttlSeconds * 1000, file: { ...file } });
    return { url, handle };
  }

  async remove(handle: string): Promise<void> { this.items.delete(handle); }

  async check(): Promise<MediaStoreCheck> { return this.healthy ? { ok: true } : { ok: false, code: "SOCIAL_MEDIA_STORE_UNAVAILABLE" }; }

  /** Test helper: is the URL still fetchable (stored and not expired)? */
  isLive(url: string): boolean {
    for (const item of this.items.values()) if (item.url === url) return item.expiresAt > this.now();
    return false;
  }
  get size(): number { return this.items.size; }
}

export const memoryMediaStoreFactory: MediaStoreFactory = (env) => new MemoryMediaStore(env.now);
