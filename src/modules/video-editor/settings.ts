import { z } from "zod";
import { assertDisjoint, checkedPath, errorCode, type CoreOffer, type PrepareResult } from "../core-api.js";

const nonempty = z.string().trim().min(1);

/** `modules.video-editor.settings`. */
export const videoEditorSchema = z.object({
  /** Folder of CapCut drafts (`…/com.lveditor.draft`). Each project is one subfolder. */
  capcutProjects: nonempty,
  /**
   * Extra directories a source video may live in, besides the owner's workspaces.
   * CapCut often points at Downloads or Movies, outside the den.
   */
  sourceRoots: z.array(nonempty).max(8).optional(),
  /** Python that can import faster-whisper. Default `python3` on PATH. */
  pythonPath: nonempty.optional(),
}).strict();
export type VideoEditorConfig = z.infer<typeof videoEditorSchema>;

export interface VideoEditorSettings {
  capcutProjects: string;
  sourceRoots: string[];
  pythonPath: string;
}

const settingsFix = "Виправте modules.video-editor.settings у config.local.json і виконайте make restart.";

/** Resolves paths from the config file, rejects symlinks and overlap with service-owned trees. */
export function prepareVideoEditor(raw: VideoEditorConfig, core: CoreOffer): PrepareResult<VideoEditorConfig> {
  try {
    const capcutProjects = checkedPath(core.resolveFromConfig(raw.capcutProjects), "directory");
    for (const managed of core.managedRoots) assertDisjoint(managed, capcutProjects);
    const sourceRoots = (raw.sourceRoots ?? []).map((root) => checkedPath(core.resolveFromConfig(root), "directory"));
    for (const root of sourceRoots) {
      for (const managed of core.managedRoots) assertDisjoint(managed, root);
    }
    return {
      ok: true,
      settings: {
        ...raw,
        capcutProjects,
        ...(sourceRoots.length ? { sourceRoots } : {}),
        ...(raw.pythonPath ? { pythonPath: raw.pythonPath } : {}),
      },
    };
  } catch (error) {
    const code = errorCode(error, "PATH_MISSING_OR_UNREADABLE");
    return { ok: false, code: code === "PATH_MISSING_OR_UNREADABLE" ? "VIDEO_EDITOR_PATH_UNUSABLE" : code };
  }
}

export function videoEditorSettings(raw: VideoEditorConfig): VideoEditorSettings {
  return {
    capcutProjects: raw.capcutProjects,
    sourceRoots: raw.sourceRoots ?? [],
    pythonPath: raw.pythonPath ?? "python3",
  };
}

export { settingsFix };
