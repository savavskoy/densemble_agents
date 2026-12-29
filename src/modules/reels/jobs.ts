import { createJobQueue, type DiagnosticSink, type QueuedView, type Scope } from "../core-api.js";

export type JobKind = "prepare" | "cut" | "compose";
type ActiveStage = "fetching" | "transcribing" | "cutting" | "rendering";

interface JobFields {
  kind: JobKind;
  /** The prepared video; `compose` for a compose job (spec 018), which edits files of another module. */
  videoId: string;
  /** Cut jobs: reels finished / requested. */
  reels?: { done: number; total: number };
}
/** What `reels_status` and `/status` show; no paths and no transcript text. */
export type JobView = JobFields & QueuedView<ActiveStage>;
export type JobStage = JobView["stage"];
export type Job = JobView & { scope: Scope };

/**
 * Jobs run one at a time in request order (fetching, transcription and rendering are heavy). The list survives a
 * restart in `jobs.json`; a job that was running then is reported failed with `REELS_INTERRUPTED`.
 */
export function createJobs(options: { dataPath: string; diagnostics: DiagnosticSink; now?: () => number }) {
  const queue = createJobQueue<JobFields, ActiveStage>({ ...options, interruptedCode: "REELS_INTERRUPTED",
    writeFailedCode: "REELS_JOBS_WRITE_FAILED", valid: (saved) => typeof saved.videoId === "string" });
  return {
    ...queue,
    add: (kind: JobKind, videoId: string, scope: Scope, work: (job: Job) => Promise<void>): Job => queue.add({ kind, videoId }, scope, work),
    active: (videoId: string): Job | undefined => queue.active((job) => job.videoId === videoId),
    list: (videoId?: string): JobView[] => queue.list((job) => videoId === undefined || job.videoId === videoId),
  };
}
export type Jobs = ReturnType<typeof createJobs>;
