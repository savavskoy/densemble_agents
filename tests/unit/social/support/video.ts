import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import type { FetchLike } from "../../../../src/modules/social/connectors/threads/api.js";
import type { PublishablePost } from "../../../../src/modules/social/model/types.js";

const dir = mkdtempSync(join(tmpdir(), "social-video-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

export function videoPost(content: string, extra: Partial<PublishablePost> = {}, durationSeconds = 44): PublishablePost {
  const path = join(dir, `${Math.random().toString(36).slice(2)}.mp4`);
  writeFileSync(path, content);
  return { text: "Опис", formats: [], links: [], media: [{ kind: "video", path, mimeType: "video/mp4", bytes: Buffer.byteLength(content), durationSeconds }], ...extra };
}

export interface Seen { method: string; url: string; headers: Record<string, string>; body: string }
export type Reply = Response | "drop";

/** Records each request with its body read from the stream, then answers; "drop" is a lost connection. */
export function recorder(answer: (seen: Seen, calls: Seen[]) => Reply): { fetch: FetchLike; calls: Seen[] } {
  const calls: Seen[] = [];
  const fetch: FetchLike = async (url, init) => {
    const body = init?.body === undefined || init.body === null ? "" : await new Response(init.body).text();
    const seen = { method: init?.method ?? "GET", url, headers: init?.headers as Record<string, string>, body };
    calls.push(seen);
    const reply = answer(seen, calls);
    if (reply === "drop") throw new TypeError("connection lost");
    return reply;
  };
  return { fetch, calls };
}
export const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(body), { status, headers });
