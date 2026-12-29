import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Scope } from "../domain.js";
import type { DiagnosticSink } from "../ports.js";

/** What every background job of a module shows; no paths and no content. */
export interface QueuedView<Stage extends string> {
  id: string;
  stage: Stage | "queued" | "done" | "failed";
  /** Of the current stage. */
  percent: number;
  etaSeconds: number | null;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
  /** Fixed code of a failure. */
  code?: string;
}

const KEEP = 20;
const ended = (stage: string) => stage === "done" || stage === "failed";

/**
 * A module's heavy jobs, one at a time in request order. The newest 20 survive a restart in `<dataPath>/jobs.json`; a
 * job that was active then is reported failed with `interruptedCode`. `Fields` are the module's own, e.g. a video id.
 */
export function createJobQueue<Fields extends object, Stage extends string>(options: {
  dataPath: string;
  diagnostics: DiagnosticSink;
  interruptedCode: string;
  writeFailedCode: string;
  /** Whether a saved job has the module's own fields. */
  valid: (saved: Partial<Fields>) => boolean;
  now?: (() => number) | undefined;
}) {
  type View = Fields & QueuedView<Stage>;
  type Job = View & { scope: Scope };
  const now = options.now ?? Date.now;
  const path = join(options.dataPath, "jobs.json");
  const jobs: Job[] = [];
  const stageStarted = new Map<string, number>();
  let tail: Promise<unknown> = Promise.resolve();
  let writing: Promise<void> = Promise.resolve();
  const iso = () => new Date(now()).toISOString();
  const view = (job: Job): View => {
    const copy: Partial<Job> = { ...job };
    delete copy.scope;
    return structuredClone(copy) as View;
  };
  const persist = () => {
    const views = jobs.map(view);
    writing = writing.then(async () => {
      const temp = `${path}.${randomUUID()}.tmp`;
      await writeFile(temp, `${JSON.stringify({ version: 1, jobs: views })}\n`, { mode: 0o600 });
      await rename(temp, path);
    }).catch(() => { options.diagnostics.record(options.writeFailedCode); });
    return writing;
  };

  return {
    async load(): Promise<void> {
      try {
        const data = JSON.parse(await readFile(path, "utf8")) as { jobs?: View[] };
        for (const saved of (data.jobs ?? []).slice(0, KEEP)) {
          if (typeof saved?.id !== "string" || !options.valid(saved)) continue;
          // Restored jobs never talk to a chat again: the scope is not kept.
          jobs.push({ ...saved, scope: { ownerId: 0, botId: "", chatId: 0, topicId: null },
            ...(ended(saved.stage) ? {} : { stage: "failed" as const, code: options.interruptedCode, etaSeconds: null, finishedAt: iso() }) });
        }
      } catch { /* First start. */ }
      await persist();
    },
    /** Queues `work`; it runs after every earlier job. Never rejects. */
    add(fields: Fields, scope: Scope, work: (job: Job) => Promise<void>): Job {
      const job: Job = { ...fields, id: randomUUID().slice(0, 8), scope, stage: "queued", percent: 0, etaSeconds: null,
        createdAt: iso(), updatedAt: iso() };
      jobs.unshift(job);
      jobs.splice(KEEP);
      void persist();
      tail = tail.then(() => work(job)).catch(() => undefined);
      return job;
    },
    active(matches: (job: View) => boolean): Job | undefined {
      return jobs.find((job) => !ended(job.stage) && matches(job));
    },
    stage(job: Job, stage: Stage): void {
      job.stage = stage;
      job.percent = 0;
      job.etaSeconds = null;
      job.updatedAt = iso();
      stageStarted.set(job.id, now());
      void persist();
    },
    progress(job: Job, percent: number): void {
      const value = Math.max(0, Math.min(100, Math.floor(percent)));
      if (value === job.percent) return;
      job.percent = value;
      const elapsed = (now() - (stageStarted.get(job.id) ?? now())) / 1000;
      job.etaSeconds = value >= 3 && value < 100 ? Math.round(elapsed * (100 - value) / value) : null;
      job.updatedAt = iso();
      void persist();
    },
    finish(job: Job, code?: string): void {
      job.stage = code ? "failed" : "done";
      job.percent = code ? job.percent : 100;
      job.etaSeconds = null;
      job.finishedAt = job.updatedAt = iso();
      if (code) job.code = code;
      stageStarted.delete(job.id);
      void persist();
    },
    list(matches: (job: View) => boolean = () => true): View[] {
      return jobs.filter(matches).map(view);
    },
    /** Waits for the running job and pending writes (the caller aborts the jobs first). */
    async idle(): Promise<void> {
      await tail;
      await writing;
    },
  };
}
