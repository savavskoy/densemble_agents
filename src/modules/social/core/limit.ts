export const TIMED_OUT = Symbol("timed out");
export type Deadline = (ms: number) => { signal: AbortSignal; cancel(): void };

/** Bounds network work using the core scheduler's deadline; late answers remain observed. */
export async function limited<T>(promise: Promise<T>, ms: number, deadline: Deadline): Promise<T | typeof TIMED_OUT> {
  const timer = deadline(ms);
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([promise, new Promise<typeof TIMED_OUT>((resolveTimeout) => {
      onAbort = () => resolveTimeout(TIMED_OUT);
      timer.signal.addEventListener("abort", onAbort, { once: true });
      if (timer.signal.aborted) onAbort();
    })]);
  } finally {
    if (onAbort !== undefined) timer.signal.removeEventListener("abort", onAbort);
    timer.cancel();
  }
}
