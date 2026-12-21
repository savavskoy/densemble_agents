import { randomUUID } from "node:crypto";
import type { ModuleJob, ModuleSchedule } from "../../core-api.js";
import { SocialError } from "../model/reasons.js";

const PREFIX = "io:";

/** Network waits use the core clock; handlers launch concurrently so a wait cannot block its own wakeup. */
export class ScheduledOperations {
  readonly schedule: ModuleSchedule;
  private readonly core: ModuleSchedule;
  private readonly report: (code: string) => void;
  private readonly now: () => number;
  private readonly waiters = new Map<string, { due(): void; stop(): void }>();
  private readonly running = new Set<Promise<void>>();
  private stopped = false;

  constructor(core: ModuleSchedule, report: (code: string) => void, now: () => number = Date.now) {
    this.core = core;
    this.report = report;
    this.now = now;
    // An interrupted publication becomes outcome_unknown; its in-process waits cannot be resumed.
    for (const job of core.list()) if (job.key.startsWith(PREFIX)) core.cancel(job.key);
    this.schedule = {
      at: (key, at, payload) => core.at(key, at, payload),
      cancel: (key) => core.cancel(key),
      list: () => core.list().filter((job) => !job.key.startsWith(PREFIX)),
      onDue: (handler) => core.onDue((job) => this.dispatch(job, handler)),
      onMissed: (handler) => core.onMissed((job) => this.dispatch(job, handler, true)),
    };
  }

  private dispatch(job: ModuleJob, handler: (job: ModuleJob) => void | Promise<void>, missed = false): void {
    if (this.stopped) return;
    if (job.key.startsWith(PREFIX)) {
      const waiter = this.waiters.get(job.key);
      this.waiters.delete(job.key);
      if (missed) waiter?.stop(); else waiter?.due();
      return;
    }
    void this.run(() => handler(job)).catch(() => this.report("SOCIAL_JOB_FAILED"));
  }

  run<T>(work: () => T | Promise<T>): Promise<T> {
    if (this.stopped) return Promise.reject(new SocialError("SOCIAL_INTERRUPTED"));
    const task = Promise.resolve().then(work);
    const settled = task.then(() => undefined, () => undefined);
    this.running.add(settled);
    void settled.then(() => this.running.delete(settled));
    return task;
  }

  waitUntil = (at: number): Promise<void> => {
    if (this.stopped) return Promise.reject(new SocialError("SOCIAL_INTERRUPTED"));
    if (!Number.isFinite(at)) return Promise.reject(new SocialError("SOCIAL_TIME_INVALID"));
    return new Promise<void>((resolve, reject) => {
      const key = `${PREFIX}${randomUUID()}`;
      this.waiters.set(key, { due: resolve, stop: () => reject(new SocialError("SOCIAL_INTERRUPTED")) });
      try { this.core.at(key, at, { kind: "network-wait" }); }
      catch {
        this.waiters.delete(key);
        reject(new SocialError("SOCIAL_STORAGE_FAILED"));
      }
    });
  };

  deadline = (ms: number): { signal: AbortSignal; cancel(): void } => {
    const controller = new AbortController();
    const key = `${PREFIX}${randomUUID()}`;
    if (this.stopped) controller.abort();
    else {
      const abort = () => controller.abort();
      this.waiters.set(key, { due: abort, stop: abort });
      try { this.core.at(key, this.now() + ms, { kind: "network-deadline" }); }
      catch {
        this.waiters.delete(key);
        controller.abort();
        this.report("SOCIAL_STORAGE_FAILED");
      }
    }
    return { signal: controller.signal, cancel: () => {
      if (!this.waiters.delete(key)) return;
      try { this.core.cancel(key); } catch { this.report("SOCIAL_STORAGE_FAILED"); }
    } };
  };

  async stop(): Promise<void> {
    this.stopped = true;
    for (const [key, waiter] of this.waiters) {
      waiter.stop();
      try { this.core.cancel(key); } catch { this.report("SOCIAL_STORAGE_FAILED"); }
    }
    this.waiters.clear();
    await Promise.all(this.running);
  }
}
