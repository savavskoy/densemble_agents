import type { Scope } from "../domain.js";
import type { DiagnosticSink } from "../ports.js";

/** One agent run as seen by workspace observers; `roots` are canonical (session workspace + linked). */
export interface RunActivity {
  runId: string; scope: Scope; agentId: string; agentName: string;
  /** displayName / ownerName / "a user". */
  requester: string;
  proactive: boolean;
  roots: readonly string[];
  /** Epoch ms when the run asked the gate for its roots (before `open()`), e.g. to tell runs after a wake. */
  startedAt: number;
}
export interface EndedRun extends RunActivity { endedAt: number }

/**
 * Runs hold their roots shared; an exclusive holder (e.g. a sync) owns one root alone. Writer preference per
 * root: once an exclusive waits, new runs on that root wait too. Roots are compared as exact strings.
 */
export interface WorkspaceGate {
  /** Shared hold on every root; waits while an exclusive holds or waits for any of them. */
  enterRun(run: RunActivity, signal: AbortSignal): Promise<void>;
  /** Releases the run's holds and emits `ended`. Idempotent. */
  exitRun(runId: string): void;
  /** Exclusive hold on one root; waits for runs holding it to exit. FIFO among exclusive waiters. Returns the release. */
  exclusive(root: string, signal: AbortSignal): Promise<() => void>;
  /** Runs currently holding `root`. */
  activeRuns(root: string): number;
  onRunEnded(listener: (run: EndedRun) => void): () => void;
}

type RunWaiter = { run: RunActivity; roots: string[]; grant(): void };
type ExclusiveWaiter = { root: string; grant(): void };

export function createWorkspaceGate(diagnostics: DiagnosticSink): WorkspaceGate {
  const runs = new Map<string, { run: RunActivity; roots: string[] }>();
  const shared = new Map<string, number>();
  const held = new Set<string>();
  const runWaiters: RunWaiter[] = [];
  const exclusiveWaiters: ExclusiveWaiter[] = [];
  const listeners = new Set<(run: EndedRun) => void>();

  const sharedCount = (root: string) => shared.get(root) ?? 0;
  const blocksRuns = (root: string) => held.has(root) || exclusiveWaiters.some((waiter) => waiter.root === root);
  function admitRun(waiter: RunWaiter): void {
    runs.set(waiter.run.runId, { run: waiter.run, roots: waiter.roots });
    for (const root of waiter.roots) shared.set(root, sharedCount(root) + 1);
  }
  /** Grants whatever can proceed: exclusive waiters first (FIFO per root), then runs. */
  function settle(): void {
    for (const waiter of [...exclusiveWaiters]) {
      const first = exclusiveWaiters.find((entry) => entry.root === waiter.root);
      if (first !== waiter || held.has(waiter.root) || sharedCount(waiter.root) > 0) continue;
      exclusiveWaiters.splice(exclusiveWaiters.indexOf(waiter), 1);
      held.add(waiter.root);
      waiter.grant();
    }
    for (const waiter of [...runWaiters]) {
      if (waiter.roots.some(blocksRuns)) continue;
      runWaiters.splice(runWaiters.indexOf(waiter), 1);
      admitRun(waiter);
      waiter.grant();
    }
  }
  /** Queues `entry` until granted; an abort removes it and rejects with the signal's reason. */
  function wait<T extends { grant(): void }>(queue: T[], signal: AbortSignal, make: (grant: () => void) => T): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = queue.indexOf(entry);
        if (index < 0) return;
        queue.splice(index, 1);
        reject(signal.reason);
        settle();
      };
      const entry = make(() => { signal.removeEventListener("abort", onAbort); resolve(); });
      queue.push(entry);
      signal.addEventListener("abort", onAbort, { once: true });
      settle();
    });
  }
  function emit(run: EndedRun): void {
    for (const listener of [...listeners]) {
      try {
        const result: unknown = listener(run);
        if (result instanceof Promise) result.catch(() => diagnostics.record("WORKSPACE_LISTENER_FAILED"));
      } catch { diagnostics.record("WORKSPACE_LISTENER_FAILED"); }
    }
  }

  return {
    async enterRun(run, signal) {
      signal.throwIfAborted();
      if (runs.has(run.runId) || runWaiters.some((waiter) => waiter.run.runId === run.runId)) return;
      const roots = [...new Set(run.roots)];
      await wait(runWaiters, signal, (grant) => ({ run, roots, grant }));
    },
    exitRun(runId) {
      const entry = runs.get(runId);
      if (!entry) return;
      runs.delete(runId);
      for (const root of entry.roots) {
        const count = sharedCount(root) - 1;
        if (count > 0) shared.set(root, count); else shared.delete(root);
      }
      settle();
      emit({ ...entry.run, endedAt: Date.now() });
    },
    async exclusive(root, signal) {
      signal.throwIfAborted();
      await wait(exclusiveWaiters, signal, (grant) => ({ root, grant }));
      let released = false;
      return () => {
        if (released) return;
        released = true;
        held.delete(root);
        settle();
      };
    },
    activeRuns(root) { return sharedCount(root); },
    onRunEnded(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
