import { rm, statfs } from "node:fs/promises";
import { ContentError } from "../model/reasons.js";
import { CHAT_FILES_DAYS, DONE_FILES_DAYS, type Actor, type Material } from "../model/types.js";
import type { ReelsApi } from "../reels.js";
import type { Board } from "./board.js";
import type { FileStore, StoredFile } from "./files.js";

const DAY_MS = 86_400_000;
const SWEEP_MS = 3_600_000;

export interface StorageOptions {
  board: Board;
  files: FileStore;
  /** `reels`, which downloads a freed file back from its source; absent: freed files are not fetched again. */
  reels: () => ReelsApi | undefined;
  /** The module's data folder: `reels` trusts paths inside it. */
  root: string;
  /** Free part of the disk (0–1) under which files with a source are freed (FR-084). */
  freeBelow: number;
  record(code: string): void;
  now?: () => number;
}

export interface DiskSpace { free: number; total: number }

/** Where a stored file is used, in the order a file shared by several places is counted under. */
type Place = "elephant" | "library" | "working" | "chat";
const placeOf = (material: Material): Place =>
  material.elephantId !== null ? "elephant" : material.library ? "library" : material.chatId !== null ? "chat" : "working";
const ORDER: readonly Place[] = ["elephant", "library", "working", "chat"];

const size = (bytes: number): string => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1).replace(".", ",")} ГБ`
  : `${Math.max(1, Math.round(bytes / 1024 ** 2))} МБ`;

/**
 * How long files live and how much they take (spec 021): one stored copy per content, done posts' files removed
 * `DONE_FILES_DAYS` later, board chat attachments nobody kept removed, and elephant files with a source freed when the disk
 * runs low, then fetched back on first use.
 */
export class Storage {
  private readonly options: StorageOptions;
  private readonly now: () => number;
  private readonly fetching = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | undefined;
  /** The disk as `statfs` reports it; tests replace it. */
  disk: () => Promise<DiskSpace>;

  constructor(options: StorageOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.disk = async () => {
      const info = await statfs(options.files.root);
      return { free: info.bavail * info.bsize, total: info.blocks * info.bsize };
    };
  }

  start(run: (task: () => Promise<unknown>) => void): void {
    run(() => this.sweep());
    this.timer = setInterval(() => run(() => this.sweep()), SWEEP_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
  }

  /** One stored copy per content of a space (FR-061): a new file whose content is stored already is dropped for that one. */
  async keepOne(spaceId: string, stored: StoredFile): Promise<StoredFile> {
    const existing = await this.options.board.storedWith(spaceId, stored.sha256);
    if (existing === undefined || existing === stored.file) return stored;
    await this.options.files.remove(stored.file).catch(() => undefined);
    return { ...stored, file: existing };
  }

  /** Removes the stored files no record uses any more. */
  async release(files: readonly string[]): Promise<number> {
    let removed = 0;
    for (const file of await this.options.board.unusedFiles(files)) {
      await this.options.files.remove(file).then(() => { removed += 1; }, () => this.options.record("CONTENT_STORAGE_FAILED"));
    }
    return removed;
  }

  /** The hourly pass: done posts' files, stale chat attachments, and freeing files when the disk runs low. */
  async sweep(): Promise<void> {
    const { board } = this.options;
    try {
      for (const idea of await board.doneIdeas(this.now() - DONE_FILES_DAYS * DAY_MS)) await this.release(await board.clearIdeaFiles(idea.id));
      await this.release(await board.staleChatFiles(this.now() - CHAT_FILES_DAYS * DAY_MS));
      for (const file of await board.staleVoices(this.now() - CHAT_FILES_DAYS * DAY_MS)) await this.options.files.remove(file);
      await this.freeWhenLow();
    } catch { this.options.record("CONTENT_STORAGE_FAILED"); }
  }

  /**
   * Under the free-disk threshold, frees elephant files with a source, least recently used first, until it is met; never
   * files without a source, the shelf or working files (FR-084, FR-086). The owner hears once per space what was freed.
   */
  async freeWhenLow(): Promise<void> {
    const { board, freeBelow } = this.options;
    let disk = await this.disk();
    if (disk.total <= 0 || disk.free / disk.total >= freeBelow) return;
    const freed = new Map<string, { names: string[]; bytes: number }>();
    for (const material of await board.freeable()) {
      if (disk.free / disk.total >= freeBelow) break;
      const before = disk.free;
      await this.release([await board.freeFile(null, material.id)]);
      disk = await this.disk();
      const entry = freed.get(material.spaceId) ?? { names: [], bytes: 0 };
      freed.set(material.spaceId, { names: [...entry.names, material.name], bytes: entry.bytes + Math.max(0, disk.free - before) });
    }
    for (const [spaceId, entry] of freed) {
      const names = entry.names.slice(0, 5).map((name) => `«${name}»`).join(", ") + (entry.names.length > 5 ? ` і ще ${entry.names.length - 5}` : "");
      await board.notice(spaceId, `storage:${spaceId}:${this.now()}`,
        `Мало місця на диску: звільнено ${names} (${size(entry.bytes)}). Вони скачаються з джерела, коли знадобляться.`);
    }
  }

  /** Frees one file with a source by hand (FR-083). */
  async free(actor: Actor, materialId: string): Promise<void> {
    await this.release([await this.options.board.freeFile(actor, materialId)]);
  }

  /** True while a freed file is being downloaded back. */
  fetchingNow(materialId: string): boolean { return this.fetching.has(materialId); }

  /**
   * Fetches a freed file back from its source in the background (FR-085); resolves when the download is started. A file
   * already on disk or already coming back is left alone. `CONTENT_FETCH_UNAVAILABLE` without `reels` or a YouTube source.
   */
  async fetchBack(actor: Actor, materialId: string): Promise<void> {
    const material = await this.options.board.material(actor, materialId);
    if (material.freedAt === null || this.fetching.has(material.id)) return;
    const reels = this.options.reels();
    if (material.source === "" || material.elephantId === null) throw new ContentError("CONTENT_FILE_GONE");
    if (reels === undefined || !/^https?:\/\/([a-z]+\.)?(youtube\.com|youtu\.be|youtube-nocookie\.com)\//i.test(material.source)) {
      throw new ContentError("CONTENT_FETCH_UNAVAILABLE");
    }
    const work = this.download(reels, material).finally(() => this.fetching.delete(material.id));
    this.fetching.set(material.id, work);
  }

  /** Waits for a file coming back (tests, shutdown). */
  async idle(): Promise<void> {
    await Promise.allSettled([...this.fetching.values()]);
  }

  private async download(reels: ReelsApi, material: Material): Promise<void> {
    const { board, files } = this.options;
    const folder = await files.scratch(material.spaceId);
    try {
      const path = await reels.download(material.source, { root: this.options.root, directory: folder });
      const stored = await this.keepOne(material.spaceId, await files.moveIn(material.spaceId, path, material.name));
      await board.fileBack(material.id, stored);
    } catch {
      this.options.record("CONTENT_FETCH_FAILED");
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }

  /** «Сховище» of a space (FR-083): what its files take, what goes soon, the biggest files and the disk. */
  async stats(actor: Actor, spaceId: string) {
    const { board } = this.options;
    const { space } = await board.readSpace(spaceId, actor);
    const rows = (await board.storedFiles(space.id)).filter((row) => row.freedAt === null);
    const byFile = new Map<string, typeof rows>();
    for (const row of rows) byFile.set(row.file, [...(byFile.get(row.file) ?? []), row]);
    const totals: Record<Place, number> = { elephant: 0, library: 0, working: 0, chat: 0 };
    let soon = 0;
    let soonAt: number | null = null;
    const files = [...byFile.values()].map((uses) => {
      const place = ORDER.find((item) => uses.some((use) => placeOf(use) === item)) ?? "working";
      const bytes = uses[0]!.bytes;
      totals[place] += bytes;
      const goes = uses.every((use) => placeOf(use) === "working" && use.ideaDone !== null && !use.keep);
      if (goes) {
        soon += bytes;
        const at = Math.max(...uses.map((use) => use.ideaDone ?? 0)) + DONE_FILES_DAYS * DAY_MS;
        soonAt = soonAt === null ? at : Math.min(soonAt, at);
      }
      const main = uses.find((use) => placeOf(use) === place) ?? uses[0]!;
      return {
        id: main.id, name: main.name, kind: main.kind, bytes, source: main.source,
        freeable: main.elephantId !== null && main.source !== "",
        uses: [...new Set(uses.map((use) => use.elephantName !== null ? `🐘 ${use.elephantName}` : use.library ? "Постійні файли"
          : use.chatId !== null ? "Чат" : use.ideaTitle ?? ""))].filter((label) => label !== ""),
      };
    }).sort((a, b) => b.bytes - a.bytes);
    let disk: DiskSpace | null = null;
    try { disk = await this.disk(); } catch { disk = null; }
    return { total: Object.values(totals).reduce((sum, value) => sum + value, 0), totals, soon, soonAt, disk, biggest: files.slice(0, 20) };
  }
}
