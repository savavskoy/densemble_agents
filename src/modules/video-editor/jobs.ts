import { readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { DiagnosticSink, Scope } from "../core-api.js";

export type EditorStage =
  | "queued" | "transcribe" | "sentences" | "retakes" | "spans" | "edl" | "timeline" | "adjust" | "done" | "failed";

export interface EditorJobView {
  id: string;
  kind: "rough-cut" | "drop" | "restore";
  jobName: string;
  stage: EditorStage;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
  code?: string;
}

export interface EditorJob extends EditorJobView { scope: Scope }

const KEEP = 20;
const ACTIVE: ReadonlySet<EditorStage> = new Set(["queued", "transcribe", "sentences", "retakes", "spans", "edl", "timeline", "adjust"]);

/** One rough-cut at a time. A job that was running at restart is marked VIDEO_EDITOR_INTERRUPTED. */
export function createEditorJobs(options: { dataPath: string; diagnostics: DiagnosticSink; now?: () => number }) {
  const now = options.now ?? Date.now;
  const path = join(options.dataPath, "jobs.json");
  const jobs: EditorJob[] = [];
  let tail: Promise<unknown> = Promise.resolve();
  let writing: Promise<void> = Promise.resolve();
  const iso = () => new Date(now()).toISOString();
  const view = (job: EditorJob): EditorJobView => {
    const { scope: _scope, ...rest } = job;
    return structuredClone(rest);
  };
  const persist = () => {
    const views = jobs.map(view);
    writing = writing.then(async () => {
      const temp = `${path}.${randomUUID()}.tmp`;
      await writeFile(temp, `${JSON.stringify({ version: 1, jobs: views })}\n`, { mode: 0o600 });
      await rename(temp, path);
    }).catch(() => { options.diagnostics.record("VIDEO_EDITOR_JOBS_WRITE_FAILED"); });
    return writing;
  };

  return {
    async load(): Promise<void> {
      try {
        const data = JSON.parse(await readFile(path, "utf8")) as { jobs?: EditorJobView[] };
        for (const saved of (data.jobs ?? []).slice(0, KEEP)) {
          if (typeof saved?.id !== "string" || typeof saved.jobName !== "string") continue;
          const interrupted = ACTIVE.has(saved.stage);
          jobs.push({
            ...saved,
            scope: { ownerId: 0, botId: "", chatId: 0, topicId: null },
            ...(interrupted ? { stage: "failed" as const, code: "VIDEO_EDITOR_INTERRUPTED", finishedAt: iso() } : {}),
          });
        }
      } catch { /* First start. */ }
      await persist();
    },
    add(kind: EditorJob["kind"], jobName: string, scope: Scope, work: (job: EditorJob) => Promise<void>): EditorJob {
      const job: EditorJob = {
        id: randomUUID().slice(0, 8), kind, jobName, scope, stage: "queued", createdAt: iso(), updatedAt: iso(),
      };
      jobs.unshift(job);
      jobs.splice(KEEP);
      void persist();
      tail = tail.then(() => work(job)).catch(() => undefined);
      return job;
    },
    active(jobName: string): EditorJob | undefined {
      return jobs.find((job) => job.jobName === jobName && ACTIVE.has(job.stage));
    },
    stage(job: EditorJob, stage: EditorStage): void {
      job.stage = stage;
      job.updatedAt = iso();
      void persist();
    },
    finish(job: EditorJob, code?: string): void {
      job.stage = code ? "failed" : "done";
      job.updatedAt = iso();
      job.finishedAt = job.updatedAt;
      if (code) job.code = code;
      else delete job.code;
      void persist();
    },
    list(jobName?: string): EditorJobView[] {
      return jobs.filter((job) => jobName === undefined || job.jobName === jobName).slice(0, KEEP).map(view);
    },
    async idle(): Promise<void> {
      await tail;
      await writing;
    },
  };
}
