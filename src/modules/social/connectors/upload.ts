import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import type { FetchLike } from "./threads/api.js";

export type RequestDeadline = (timeoutMs: number) => { signal: AbortSignal; cancel(): void };

/**
 * PUTs bytes `start`..`end` (inclusive) of a file from disk, never read whole into memory. Redirects are not followed:
 * YouTube answers an unfinished upload with 308, which must reach the caller. Undefined when no answer came.
 */
export async function putRange(options: {
  fetch: FetchLike; url: string; path: string; start: number; end: number; headers: Record<string, string>;
  timeoutMs: number; deadline: RequestDeadline;
}): Promise<{ status: number; headers: Headers; text: string } | undefined> {
  const deadline = options.deadline(options.timeoutMs);
  const file = createReadStream(options.path, { start: options.start, end: options.end });
  file.on("error", () => undefined); // surfaces through the request
  try {
    const init: RequestInit & { duplex: "half" } = {
      method: "PUT", redirect: "manual", signal: deadline.signal, duplex: "half", body: Readable.toWeb(file) as unknown as NonNullable<RequestInit["body"]>,
      headers: { ...options.headers, "content-length": String(options.end - options.start + 1) },
    };
    const response = await options.fetch(options.url, init);
    return { status: response.status, headers: response.headers, text: await response.text() };
  } catch { return undefined; }
  finally { file.destroy(); deadline.cancel(); }
}

/** Used when no core scheduler is given (setup, standalone use). */
export const plainDeadline: RequestDeadline = (ms) => ({ signal: AbortSignal.timeout(ms), cancel() {} });
