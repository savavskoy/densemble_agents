import { createHash } from "node:crypto";
import { access, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import {
  checkedPath, createJobQueue, errorCode, isWithin, ModuleError, runManagedProcess, withActivity,
  type AbilityCall, type AbilityResult, type Json, type ModuleCheck, type ModuleContext, type ModuleDefinition,
  type ModuleInstance, type ProcessControl,
} from "../core-api.js";
import { findPauses, readTimedTranscript, type RecordingsApi } from "../recordings/api.js";
import { builtinEditors } from "./connectors/builtin.js";
import type { EditorConnector, TimelineClip, TimelineRange } from "./connectors/contract.js";
import { fillGaps, type Word } from "./gaps.js";
import { createPipeline, pipelineDirectory, type Answers, type Pauses, type Pending } from "./pipeline.js";
import { prepareVideoEditor, videoEditorSchema, type VideoEditorConfig } from "./settings.js";
import { timelineSound } from "./sound.js";

/** Quieter than this for at least this long is a pause; `SILENCE_MIN` in `pipeline/edl_policy.py` is the same. */
const PAUSE = Object.freeze({ thresholdDb: -35, minSeconds: 0.3 });
const MAX_PENDING_CHARS = 40_000;
const settingsFix = "Виправте modules.video-editor.settings у config.local.json і виконайте make restart.";

const jobInput = z.string().trim().min(1).max(80);
const quote = z.string().trim().min(1).max(500);
const phraseId = z.number().int().nonnegative();
const range = z.object({ job: jobInput, start: z.number().nonnegative(), end: z.number().positive() }).strict();

/**
 * First cut of a talking-head timeline in the owner's editing program: transcription by `recordings`, retakes and pauses
 * by `pipeline/`, the timeline by a connector (`connectors/`, CapCut for now).
 */
export const module: ModuleDefinition<VideoEditorConfig> = {
  id: "video-editor",
  version: "1.0.0",
  requires: ["recordings"],
  settings: videoEditorSchema,
  abilities: withActivity([
    { name: "video-editor_rough_cut", description: "Rough-cut the timeline of an existing project in the owner's editing program " +
      "(CapCut), any number of talking-head clips: transcribe, remove retakes (also between clips), shorten pauses. Runs in the background; you are woken with the report.",
    input: z.object({ project: z.string().trim().min(1).max(200),
      editor: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).optional(), pauses: z.enum(["trim", "keep"]).optional(),
      fresh: z.boolean().optional() }).strict() },
    { name: "video-editor_pending", description: "Read what a rough cut could not decide alone: transcript windows and possible whole-take " +
      "retakes that wait for your answer.",
    input: z.object({ job: jobInput }).strict(), readOnly: true },
    { name: "video-editor_decide", description: "Answer the pending windows and retakes of a rough cut; the project is cut again when " +
      "nothing is left to answer (or at once with apply).",
    input: z.object({ job: jobInput, apply: z.boolean().optional(),
      windows: z.array(z.object({ id: z.string().max(20), text_hash: z.string().max(80),
        cuts: z.array(z.union([z.object({ from_id: phraseId, to_id: phraseId }).strict(),
          z.object({ abandoned_start: quote, abandoned_end: quote, kept_start: quote }).strict()])).max(50) }).strict()).max(100).optional(),
      candidates: z.array(z.object({ id: z.string().max(20), text_hash: z.string().max(80), action: z.enum(["accept", "reject"]),
        from_id: phraseId.optional(), to_id: phraseId.optional() }).strict()).max(200).optional() }).strict() },
    { name: "video-editor_drop", description: "Cut out one more time range of the original timeline (seconds, snapped to words) and write the project again.", input: range },
    { name: "video-editor_restore", description: "Put a time range of the original timeline (seconds, snapped to words) back and write the project again.", input: range },
    { name: "video-editor_status", description: "Rough-cut jobs (stage, percent, time left, failures) and the projects that can be cut.",
      input: z.object({ job: jobInput.optional() }).strict(), readOnly: true },
  ], {
    "video-editor_rough_cut": "Запускаю чорновий монтаж відео", "video-editor_pending": "Читаю спірні дублі",
    "video-editor_decide": "Вирішую, які дублі прибрати", "video-editor_drop": "Вирізаю фрагмент із монтажу",
    "video-editor_restore": "Повертаю фрагмент у монтаж", "video-editor_status": "Перевіряю стан монтажу",
  }),
  reasons: {
    VIDEO_EDITOR_NO_EDITOR: { cause: "Не вказано жодної програми монтажу.",
      fix: "Додайте в modules.video-editor.settings блок capcut із папкою проєктів (projects) і виконайте make restart." },
    VIDEO_EDITOR_PATH_UNUSABLE: { cause: "Папку проєктів програми монтажу або додаткову папку з відео не знайдено чи вона не читається.", fix: settingsFix },
    PATH_KIND_INVALID: { cause: "Шлях у modules.video-editor.settings веде не до папки.", fix: settingsFix },
    SYMLINK_PATH_REJECTED: { cause: "Шлях у modules.video-editor.settings містить символьне посилання.", fix: settingsFix },
    UNSAFE_PATH_OVERLAP: { cause: "Папка монтажу перетинається зі службовими файлами Densemble.", fix: settingsFix },
    VIDEO_EDITOR_PIPELINE_MISSING: { cause: "Скрипти монтажу не знайдені поруч із кодом модуля.",
      fix: "Перевірте, що папка src/modules/video-editor/pipeline є в коді, і виконайте make restart." },
  },
  prepare: prepareVideoEditor,
  doctor: videoEditorDoctor,
  start: startVideoEditor,
};

const MESSAGES: Record<string, string> = {
  VIDEO_EDITOR_OWNER_ONLY: "Video editing works only for the owner.",
  VIDEO_EDITOR_EDITOR_UNKNOWN: "This editing program is not configured; video-editor_status lists the configured ones.",
  VIDEO_EDITOR_VIDEO_OUTSIDE: "A clip's file is outside the owner's workspaces, the configured source folders and the program's own folder; " +
    "the owner can add its folder to modules.video-editor.settings.sourceRoots.",
  VIDEO_EDITOR_VIDEO_MISSING: "The file of a clip on the timeline was not found.",
  VIDEO_EDITOR_VIDEO_INVALID: "The sound of a clip could not be read.",
  VIDEO_EDITOR_PROJECT_UNKNOWN: "There is no project with this name; video-editor_status lists the projects.",
  VIDEO_EDITOR_PROJECT_INVALID: "The project's timeline could not be read.",
  VIDEO_EDITOR_PROJECT_EMPTY: "There is nothing on the project's timeline.",
  VIDEO_EDITOR_PROJECT_TRACKS: "Besides the main video track the project has music, titles or a second picture; cutting would shift them. " +
    "The owner can add them after the rough cut.",
  VIDEO_EDITOR_CLIP_SPEED: "A clip on the timeline is reversed or has a speed curve; only an even speed can be cut.",
  VIDEO_EDITOR_TIMELINE_CHANGED: "The timeline changed after this rough cut; start video-editor_rough_cut again, it works with what is on the timeline now.",
  VIDEO_EDITOR_PROJECT_OPEN: "The project looks open in the editing program; the owner must close the program first.",
  VIDEO_EDITOR_BUSY: "A job for this timeline is already queued or running; check video-editor_status.",
  VIDEO_EDITOR_JOB_UNKNOWN: "There is no finished rough cut with this job id; check video-editor_status.",
  VIDEO_EDITOR_RANGE: "The end time must be after the start time.",
  VIDEO_EDITOR_ANSWERS_REJECTED: "None of the answers was accepted.",
  VIDEO_EDITOR_NO_SPEECH: "No speech was recognised on the timeline.",
  VIDEO_EDITOR_NOTHING_LEFT: "Nothing would be left on the timeline; the project was not changed.",
  VIDEO_EDITOR_PYTHON_MISSING: "Python was not found; the owner can set modules.video-editor.settings.pythonPath.",
  VIDEO_EDITOR_STEP_FAILED: "A step of the rough cut failed.",
  RECORDING_MEMORY_LOW: "Not enough free memory for speech recognition.",
};
const refuse = (code: string, detail = ""): AbilityResult =>
  ({ ok: false, code, message: `${MESSAGES[code] ?? "The video editor refused the request."}${detail}` });

async function pythonReady(path: string): Promise<boolean> {
  try {
    await runManagedProcess(path, ["-c", "import sys; sys.exit(sys.version_info < (3, 9))"], { signal: AbortSignal.timeout(10_000), timeoutMs: 10_000 });
    return true;
  } catch { return false; }
}
const exists = (path: string) => access(path).then(() => true, () => false);
const pipelineReady = () => exists(join(pipelineDirectory(), "run.py"));

export async function videoEditorDoctor(settings: VideoEditorConfig): Promise<ModuleCheck[]> {
  const python = settings.pythonPath ?? "python3";
  const [pythonOk, pipelineOk] = await Promise.all([pythonReady(python), pipelineReady()]);
  const editors = await Promise.all(builtinEditors(settings, runManagedProcess).editors().map((editor) => editor.checks()));
  return [...editors.flat(),
    { component: "video-editor-pipeline", ready: pipelineOk, code: pipelineOk ? "VIDEO_EDITOR_PIPELINE_READY" : "VIDEO_EDITOR_PIPELINE_MISSING" },
    { component: "video-editor-python", ready: pythonOk, code: pythonOk ? "VIDEO_EDITOR_PYTHON_READY" : "VIDEO_EDITOR_PYTHON_MISSING", detail: python }];
}

type Kind = "rough-cut" | "decide" | "drop" | "restore";
type Stage = "transcribing" | "retakes" | "cutting" | "writing";
/** `job.json` of a job folder. */
interface JobRecord { editor: string; project: string; pauses: Pauses }

/** Stable for the same timeline of a project, different once its clips or their files change. */
async function jobIdOf(editor: string, project: string, clips: readonly TimelineClip[]): Promise<string> {
  const files = await Promise.all(clips.map(async ({ media }) => {
    if (!media) return "";
    const { size, mtimeMs } = await stat(media);
    return `${media}\0${size}\0${mtimeMs}`;
  }));
  const name = project.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "project";
  return `${name}-${createHash("sha256").update(JSON.stringify([editor, project, clips, files])).digest("hex").slice(0, 8)}`;
}

/** Clips without a word (a picture, b-roll) have nothing to judge by, so they stay whole. */
export function withSilentClips(ranges: readonly TimelineRange[], clips: readonly TimelineClip[], words: readonly Word[]): { ranges: TimelineRange[]; kept: number } {
  const silent = clips.filter((clip) => !words.some((word) => word.start < clip.at + clip.length && word.end > clip.at));
  const all = [...ranges, ...silent.map((clip) => ({ from: clip.at, to: clip.at + clip.length }))].sort((a, b) => a.from - b.from);
  const merged: TimelineRange[] = [];
  for (const { from, to } of all) {
    const last = merged.at(-1);
    if (last && from < last.to) last.to = Math.max(last.to, to);
    else merged.push({ from, to });
  }
  return { ranges: merged, kept: silent.length };
}

async function startVideoEditor(ctx: ModuleContext<VideoEditorConfig>): Promise<ModuleInstance> {
  const { settings, core, diagnostics } = ctx;
  if (!await pipelineReady()) throw new ModuleError("VIDEO_EDITOR_PIPELINE_MISSING", { unavailable: true });
  const recordings = ctx.require<RecordingsApi>("recordings");
  const runner = runManagedProcess;
  const editors = builtinEditors(settings, runner);
  /** Pauses the job's processes while a voice message is recognised. */
  const pausable = () => {
    let unregister: (() => void) | undefined;
    return {
      spawned: (control: ProcessControl) => { unregister?.(); unregister = core.speechGate.registerBackground(control); },
      done: () => { unregister?.(); unregister = undefined; },
    };
  };
  const pipeline = createPipeline({ python: settings.pythonPath ?? "python3", runner, signal: ctx.signal, onSpawn: pausable });
  const root = join(ctx.dataPath, "jobs");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const queue = createJobQueue<{ kind: Kind; job: string }, Stage>({ dataPath: ctx.dataPath, diagnostics,
    interruptedCode: "VIDEO_EDITOR_INTERRUPTED", writeFailedCode: "VIDEO_EDITOR_JOBS_WRITE_FAILED", valid: (saved) => typeof saved.job === "string" });
  await queue.load();
  type QueuedJob = ReturnType<typeof queue.add>;
  const folderOf = (job: string) => join(root, job);
  const busy = (job: string) => queue.active((item) => item.job === job) !== undefined;

  async function readRecord(job: string): Promise<JobRecord> {
    try {
      if (basename(job) !== job || job.startsWith(".")) throw new Error("not a job id");
      return JSON.parse(await readFile(join(folderOf(job), "job.json"), "utf8")) as JobRecord;
    } catch { throw new ModuleError("VIDEO_EDITOR_JOB_UNKNOWN"); }
  }
  async function writeJson(path: string, value: unknown): Promise<void> {
    await writeFile(`${path}.tmp`, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    await rename(`${path}.tmp`, path);
  }

  /** The timeline to cut and its job id; every file must be there and allowed. */
  async function timeline(editor: EditorConnector, project: string): Promise<{ job: string; clips: TimelineClip[] }> {
    const clips = await editor.open(project);
    const roots = [...core.ownerWorkspaces, ...settings.sourceRoots ?? [], ...editor.mediaRoots];
    for (const { media } of clips) {
      if (!media) throw new ModuleError("VIDEO_EDITOR_VIDEO_MISSING");
      let file: string;
      try { file = checkedPath(media, "file"); } catch { throw new ModuleError("VIDEO_EDITOR_VIDEO_MISSING"); }
      if (!roots.some((root) => isWithin(root, file))) throw new ModuleError("VIDEO_EDITOR_VIDEO_OUTSIDE");
    }
    return { job: await jobIdOf(editor.editor, project, clips), clips };
  }

  /** Queues `work` for a job; its report or failure wakes the chat. */
  function enqueue(kind: Kind, job: string, call: AbilityCall, work: (item: QueuedJob) => Promise<string>): AbilityResult {
    if (busy(job)) return refuse("VIDEO_EDITOR_BUSY");
    const queued = queue.add({ kind, job }, call.scope, async (item) => {
      try {
        const note = await work(item);
        queue.finish(item);
        diagnostics.record("VIDEO_EDITOR_DONE");
        await ctx.chat.wake(item.scope, note.slice(0, 12_000), `${kind}:${item.id}`);
      } catch (error) {
        const code = ctx.signal.aborted ? "VIDEO_EDITOR_INTERRUPTED" : errorCode(error, "VIDEO_EDITOR_STEP_FAILED");
        const stage = item.stage === "queued" ? "start" : item.stage;
        queue.finish(item, code);
        diagnostics.record("VIDEO_EDITOR_FAILED", { code });
        if (!ctx.signal.aborted) {
          await ctx.chat.wake(item.scope, `Job ${job} (${kind}) failed at stage ${stage}: ${code}${MESSAGES[code] ? ` (${MESSAGES[code]})` : ""}`, `${kind}:${item.id}`);
        }
      }
    });
    return { ok: true, job, state: "started", id: queued.id, message: "Running in the background; you will get a note in this chat with the report or the failure." };
  }

  /** Decided cuts → cut list → the program's timeline; the note for the agent. */
  async function cut(item: QueuedJob, record: JobRecord, clips: readonly TimelineClip[]): Promise<string> {
    queue.stage(item, "cutting");
    const folder = folderOf(item.job);
    const result = await pipeline.build(folder, record.pauses);
    const { words } = JSON.parse(await readFile(join(folder, "words.json"), "utf8")) as { words: Word[] };
    const { ranges, kept } = withSilentClips(result.segments, clips, words);
    queue.stage(item, "writing");
    const editor = editors.get(record.editor);
    // Transcription takes minutes; the owner may have edited the project meanwhile.
    if ((await timeline(editor, record.project)).job !== item.job) throw new ModuleError("VIDEO_EDITOR_TIMELINE_CHANGED");
    const written = await editor.write(record.project, ranges);
    const waiting = result.pending.windows + result.pending.candidates;
    return `Job ${item.job}: the rough cut is written to ${record.editor} project "${record.project}": ${clips.length} clips became ` +
      `${written.clips} pieces, ${written.durationSeconds.toFixed(1)} s. Times below are of the timeline before the cut.\n` +
      `${kept ? `Clips without speech, left whole: ${kept}.\n` : ""}` +
      `${waiting ? `Waiting for your answers: ${result.pending.windows} transcript windows and ${result.pending.candidates} possible retakes ` +
        "(video-editor_pending, video-editor_decide).\n" : ""}\n${result.report.trim()}`;
  }

  async function roughCut(args: { project: string; editor?: string; pauses?: Pauses; fresh?: boolean }, call: AbilityCall): Promise<AbilityResult> {
    const editor = editors.get(args.editor);
    const { job, clips } = await timeline(editor, args.project);
    const record: JobRecord = { editor: editor.editor, project: args.project, pauses: args.pauses ?? "trim" };
    return enqueue("rough-cut", job, call, async (item) => {
      const folder = folderOf(job);
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const words = join(folder, "words.json");
      queue.stage(item, "transcribing");
      if (args.fresh || !await exists(words)) await listen(item, folder, words, clips);
      queue.stage(item, "retakes");
      await pipeline.detect(folder);
      await writeJson(join(folder, "job.json"), record);
      return cut(item, record, clips);
    });
  }

  /** The timeline's sound → `silences.json` and `words.json`. */
  async function listen(item: QueuedJob, folder: string, target: string, clips: TimelineClip[]): Promise<void> {
    const paused = pausable();
    const media = join(folder, "timeline.wav");
    const durationSeconds = Math.max(...clips.map((clip) => clip.at + clip.length));
    const tools = { runner, ffmpegPath: core.audio.ffmpegPath, signal: ctx.signal, onSpawn: paused.spawned };
    try {
      await timelineSound({ ...tools, clips, target: media, ffprobePath: core.audio.ffprobePath });
      const pauses = await findPauses({ ...tools, media, durationSeconds, ...PAUSE });
      const result = await recordings.transcribeMedia({ media, outputDirectory: folder, key: "transcript", durationSeconds, signal: ctx.signal,
        onProgress: (percent) => { queue.progress(item, percent * 0.9); } });
      const timed = await readTimedTranscript(result.words);
      const words = await fillGaps({ ...tools, words: timed?.phrases.flatMap((phrase) => phrase.words) ?? [], pauses, media, durationSeconds,
        folder, recordings, onProgress: (percent) => { queue.progress(item, 90 + percent * 0.1); } });
      await writeJson(join(folder, "silences.json"), { duration: durationSeconds, spans: pauses });
      await writeJson(target, { words });
    } finally {
      paused.done();
      await rm(media, { force: true });
    }
  }

  /** A finished job whose timeline is still the one it cut. */
  async function editable(job: string): Promise<{ record: JobRecord; clips: TimelineClip[] }> {
    const record = await readRecord(job);
    if (busy(job)) throw new ModuleError("VIDEO_EDITOR_BUSY");
    const current = await timeline(editors.get(record.editor), record.project);
    if (current.job !== job) throw new ModuleError("VIDEO_EDITOR_TIMELINE_CHANGED");
    return { record, clips: current.clips };
  }

  async function adjust(kind: "drop" | "restore", args: z.infer<typeof range>, call: AbilityCall): Promise<AbilityResult> {
    if (args.end <= args.start) return refuse("VIDEO_EDITOR_RANGE");
    const { record, clips } = await editable(args.job);
    return enqueue(kind, args.job, call, async (item) => {
      queue.stage(item, "cutting");
      const done = await pipeline.range(folderOf(args.job), kind, args.start, args.end);
      return `${kind === "drop" ? "Cut out" : "Put back"} ${done.start.toFixed(1)}–${done.end.toFixed(1)} s.\n${await cut(item, record, clips)}`;
    });
  }

  async function pending(job: string): Promise<AbilityResult> {
    await readRecord(job);
    if (busy(job)) return refuse("VIDEO_EDITOR_BUSY");
    const all = await pipeline.pending(folderOf(job));
    const page: Pending = { windows: [], candidates: [] };
    let size = 0;
    const fits = (value: unknown) => {
      const length = JSON.stringify(value).length;
      if (size > 0 && size + length > MAX_PENDING_CHARS) return false;
      size += length;
      return true;
    };
    for (const window of all.windows) { if (!fits(window)) break; page.windows.push(window); }
    if (page.windows.length === all.windows.length) for (const candidate of all.candidates) { if (!fits(candidate)) break; page.candidates.push(candidate); }
    const more = all.windows.length + all.candidates.length - page.windows.length - page.candidates.length;
    return { ok: true, job, windows: page.windows as unknown as Json, candidates: page.candidates as unknown as Json,
      ...(more ? { more, message: "Answer these first; the next call returns the rest." } : {}) };
  }

  async function decide(args: { job: string; apply?: boolean } & Answers, call: AbilityCall): Promise<AbilityResult> {
    const { record, clips } = await editable(args.job);
    const outcome = await pipeline.decide(folderOf(args.job), { windows: args.windows, candidates: args.candidates });
    if (!outcome.accepted && !args.apply) return refuse("VIDEO_EDITOR_ANSWERS_REJECTED", outcome.problems.length ? ` ${outcome.problems.join("; ")}.` : "");
    const left = await pipeline.pending(folderOf(args.job));
    const waiting = left.windows.length + left.candidates.length;
    const details = { accepted: outcome.accepted, waiting, ...(outcome.problems.length ? { problems: outcome.problems } : {}) };
    if (waiting && !args.apply) return { ok: true, job: args.job, state: "waiting", ...details, message: "Saved. The project is cut again when nothing is left to answer, or at once with apply: true." };
    const started = enqueue("decide", args.job, call, (item) => cut(item, record, clips));
    return started.ok ? { ...started, ...details } : started;
  }

  async function status(job: string | undefined): Promise<AbilityResult> {
    const programs = await Promise.all(editors.editors().map(async (editor) =>
      ({ editor: editor.editor, projects: await editor.projects().then((names) => names.slice(0, 50), () => []) })));
    return { ok: true, jobs: queue.list((item) => job === undefined || item.job === job) as unknown as Json, editors: programs as unknown as Json };
  }

  return {
    async invoke(name, args, call) {
      if (!call.owner) return refuse("VIDEO_EDITOR_OWNER_ONLY");
      try {
        switch (name) {
          case "video-editor_rough_cut": return await roughCut(args as Parameters<typeof roughCut>[0], call);
          case "video-editor_pending": return await pending((args as { job: string }).job);
          case "video-editor_decide": return await decide(args as Parameters<typeof decide>[0], call);
          case "video-editor_drop": return await adjust("drop", args as z.infer<typeof range>, call);
          case "video-editor_restore": return await adjust("restore", args as z.infer<typeof range>, call);
          case "video-editor_status": return await status((args as { job?: string }).job);
          default: return refuse("VIDEO_EDITOR_ABILITY_UNKNOWN");
        }
      } catch (error) { return refuse(errorCode(error, "VIDEO_EDITOR_STEP_FAILED")); }
    },
    status() {
      const current = queue.list((item) => !["queued", "done", "failed"].includes(item.stage))[0];
      const labels: Record<Stage, string> = { transcribing: "транскрипція", retakes: "пошук дублів", cutting: "нарізка", writing: "запис у проєкт" };
      return current ? `${current.job}: ${labels[current.stage as Stage]} ${current.percent}%` : "задач немає";
    },
    async stop() { await queue.idle(); },
  };
}
