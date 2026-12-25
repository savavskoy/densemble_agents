import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { assertDisjoint, currentPlatform, isWithin, type CoreOffer, type PlatformOs, type PrepareResult } from "../core-api.js";

/** Plan D9: videos up to 3 hours. `ytDlpPath` is the macOS default; Linux: `defaultYtDlpPath`. */
export const REELS_DEFAULTS = Object.freeze({ ytDlpPath: "/opt/homebrew/bin/yt-dlp", maxVideoMinutes: 180, maxHeight: 1080 });

/**
 * yt-dlp when `ytDlpPath` is not set (spec 020, D2): Homebrew's on macOS; on Linux the copy updated by
 * `densemble tools update-yt-dlp` (`<toolsPath>/yt-dlp`), then the image's, then the distribution's.
 */
export function defaultYtDlpPath(os: PlatformOs, toolsPath: string, exists: (path: string) => boolean = existsSync): string {
  if (os === "darwin") return REELS_DEFAULTS.ytDlpPath;
  return [join(toolsPath, "yt-dlp"), "/usr/local/bin/yt-dlp"].find((path) => exists(path)) ?? "/usr/bin/yt-dlp";
}

/** How the owner installs or updates yt-dlp on this platform (FR-006). */
export function ytDlpFix(os: PlatformOs): string {
  return os === "darwin" ? "`brew install yt-dlp` (or `brew upgrade yt-dlp`)"
    : "`make yt-dlp-update` (in Docker: `docker compose -f docker/compose.yaml run --rm densemble tools update-yt-dlp`)";
}

const nonempty = z.string().trim().min(1);

/** `modules.reels.settings`; every field is optional. */
export const reelsSchema = z.object({
  /** Folder of prepared videos and their reels; default `<owner workspace>/raw/reels`. */
  folder: nonempty.optional(),
  ytDlpPath: nonempty.optional(),
  maxVideoMinutes: z.number().int().min(1).max(180).optional(),
  maxHeight: z.union([z.literal(720), z.literal(1080), z.literal(1440), z.literal(2160)]).optional(),
  /** Spec 020, D5: the recognition model for videos; default the recordings model. */
  modelPath: nonempty.optional(),
  /** Spec 020, D7: the two-language glossary, inside an owner workspace; default `<folder>/glossary.md`. */
  glossaryPath: nonempty.optional(),
}).strict();
export type ReelsConfig = z.infer<typeof reelsSchema>;

export interface ReelsSettings {
  /** Absolute; inside `workspace`. */
  folder: string;
  /** The owner workspace that holds `folder` (FR-020). */
  workspace: string;
  ytDlpPath: string;
  maxVideoSeconds: number;
  maxHeight: number;
  ffmpegPath: string;
  ffprobePath: string;
  /** Undefined: the recordings model. */
  modelPath?: string | undefined;
  /** Absolute; read fresh at each prepare. */
  glossaryPath: string;
}

/**
 * The folder resolves from the config file's directory, must lie inside an owner workspace and must not overlap
 * service-owned paths; it is created at start when missing.
 */
export function prepareReels(raw: ReelsConfig, core: CoreOffer): PrepareResult<ReelsConfig> {
  const folder = core.resolveFromConfig(raw.folder ?? join(core.ownerWorkspaces[0] ?? ".", "raw", "reels"));
  if (!core.ownerWorkspaces.some((root) => isWithin(root, folder))) return { ok: false, code: "REELS_FOLDER_OUTSIDE_WORKSPACE" };
  for (const managed of core.managedRoots) assertDisjoint(managed, folder);
  const glossaryPath = raw.glossaryPath ? core.resolveFromConfig(raw.glossaryPath) : undefined;
  if (glossaryPath) {
    if (!core.ownerWorkspaces.some((root) => isWithin(root, glossaryPath))) return { ok: false, code: "REELS_GLOSSARY_OUTSIDE_WORKSPACE" };
    for (const managed of core.managedRoots) assertDisjoint(managed, glossaryPath);
  }
  return { ok: true, settings: { ...raw, folder, ...(raw.ytDlpPath ? { ytDlpPath: core.resolveFromConfig(raw.ytDlpPath) } : {}),
    ...(raw.modelPath ? { modelPath: core.resolveFromConfig(raw.modelPath) } : {}), ...(glossaryPath ? { glossaryPath } : {}) } };
}

/** Prepared settings → what the module uses. */
export function reelsSettings(raw: ReelsConfig, core: CoreOffer): ReelsSettings {
  const folder = raw.folder ?? join(core.ownerWorkspaces[0] ?? ".", "raw", "reels");
  const workspace = core.ownerWorkspaces.filter((root) => isWithin(root, folder)).sort((a, b) => b.length - a.length)[0] ?? folder;
  return {
    folder, workspace,
    ytDlpPath: raw.ytDlpPath ?? defaultYtDlpPath(currentPlatform().os, core.toolsPath),
    maxVideoSeconds: (raw.maxVideoMinutes ?? REELS_DEFAULTS.maxVideoMinutes) * 60,
    maxHeight: raw.maxHeight ?? REELS_DEFAULTS.maxHeight,
    ffmpegPath: core.audio.ffmpegPath,
    ffprobePath: core.audio.ffprobePath,
    ...(raw.modelPath ? { modelPath: raw.modelPath } : {}),
    glossaryPath: raw.glossaryPath ?? join(folder, "glossary.md"),
  };
}
