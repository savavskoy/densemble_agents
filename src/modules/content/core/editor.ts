import { rm } from "node:fs/promises";
import { ContentError } from "../model/reasons.js";
import type { Actor, Variant } from "../model/types.js";
import { VERTICAL } from "../model/video.js";
import type { ReelsApi } from "../reels.js";
import type { Board, VideoShape } from "./board.js";
import type { FileStore } from "./files.js";

/** One piece of an edit, as the agent asks for it: `from`–`to` seconds of a video material of the post's idea. */
export interface EditSegment { material: string; from: number; to: number; text?: string | undefined }
export interface EditRequest { segments: EditSegment[]; subtitles?: boolean | undefined; title?: string | undefined; note?: string | undefined }

/** Short Ukrainian causes for the post's chat when a variant fails. */
const FAILED: Readonly<Record<string, string>> = {
  REELS_CANCELLED: "монтаж зупинено",
  REELS_INTERRUPTED: "Densemble зупинився під час монтажу",
  REELS_DISK_FULL: "на сервері забракло місця",
  REELS_TIMEOUT: "монтаж тривав задовго",
  REELS_TOOLS_MISSING: "на сервері немає FFmpeg",
  REELS_OUTPUT_INVALID: "готовий файл завеликий або пошкоджений",
  CONTENT_STORAGE_FAILED: "дошка не змогла зберегти файл",
};

/**
 * The agent edits a vertical video (spec 018 FR-026–FR-031) through `reels`, which owns everything about video: the
 * board checks the request, keeps the variant and stores the rendered file as a material; `reels` renders it on this
 * instance, in the background, one job at a time. Without `reels` nothing is edited (`CONTENT_REELS_UNAVAILABLE`).
 */
export class Editor {
  private readonly board: Board;
  private readonly files: FileStore;
  private readonly reels: () => ReelsApi | undefined;
  /** The module's data folder: `reels` trusts only files under it. */
  private readonly root: string;
  private readonly record: (code: string) => void;
  /** Variants being rendered: the `reels` job and its percent, for the page (FR-029). */
  private readonly running = new Map<string, { postId: string; job: string | null; percent: number }>();

  constructor(board: Board, files: FileStore, reels: () => ReelsApi | undefined, root: string, record: (code: string) => void) {
    this.board = board;
    this.files = files;
    this.reels = reels;
    this.root = root;
    this.record = record;
  }

  /** True while `reels` is ready to edit and probe. */
  get available(): boolean { return this.reels() !== undefined; }

  /** Percent of a variant being rendered; undefined when it is not. */
  percent(variantId: string): number | undefined { return this.running.get(variantId)?.percent; }

  /** Size and length of a stored video, when `reels` is there and can read it; never throws. */
  async probe(file: string): Promise<VideoShape | undefined> {
    const reels = this.reels();
    if (reels === undefined) return undefined;
    try {
      const probed = await reels.probe(this.files.path(file), { root: this.root });
      return { width: probed.width, height: probed.height, duration: probed.durationSeconds };
    } catch { return undefined; }
  }

  /**
   * Starts a variant of a vertical video In work from its idea's video materials (FR-031: nothing else). Returns at once
   * with the variant; it shows in the chat as it renders and when it is ready, without waking the agent (FR-029).
   */
  async edit(actor: Actor, postId: string, request: EditRequest): Promise<Variant> {
    const reels = this.reels();
    if (reels === undefined) throw new ContentError("CONTENT_REELS_UNAVAILABLE");
    const detail = await this.board.post(actor, postId);
    const { post } = detail;
    if (post.format !== VERTICAL) throw new ContentError("CONTENT_BAD_INPUT", "not a vertical video");
    if (post.column !== "work") throw new ContentError("CONTENT_WRONG_COLUMN", post.column);
    if (request.segments.length === 0) throw new ContentError("CONTENT_BAD_INPUT", "segments");
    const byId = new Map(detail.materials.map((material) => [material.id, material]));
    const segments = request.segments.map((segment, index) => {
      const material = byId.get(segment.material);
      if (material === undefined || material.kind !== "video") throw new ContentError("CONTENT_MEDIA_INVALID", `segment ${index + 1}: ${segment.material}`);
      if (!Number.isFinite(segment.from) || !Number.isFinite(segment.to) || segment.from < 0 || segment.to <= segment.from) {
        throw new ContentError("CONTENT_BAD_INPUT", `segment ${index + 1}: from–to`);
      }
      return { source: this.files.path(material.file), from: segment.from, to: segment.to,
        ...(segment.text === undefined || segment.text.trim() === "" ? {} : { text: segment.text.trim() }) };
    });
    const variant = await this.board.addVariant(actor, post.id, request, request.note ?? "");
    let target: { file: string; full: string };
    try { target = await this.files.target(post.spaceId, `variant-${variant.n}.mp4`); }
    catch { await this.board.dropVariant(variant.id); throw new ContentError("CONTENT_STORAGE_FAILED"); }
    const { file, full } = target;
    this.running.set(variant.id, { postId: post.id, job: null, percent: 0 });
    /** `stored`: the file is a material already, so it stays. */
    const fail = async (code: string, stored = false) => {
      this.running.delete(variant.id);
      this.record("CONTENT_EDIT_FAILED");
      if (!stored) await rm(full, { force: true }).catch(() => undefined);
      await this.board.variantFailed(variant.id, code);
      const agentId = actor.kind === "agent" ? actor.agentId : null;
      await this.board.chatNote(post.id, agentId, `⚠ Варіант ${variant.n} не змонтувався: ${FAILED[code] ?? code}. У слоті нічого не змінилося.`);
    };
    try {
      const job = await reels.compose({ root: this.root, target: full, segments,
        ...(request.subtitles === undefined ? {} : { subtitles: request.subtitles }),
        ...(request.title === undefined || request.title.trim() === "" ? {} : { title: request.title.trim() }) }, {
        onProgress: (percent) => { const entry = this.running.get(variant.id); if (entry !== undefined) entry.percent = percent; },
        onDone: () => {
          const progress = { stored: false };
          void this.done(actor, variant, file, progress).catch(() => fail("CONTENT_STORAGE_FAILED", progress.stored));
        },
        onFailed: (code) => { void fail(code).catch(() => this.record("CONTENT_EDIT_FAILED")); },
      });
      const entry = this.running.get(variant.id);
      if (entry !== undefined) entry.job = job;
    } catch (caught) {
      const code = typeof (caught as { code?: unknown })?.code === "string" ? (caught as { code: string }).code : "REELS_COMPOSE_INVALID";
      this.running.delete(variant.id);
      await this.board.dropVariant(variant.id);
      throw new ContentError("CONTENT_MEDIA_INVALID", `reels: ${code}`);
    }
    return this.board.variant(variant.id);
  }

  /** The rendered file becomes a video material of the idea (probed) and the variant is ready. */
  private async done(actor: Actor, variant: Variant, file: string, progress: { stored: boolean }): Promise<void> {
    const post = await this.board.postById(variant.postId);
    if (post === undefined) { this.running.delete(variant.id); await this.files.remove(file).catch(() => undefined); return; }
    const stored = await this.files.describe(file, `variant-${variant.n}.mp4`);
    const shape = await this.probe(file);
    const material = await this.board.addMaterial(actor, { ideaId: post.ideaId, ...stored, ...(shape === undefined ? {} : { shape }) });
    progress.stored = true;
    await this.board.variantReady(variant.id, material.id);
    this.running.delete(variant.id);
    this.record("CONTENT_EDIT_DONE");
  }

  /** Cancels a variant being rendered; false when it is not. */
  cancel(variantId: string): boolean {
    const entry = this.running.get(variantId);
    if (entry?.job === null || entry === undefined) return false;
    return this.reels()?.cancel(entry.job) ?? false;
  }

  /** `/stop` in a post's chat and deleting a post cancel its variants being rendered; returns how many. */
  cancelPost(postId: string): number {
    let count = 0;
    for (const [variantId, entry] of this.running) if (entry.postId === postId && this.cancel(variantId)) count += 1;
    return count;
  }
}
