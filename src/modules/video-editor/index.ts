import { constants } from "node:fs";
import { access, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  checkedPath, errorCode, isWithin, ModuleError, runManagedProcess,
  type AbilityCall, type AbilityResult, type Json, type ModuleCheck, type ModuleContext, type ModuleDefinition,
  type ModuleInstance, type ProcessControl, type ProcessRunner,
} from "../core-api.js";
import { createEditorJobs, type EditorJob } from "./jobs.js";
import { prepareVideoEditor, settingsFix, videoEditorSchema, videoEditorSettings, type VideoEditorConfig, type VideoEditorSettings } from "./settings.js";

function safeJobName(name: string): boolean {
  return name.length > 0 && name.length <= 80 && !name.startsWith(".") && !name.includes("/") && !name.includes("\\") && !name.includes("\0") && !name.includes("..");
}
const HOUR_MS = 60 * 60 * 1000;

/** Pipeline scripts stay under src/ so a rebuild of dist/ does not drop them. */
export function pipelineDirectory(): string {
  return join(fileURLToPath(new URL("../../..", import.meta.url)), "src", "modules", "video-editor", "pipeline");
}

/** Talking-head rough cut into an existing CapCut project. The Python pipeline decides the cuts. */
export const module: ModuleDefinition<VideoEditorConfig> = {
  id: "video-editor",
  version: "1.0.0",
  settings: videoEditorSchema,
  abilities: [
    {
      name: "video-editor_rough_cut",
      description: "Rough-cut a talking-head video into an existing CapCut project: transcribe, drop retakes, " +
        "write the timeline. pauses trim (default) compresses pauses; pauses keep leaves them and keeps one pause at a cut. " +
        "Runs in the background; you are woken with the report or the failure.",
      input: z.object({
        video: z.string().trim().min(1).max(2_000),
        project: z.string().trim().min(1).max(200),
        language: z.string().regex(/^(auto|[a-z]{2,3})$/).optional(),
        fresh: z.boolean().optional(),
        pauses: z.enum(["keep", "trim"]).optional(),
      }).strict(),
    },
    {
      name: "video-editor_drop",
      description: "Drop a time range (seconds, snapped to words) from a finished rough-cut job and rewrite that CapCut project.",
      input: z.object({
        job: z.string().trim().min(1).max(80),
        start: z.number().nonnegative(),
        end: z.number().positive(),
      }).strict(),
    },
    {
      name: "video-editor_restore",
      description: "Put a previously dropped time range back into a rough-cut job and rewrite that CapCut project.",
      input: z.object({
        job: z.string().trim().min(1).max(80),
        start: z.number().nonnegative(),
        end: z.number().positive(),
      }).strict(),
    },
    {
      name: "video-editor_status",
      description: "Recent rough-cut jobs: stage or failure code. No transcript text.",
      input: z.object({ job: z.string().trim().min(1).max(80).optional() }).strict(),
      readOnly: true,
    },
  ],
  reasons: {
    VIDEO_EDITOR_PATH_UNUSABLE: { cause: "Папка проєктів CapCut або додаткова папка з відео не знайдена чи не читається.", fix: settingsFix },
    PATH_KIND_INVALID: { cause: "Шлях у modules.video-editor.settings веде не до папки.", fix: settingsFix },
    SYMLINK_PATH_REJECTED: { cause: "Шлях у modules.video-editor.settings містить символьне посилання.", fix: settingsFix },
    UNSAFE_PATH_OVERLAP: { cause: "Папка монтажу перетинається зі службовими файлами Densemble.", fix: settingsFix },
    VIDEO_EDITOR_PIPELINE_MISSING: { cause: "Скрипти монтажу не знайдені поруч із кодом модуля.",
      fix: "Перевірте, що каталог src/modules/video-editor/pipeline є в корені коду, і виконайте make restart." },
  },
  prepare: (settings, core) => prepareVideoEditor(settings, core),
  doctor: (settings) => videoEditorDoctor(videoEditorSettings(settings)),
  start: startVideoEditor,
};

const MESSAGES: Record<string, string> = {
  VIDEO_EDITOR_OWNER_ONLY: "Rough cut works only for the owner.",
  VIDEO_EDITOR_VIDEO_OUTSIDE: "The video is outside the owner's workspaces and the configured source folders.",
  VIDEO_EDITOR_VIDEO_MISSING: "The video file was not found.",
  VIDEO_EDITOR_JOB_NAME: "The video file name cannot be used as a job name.",
  VIDEO_EDITOR_PROJECT_UNKNOWN: "No CapCut project with that folder name under the configured drafts folder.",
  VIDEO_EDITOR_PROJECT_INVALID: "The CapCut project has no draft_info.json to cut.",
  VIDEO_EDITOR_BUSY: "A job for this video is already running.",
  VIDEO_EDITOR_JOB_UNKNOWN: "No rough-cut job with that name. Run video-editor_rough_cut first.",
  VIDEO_EDITOR_RANGE: "The end time must be after the start time.",
  VIDEO_EDITOR_PYTHON_MISSING: "Python was not found. Set modules.video-editor.settings.pythonPath.",
  VIDEO_EDITOR_STEP_FAILED: "A montage step failed.",
  VIDEO_EDITOR_INTERRUPTED: "The service stopped while this job was running.",
};

const refuse = (code: string, message = MESSAGES[code] ?? "The video editor refused the request."): AbilityResult =>
  ({ ok: false, code, message });

export async function videoEditorDoctor(settings: VideoEditorSettings): Promise<ModuleCheck[]> {
  let capcut = false;
  try { await access(settings.capcutProjects, constants.R_OK | constants.W_OK | constants.X_OK); capcut = true; } catch { /* missing */ }
  let pipeline = false;
  try { await access(join(pipelineDirectory(), "build_edl.py"), constants.R_OK); pipeline = true; } catch { /* missing */ }
  let python = !isAbsolute(settings.pythonPath);
  if (!python) {
    try { await access(settings.pythonPath, constants.X_OK); python = true; } catch { python = false; }
  }
  return [
    { component: "video-editor-capcut", ready: capcut, code: capcut ? "VIDEO_EDITOR_CAPCUT_READY" : "VIDEO_EDITOR_CAPCUT_UNREADABLE", detail: settings.capcutProjects },
    { component: "video-editor-pipeline", ready: pipeline, code: pipeline ? "VIDEO_EDITOR_PIPELINE_READY" : "VIDEO_EDITOR_PIPELINE_MISSING" },
    { component: "video-editor-python", ready: python, code: python ? "VIDEO_EDITOR_PYTHON_READY" : "VIDEO_EDITOR_PYTHON_MISSING", detail: settings.pythonPath },
  ];
}

interface JobMeta { video: string; project: string; job: string }

async function startVideoEditor(ctx: ModuleContext<VideoEditorConfig>): Promise<ModuleInstance> {
  const settings = videoEditorSettings(ctx.settings);
  const pipeline = pipelineDirectory();
  try { await access(join(pipeline, "run.py"), constants.R_OK); }
  catch { throw new ModuleError("VIDEO_EDITOR_PIPELINE_MISSING", { unavailable: true }); }
  const jobsRoot = join(ctx.dataPath, "jobs");
  await mkdir(jobsRoot, { recursive: true, mode: 0o700 });
  const jobs = createEditorJobs({ dataPath: ctx.dataPath, diagnostics: ctx.diagnostics });
  await jobs.load();
  const gate = ctx.core.speechGate;
  const runner: ProcessRunner = runManagedProcess;
  const reserved = new Set<string>();
  const busy = (name: string) => reserved.has(name) || jobs.active(name) !== undefined;

  const pausable = () => {
    let unregister: (() => void) | undefined;
    return {
      onSpawn: (control: ProcessControl) => { unregister?.(); unregister = gate.registerBackground(control); },
      done: () => { unregister?.(); unregister = undefined; },
    };
  };

  async function python(script: string, args: string[], timeoutMs: number): Promise<string> {
    const paused = pausable();
    const stderr: string[] = [];
    try {
      const result = await runner(settings.pythonPath, [join(pipeline, "run.py"), jobsRoot, join(pipeline, script), ...args], {
        signal: ctx.signal, timeoutMs, cwd: pipeline, maxOutputBytes: 2_000_000, onSpawn: paused.onSpawn,
        onStderrLine: (line) => { stderr.push(line); },
      });
      return result.stdout;
    } catch (error) {
      const code = errorCode(error, "VIDEO_EDITOR_STEP_FAILED");
      const detail = stderr.slice(-6).join(" ").slice(0, 500);
      const failed = new ModuleError(code === "MEDIA_AUDIO_TOOLS_MISSING" ? "VIDEO_EDITOR_PYTHON_MISSING" : "VIDEO_EDITOR_STEP_FAILED");
      if (detail) failed.message = `${script}: ${detail}`;
      throw failed;
    } finally { paused.done(); }
  }

  function guard(call: AbilityCall): AbilityResult | undefined {
    if (!call.owner) return refuse("VIDEO_EDITOR_OWNER_ONLY");
    return undefined;
  }

  function jobNameOf(video: string): string {
    const stem = basename(video, extname(video)).trim();
    if (!safeJobName(stem)) {
      throw new ModuleError("VIDEO_EDITOR_JOB_NAME");
    }
    return stem;
  }

  async function resolveVideo(raw: string, call: AbilityCall): Promise<string> {
    const candidate = isAbsolute(raw) ? raw : join(call.workspace, raw);
    let file: string;
    try { file = checkedPath(candidate, "file"); }
    catch { throw new ModuleError("VIDEO_EDITOR_VIDEO_MISSING"); }
    const roots = [...ctx.core.ownerWorkspaces, ...settings.sourceRoots];
    if (!roots.some((root) => isWithin(root, file))) throw new ModuleError("VIDEO_EDITOR_VIDEO_OUTSIDE");
    return file;
  }

  async function resolveProject(name: string): Promise<string> {
    if (name.includes("/") || name.includes("\\") || name === "." || name === "..") throw new ModuleError("VIDEO_EDITOR_PROJECT_UNKNOWN");
    const folder = join(settings.capcutProjects, name);
    try { checkedPath(folder, "directory"); }
    catch { throw new ModuleError("VIDEO_EDITOR_PROJECT_UNKNOWN"); }
    try { await access(join(folder, "draft_info.json"), constants.R_OK); }
    catch { throw new ModuleError("VIDEO_EDITOR_PROJECT_INVALID"); }
    return folder;
  }

  async function ensureBackup(project: string): Promise<void> {
    const bak = join(project, "draft_info.json.bak");
    try { await access(bak, constants.R_OK); }
    catch { await copyFile(join(project, "draft_info.json"), bak); }
  }

  async function readMeta(jobName: string): Promise<JobMeta | undefined> {
    try {
      const meta = JSON.parse(await readFile(join(jobsRoot, jobName, "job.json"), "utf8")) as JobMeta;
      if (meta?.project && meta.job === jobName) return meta;
    } catch { /* none */ }
    return undefined;
  }

  async function roughCut(args: { video: string; project: string; language?: string; fresh?: boolean; pauses?: "keep" | "trim" }, call: AbilityCall): Promise<AbilityResult> {
    let video: string;
    let project: string;
    let name: string;
    try {
      video = await resolveVideo(args.video, call);
      name = jobNameOf(video);
      project = await resolveProject(args.project);
    } catch (error) { return refuse(errorCode(error, "VIDEO_EDITOR_VIDEO_MISSING")); }
    if (busy(name)) return { ok: true, job: name, state: "running", message: "Already running; check video-editor_status." };
    reserved.add(name);
    try {
      const job = jobs.add("rough-cut", name, call.scope, (current) => runRoughCut(current, { video, project, name, language: args.language, fresh: args.fresh === true, pauses: args.pauses === "keep" ? "keep" : "trim" }));
      return { ok: true, job: name, state: "started", id: job.id,
        message: "Rough cut is running in the background. You will get a note in this chat when it finishes or fails." };
    } finally { reserved.delete(name); }
  }

  async function runRoughCut(job: EditorJob, request: { video: string; project: string; name: string; language?: string | undefined; fresh: boolean; pauses: "keep" | "trim" }): Promise<void> {
    const folder = join(jobsRoot, request.name);
    try {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await writeFile(join(folder, "job.json"), `${JSON.stringify({ video: request.video, project: request.project, job: request.name })}\n`, { mode: 0o600 });
      const transcript = join(folder, "transcript.json");
      let haveTranscript = false;
      try { await access(transcript, constants.R_OK); haveTranscript = true; } catch { /* transcribe */ }
      if (request.fresh || !haveTranscript) {
        if (request.fresh) {
          await rm(transcript, { force: true });
          await rm(join(folder, "transcript.whisper.json"), { force: true });
        }
        jobs.stage(job, "transcribe");
        const language = request.language ?? "auto";
        await python("transcribe.py", [request.video, request.name, "--language", language], 6 * HOUR_MS);
      }
      jobs.stage(job, "sentences");
      await python("segment_sentences.py", [request.name], HOUR_MS);
      jobs.stage(job, "retakes");
      await python("find_retakes.py", [request.name], HOUR_MS);
      jobs.stage(job, "spans");
      await python("take_spans.py", [request.name], HOUR_MS);
      const decisions = join(folder, "decisions.json");
      try { await access(decisions, constants.R_OK); }
      catch { await writeFile(decisions, `${JSON.stringify({ drop_ids: [] })}\n`, { mode: 0o600 }); }
      jobs.stage(job, "edl");
      await python("build_edl.py", [request.name, "--pauses", request.pauses], HOUR_MS);
      await python("qa.py", [request.name], HOUR_MS);
      jobs.stage(job, "timeline");
      await ensureBackup(request.project);
      const report = await python("build_timeline.py", [request.project, join(folder, "edl.json")], HOUR_MS);
      jobs.finish(job);
      ctx.diagnostics.record("VIDEO_EDITOR_DONE");
      await ctx.chat.wake(job.scope, report.trim().slice(0, 12_000) || `Rough cut of ${request.name} is written.`, `rough:${job.id}`);
    } catch (error) {
      const code = ctx.signal.aborted ? "VIDEO_EDITOR_INTERRUPTED" : errorCode(error, "VIDEO_EDITOR_STEP_FAILED");
      jobs.finish(job, code);
      ctx.diagnostics.record("VIDEO_EDITOR_FAILED", { code });
      if (!ctx.signal.aborted) {
        const detail = error instanceof Error && error.message !== code ? error.message : "";
        await ctx.chat.wake(job.scope, `Rough cut of ${request.name} failed at ${job.stage}: ${code}${detail ? `. ${detail}` : ""}.`, `rough:${job.id}`);
      }
    }
  }

  async function adjust(kind: "drop" | "restore", args: { job: string; start: number; end: number }, call: AbilityCall): Promise<AbilityResult> {
    if (!safeJobName(args.job) || args.end <= args.start) return refuse(args.end <= args.start ? "VIDEO_EDITOR_RANGE" : "VIDEO_EDITOR_JOB_NAME");
    const meta = await readMeta(args.job);
    if (!meta) return refuse("VIDEO_EDITOR_JOB_UNKNOWN");
    if (busy(args.job)) return refuse("VIDEO_EDITOR_BUSY");
    reserved.add(args.job);
    try {
      const script = kind === "drop" ? "drop_take.py" : "restore_take.py";
      const job = jobs.add(kind, args.job, call.scope, (current) => runAdjust(current, script, meta, args.start, args.end));
      return { ok: true, job: args.job, state: "started", id: job.id,
        message: "The range is being applied. You will get a note when the CapCut project is updated." };
    } finally { reserved.delete(args.job); }
  }

  async function runAdjust(job: EditorJob, script: string, meta: JobMeta, start: number, end: number): Promise<void> {
    try {
      jobs.stage(job, "adjust");
      const preview = await python(script, [meta.job, String(start), String(end)], HOUR_MS);
      await ensureBackup(meta.project);
      const report = await python("build_timeline.py", [meta.project, join(jobsRoot, meta.job, "edl.json")], HOUR_MS);
      jobs.finish(job);
      await ctx.chat.wake(job.scope, `${preview.trim()}\n\n${report.trim()}`.slice(0, 12_000), `adjust:${job.id}`);
    } catch (error) {
      const code = ctx.signal.aborted ? "VIDEO_EDITOR_INTERRUPTED" : errorCode(error, "VIDEO_EDITOR_STEP_FAILED");
      jobs.finish(job, code);
      ctx.diagnostics.record("VIDEO_EDITOR_FAILED", { code });
      if (!ctx.signal.aborted) {
        await ctx.chat.wake(job.scope, `Adjusting ${meta.job} failed: ${code}.`, `adjust:${job.id}`);
      }
    }
  }

  return {
    async invoke(name, args, call) {
      const refusal = guard(call);
      if (refusal) return refusal;
      switch (name) {
        case "video-editor_rough_cut": return roughCut(args as Parameters<typeof roughCut>[0], call);
        case "video-editor_drop": return adjust("drop", args as { job: string; start: number; end: number }, call);
        case "video-editor_restore": return adjust("restore", args as { job: string; start: number; end: number }, call);
        case "video-editor_status": {
          const job = (args as { job?: string }).job;
          return { ok: true, jobs: jobs.list(job) as unknown as Json[] };
        }
        default: return refuse("VIDEO_EDITOR_ABILITY_UNKNOWN", "Unknown video-editor ability.");
      }
    },
    status() {
      const active = jobs.list().filter((job) => job.stage !== "done" && job.stage !== "failed");
      const current = active.find((job) => job.stage !== "queued");
      const labels: Record<string, string> = {
        transcribe: "транскрипт", sentences: "речення", retakes: "дублі", spans: "блоки", edl: "монтаж", timeline: "CapCut", adjust: "правка",
      };
      return current ? `${current.jobName}: ${labels[current.stage] ?? current.stage}` : "задач немає";
    },
    async stop() { await jobs.idle(); },
  };
}
