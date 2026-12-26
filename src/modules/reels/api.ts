/**
 * Public API of the reels module (spec 018): probing and editing vertical video for other modules (e.g. `content`),
 * which list `reels` in `optionalRequires` and read it with `ctx.optional<ReelsApi>("reels")`. The module's own
 * abilities are unchanged.
 *
 * A caller's files are trusted only inside its own module data folder (`root`, the `dataPath` the host gave it, a
 * sibling of this module's): every path must lie there, else the call rejects with `REELS_PATH_DENIED`.
 */

/** What ffprobe says about a video file. */
export interface VideoProbe {
  width: number;
  height: number;
  durationSeconds: number;
  /** The file has an audio stream. */
  audio: boolean;
}

/** One piece of the edit: `from`–`to` seconds of `source`, in the order given, with optional on-screen text. */
export interface ComposeSegment {
  /** Absolute path inside `root`. */
  source: string;
  from: number;
  to: number;
  /** Shown on screen for the whole segment (at most 200 characters). */
  text?: string;
}

export interface ComposeRequest {
  /** The calling module's data folder (`ModuleContext.dataPath`). */
  root: string;
  /** 1–40 segments, 3–180 seconds in total. */
  segments: ComposeSegment[];
  /** Burned-in subtitles from the sources' transcripts when they were prepared with `reels_prepare`; default true. */
  subtitles?: boolean;
  /** Subtitles one word at a time (`word`, the default; spec 020, FR-027) or two lines with the spoken word highlighted. */
  subtitleStyle?: "word" | "lines";
  /** Shown during the first seconds, as the title of a reel. */
  title?: string;
  /** Absolute path inside `root` of the `.mp4` to create; created exclusively, never replaced. */
  target: string;
}

export interface ComposeHooks {
  onProgress?(percent: number): void;
  onDone?(result: { bytes: number; durationSeconds: number }): void;
  /** A fixed code, e.g. `REELS_RENDER_FAILED`, `REELS_CANCELLED`, `REELS_INTERRUPTED`. */
  onFailed?(code: string): void;
}

/** Limits of a compose request. */
export const COMPOSE_LIMITS = Object.freeze({ maxSegments: 40, minSeconds: 3, maxSeconds: 180, maxText: 200 });

/** `provides` of the reels module. Rejections carry a fixed `code` (`REELS_*`). */
export interface ReelsApi {
  /** Rejects with `REELS_SOURCE_INVALID` when the file is not a readable video. */
  probe(path: string, options: { root: string }): Promise<VideoProbe>;
  /**
   * Validates the request (`REELS_COMPOSE_INVALID`, `REELS_PATH_DENIED`, `REELS_SOURCE_INVALID`, `REELS_TARGET_EXISTS`)
   * and queues the render with the module's other jobs, one at a time; resolves with the job id at once. Exactly one
   * of `onDone` and
   * `onFailed` is called later, unless the service stops first (then the job shows as `REELS_INTERRUPTED` in
   * `reels_status`). The job id is the one `reels_status` lists, with `videoId: "compose"`.
   */
  compose(request: ComposeRequest, hooks: ComposeHooks): Promise<string>;
  /** Cancels a queued or running compose job (`onFailed("REELS_CANCELLED")`); false when it is unknown or finished. */
  cancel(jobId: string): boolean;
  /**
   * Downloads a YouTube video into `directory` (an existing folder inside `root`) as the module's own downloads are, and
   * resolves with the file (spec 021: a freed file fetched back from its source). `REELS_SOURCE_INVALID` for a link that
   * is not YouTube, the fetch codes of `reels_prepare` when the download fails.
   */
  download(link: string, options: { root: string; directory: string }): Promise<string>;
}
