import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { checkedPath, currentPlatform, ModuleError, type ProcessRunner } from "../../../core-api.js";
import type { EditorConnector, EditorProject } from "../contract.js";
import { cutDraft, parseDraft, parseExact, timelineSignature, wholeSource, type Draft } from "./draft.js";

const DRAFT = "draft_info.json";
const META = "draft_meta_info.json";
/** The project before the first cut. Our own name: CapCut keeps and rewrites `draft_info.json.bak` itself. */
const ORIGINAL = "densemble-original.json";
/** Signature of the timeline written last, to notice the owner's later edits. */
const WRITTEN = "densemble-written.json";
/** CapCut's stand-in for the project's own folder in media paths. */
const OWN_FOLDER = /^##_draftpath_placeholder_[^#]*_##[\\/]/;

const exists = async (path: string) => { try { await access(path); return true; } catch { return false; } };

async function replaceFile(path: string, content: string): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content);
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
}

/** CapCut for desktop: one folder per project, the timeline in `draft_info.json`. */
export function createCapCut(options: { projects: string; runner: ProcessRunner }): EditorConnector {
  function folderOf(project: string): string {
    if (basename(project) !== project || project.startsWith(".")) throw new ModuleError("VIDEO_EDITOR_PROJECT_UNKNOWN");
    try { return checkedPath(join(options.projects, project), "directory"); }
    catch { throw new ModuleError("VIDEO_EDITOR_PROJECT_UNKNOWN"); }
  }

  async function readDraft(path: string): Promise<Draft> {
    let text: string;
    try { text = await readFile(path, "utf8"); } catch { throw new ModuleError("VIDEO_EDITOR_PROJECT_INVALID"); }
    return parseDraft(text);
  }

  /** `.locked` alone may be left over from a crash, so it counts only while CapCut is running (seen on macOS only). */
  async function openInCapCut(folder: string): Promise<boolean> {
    if (!await exists(join(folder, ".locked"))) return false;
    if (currentPlatform().os !== "darwin") return false;
    try {
      await options.runner("/usr/bin/pgrep", ["-x", "CapCut"], { signal: AbortSignal.timeout(5_000), timeoutMs: 5_000 });
      return true;
    } catch { return false; }
  }

  /**
   * The untouched project the cuts are made from. A project with one whole clip is its own original (also when the
   * owner put another video in it); after our cut it is the saved copy, unless the owner has edited the timeline since.
   */
  async function originalOf(folder: string, replace: boolean): Promise<{ original: Draft; fresh: boolean }> {
    if (await openInCapCut(folder)) throw new ModuleError("VIDEO_EDITOR_PROJECT_OPEN");
    const current = await readDraft(join(folder, DRAFT));
    if (wholeSource(current)) return { original: current, fresh: true };
    if (!await exists(join(folder, ORIGINAL))) throw new ModuleError("VIDEO_EDITOR_PROJECT_NOT_CLEAN");
    if (!replace) {
      let written: string | undefined;
      try { written = (JSON.parse(await readFile(join(folder, WRITTEN), "utf8")) as { timeline?: string }).timeline; } catch { /* unknown */ }
      if (written !== timelineSignature(current)) throw new ModuleError("VIDEO_EDITOR_PROJECT_EDITED");
    }
    return { original: await readDraft(join(folder, ORIGINAL)), fresh: false };
  }

  async function mediaOf(folder: string, path: string | undefined): Promise<string | undefined> {
    if (!path) return undefined;
    const media = OWN_FOLDER.test(path) ? join(folder, path.replace(OWN_FOLDER, "")) : path;
    return isAbsolute(media) && await exists(media) ? media : undefined;
  }

  return {
    editor: "capcut",
    mediaRoots: [options.projects],
    async checks() {
      let ready = true;
      try { await access(options.projects, constants.R_OK | constants.W_OK | constants.X_OK); } catch { ready = false; }
      return [{ component: "video-editor-capcut", ready, code: ready ? "VIDEO_EDITOR_CAPCUT_READY" : "VIDEO_EDITOR_CAPCUT_UNREADABLE",
        detail: options.projects }];
    },
    async projects() {
      const found: { name: string; changed: number }[] = [];
      for (const item of await readdir(options.projects, { withFileTypes: true })) {
        if (!item.isDirectory() || item.name.startsWith(".")) continue;
        try { found.push({ name: item.name, changed: (await stat(join(options.projects, item.name, DRAFT))).mtimeMs }); } catch { /* not a project */ }
      }
      return found.sort((a, b) => b.changed - a.changed).map((item) => item.name);
    },
    async open(project, { replace }): Promise<EditorProject> {
      const folder = folderOf(project);
      const { original } = await originalOf(folder, replace);
      const source = wholeSource(original);
      if (!source) throw new ModuleError("VIDEO_EDITOR_PROJECT_INVALID");
      const media = await mediaOf(folder, source.material.path);
      return { durationSeconds: source.material.duration / 1_000_000, ...(media ? { media } : {}) };
    },
    async write(project, ranges, { replace }) {
      const folder = folderOf(project);
      const { original, fresh } = await originalOf(folder, replace);
      const draft = cutDraft(original, ranges);
      const content = JSON.stringify(draft);
      if (fresh) await replaceFile(join(folder, ORIGINAL), JSON.stringify(original));
      else if (replace) await replaceFile(join(folder, `densemble-replaced-${Date.now()}.json`), await readFile(join(folder, DRAFT), "utf8"));
      await replaceFile(join(folder, WRITTEN), JSON.stringify({ timeline: timelineSignature(draft) }));
      // Newer versions keep a second copy per timeline and read that one.
      let timelines: string[] = [];
      try { timelines = await readdir(join(folder, "Timelines")); } catch { /* one timeline */ }
      for (const name of timelines) {
        const copy = join(folder, "Timelines", name, DRAFT);
        if (await exists(copy)) await replaceFile(copy, content);
      }
      await replaceFile(join(folder, DRAFT), content);
      try {
        const meta = parseExact(await readFile(join(folder, META), "utf8")) as Record<string, unknown>;
        await replaceFile(join(folder, META), JSON.stringify({ ...meta, tm_duration: draft.duration }));
      } catch { /* Only the length shown in CapCut's list; CapCut fixes it on opening. */ }
      return { clips: draft.tracks.reduce((sum, track) => sum + (track.segments?.length ?? 0), 0), durationSeconds: draft.duration / 1_000_000 };
    },
  };
}
