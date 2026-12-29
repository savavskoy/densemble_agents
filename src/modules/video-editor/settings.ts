import { z } from "zod";
import { assertDisjoint, checkedPath, errorCode, type CoreOffer, type PrepareResult } from "../core-api.js";

const nonempty = z.string().trim().min(1);

/** `modules.video-editor.settings`: one block per editing program, at least one. */
export const videoEditorSchema = z.object({
  /** `projects`: CapCut's folder of projects (`…/com.lveditor.draft`), one subfolder each. */
  capcut: z.object({ projects: nonempty }).strict().optional(),
  /** More folders a source video may be in, besides the owner's workspaces and the programs' own folders. */
  sourceRoots: z.array(nonempty).max(8).optional(),
  /** Python 3.9 or newer, standard library only; default `python3`. */
  pythonPath: nonempty.optional(),
}).strict();
export type VideoEditorConfig = z.infer<typeof videoEditorSchema>;

/** Resolves paths from the config file; refuses symlinks and overlap with service-owned paths. */
export function prepareVideoEditor(raw: VideoEditorConfig, core: CoreOffer): PrepareResult<VideoEditorConfig> {
  if (!raw.capcut) return { ok: false, code: "VIDEO_EDITOR_NO_EDITOR" };
  const folder = (path: string) => {
    const found = checkedPath(core.resolveFromConfig(path), "directory");
    for (const managed of core.managedRoots) assertDisjoint(managed, found);
    return found;
  };
  try {
    return { ok: true, settings: { ...raw, capcut: { projects: folder(raw.capcut.projects) },
      ...(raw.sourceRoots ? { sourceRoots: raw.sourceRoots.map(folder) } : {}) } };
  } catch (error) {
    const code = errorCode(error, "VIDEO_EDITOR_PATH_UNUSABLE");
    return { ok: false, code: code === "PATH_MISSING_OR_UNREADABLE" ? "VIDEO_EDITOR_PATH_UNUSABLE" : code };
  }
}
