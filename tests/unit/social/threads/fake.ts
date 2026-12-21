import type { FetchLike } from "../../../../src/modules/social/connectors/threads/api.js";

export interface Call { method: string; path: string; params: URLSearchParams }
export type Handler = (call: Call) => Response | undefined | Promise<Response | undefined>;

export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Scriptable offline Threads: `handlers` are tried first, then a default happy path. */
export class FakeThreads {
  readonly calls: Call[] = [];
  handlers: Handler[] = [];
  statusSequence: Record<string, string[]> = {};
  private counter = 0;
  published = 0;

  fetch: FetchLike = async (url, init) => {
    const parsed = new URL(url);
    const method = init?.method ?? "GET";
    const params = new URLSearchParams(method === "GET" ? parsed.search : String(init?.body ?? ""));
    const call: Call = { method, path: parsed.pathname.replace(/^\/v1\.0/, ""), params };
    this.calls.push(call);
    for (const handler of this.handlers) { const response = await handler(call); if (response !== undefined) return response; }
    return this.defaults(call);
  };

  private defaults(call: Call): Response {
    const { method, path, params } = call;
    if (path === "/me") return json({ id: "u1" });
    if (method === "POST" && path.endsWith("/threads_publish")) { this.published += 1; return json({ id: `post${this.published}` }); }
    if (method === "POST" && path.endsWith("/threads")) { this.counter += 1; return json({ id: `c${this.counter}` }); }
    if (path === "/refresh_access_token") return json({ access_token: "NEWTOKEN", token_type: "bearer", expires_in: 5_184_000 });
    if (path.endsWith("/threads_publishing_limit")) return json({ data: [{ quota_usage: 1, config: { quota_total: 250, quota_duration: 86400 } }] });
    if (path.endsWith("/threads_insights")) return json({ data: [{ name: "followers_count", total_value: { value: 42 } }] });
    if (path.endsWith("/insights")) return json({ data: params.get("metric")!.split(",").map((name, i) => ({ name, period: "lifetime", values: [{ value: i + 1 }] })) });
    if (path.endsWith("/threads")) return json({ data: [] });
    const container = /^\/(c\d+)$/.exec(path);
    if (container !== null && params.has("fields") && params.get("fields")!.includes("status")) {
      const queue = this.statusSequence[container[1]!];
      return json({ status: queue !== undefined && queue.length > 0 ? queue.shift() : "FINISHED" });
    }
    if (/^\/post\d+$/.test(path)) return json({ permalink: `https://threads.example/${path.slice(1)}` });
    return json({ error: { code: 100 } }, 400);
  }
}
