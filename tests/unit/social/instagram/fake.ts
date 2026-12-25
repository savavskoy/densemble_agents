import type { FetchLike } from "../../../../src/modules/social/connectors/instagram/api.js";

export interface Call { method: string; path: string; params: URLSearchParams; authorization: string | undefined; url: string }
export type Handler = (call: Call) => Response | undefined | Promise<Response | undefined>;

export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Scriptable offline Instagram (graph.instagram.com): `handlers` are tried first, then a default happy path. */
export class FakeInstagram {
  readonly calls: Call[] = [];
  handlers: Handler[] = [];
  statusSequence: Record<string, string[]> = {};
  me: Record<string, unknown> = { user_id: "u1", account_type: "BUSINESS", followers_count: 42 };
  private counter = 0;
  published = 0;
  comments = 0;

  fetch: FetchLike = async (url, init) => {
    const parsed = new URL(url);
    const method = init?.method ?? "GET";
    const params = new URLSearchParams(method === "GET" ? parsed.search : String(init?.body ?? ""));
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const call: Call = { method, path: parsed.pathname.replace(/^\/v27\.0/, ""), params, authorization: headers["authorization"], url };
    this.calls.push(call);
    for (const handler of this.handlers) { const response = await handler(call); if (response !== undefined) return response; }
    return this.defaults(call);
  };

  private defaults(call: Call): Response {
    const { method, path, params } = call;
    if (path === "/me") {
      const fields = (params.get("fields") ?? "").split(",");
      return json(Object.fromEntries(Object.entries(this.me).filter(([key]) => fields.includes(key))));
    }
    if (method === "POST" && path.endsWith("/media_publish")) { this.published += 1; return json({ id: `post${this.published}` }); }
    if (method === "POST" && path.endsWith("/comments")) { this.comments += 1; return json({ id: `cm${this.comments}` }); }
    if (method === "POST" && path.endsWith("/media")) { this.counter += 1; return json({ id: `c${this.counter}` }); }
    if (path === "/refresh_access_token") return json({ access_token: "NEWTOKEN", token_type: "bearer", expires_in: 5_184_000 });
    if (path.endsWith("/content_publishing_limit")) return json({ data: [{ quota_usage: 1, config: { quota_total: 50, quota_duration: 86400 } }] });
    if (path === "/u1/insights") return json({ data: [{ name: "reach", period: "day", total_value: { value: 7 } }] });
    if (path.endsWith("/insights")) return json({ data: params.get("metric")!.split(",").map((name, i) => ({ name, period: "lifetime", values: [{ value: i + 1 }] })) });
    if (path.endsWith("/media")) return json({ data: [] });
    const container = /^\/(c\d+)$/.exec(path);
    if (container !== null && params.get("fields")?.includes("status_code") === true) {
      const queue = this.statusSequence[container[1]!];
      return json({ status_code: queue !== undefined && queue.length > 0 ? queue.shift() : "FINISHED", status: "x" });
    }
    if (/^\/post\d+$/.test(path)) return json({ permalink: `https://www.instagram.com/p/${path.slice(1)}/` });
    return json({ error: { code: 100 } }, 400);
  }
}
