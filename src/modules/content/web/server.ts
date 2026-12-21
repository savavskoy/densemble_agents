import { createHmac, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, rm, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { z } from "zod";
import type { Board } from "../core/board.js";
import { exportSpace } from "../core/export.js";
import type { FileStore } from "../core/files.js";
import type { Publisher } from "../core/publisher.js";
import type { Views } from "../core/views.js";
import type { Db } from "../db/db.js";
import { ContentError, describe } from "../model/reasons.js";
import type { Actor, Idea, Person, Post, Space } from "../model/types.js";
import type { ConversationModels, SetModelResult } from "../../core-api.js";
import { pickModel } from "../core/chat.js";

const COOKIE = "content_session";
const JSON_LIMIT = 1_000_000;

const STATUS: Readonly<Record<string, number>> = {
  CONTENT_DENIED: 403, CONTENT_ROLE_REQUIRED: 403, CONTENT_OWNER_WORD_REQUIRED: 403, CONTENT_NOT_FOUND: 404, CONTENT_SPACE_UNKNOWN: 404,
  CONTENT_ELEPHANT_UNKNOWN: 404,
  CONTENT_CONFLICT: 409, CONTENT_EMPTY_POST: 409, CONTENT_MISSING_MATERIALS: 409, CONTENT_WRONG_COLUMN: 409, CONTENT_FILE_TOO_LARGE: 413,
};

const time = z.union([z.number(), z.string().trim().min(10).max(40)]).transform((value, ctx) => {
  const at = typeof value === "number" ? value
    : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(value) ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(at)) { ctx.addIssue({ code: "custom", message: "time" }); return z.NEVER; }
  return at;
});
const text = (max: number) => z.string().max(max);
const schemas = {
  idea: z.object({ space: z.string().max(40), title: text(300).min(1), body: text(20_000).optional(),
    elephants: z.array(z.string().max(40)).max(50).optional() }).strict(),
  ideaElephants: z.object({ elephants: z.array(z.string().max(40)).max(50) }).strict(),
  direction: z.object({ name: text(80) }).strict(),
  directionUpdate: z.object({ name: text(80).optional(), color: z.string().max(20).optional(), position: z.number().int().min(0).max(1_000).optional() }).strict(),
  elephant: z.object({ name: text(80), direction: z.string().max(40).nullable().optional() }).strict(),
  elephantUpdate: z.object({ name: text(80).optional(), direction: z.string().max(40).nullable().optional(),
    state: z.enum(["favourite", "active", "archived"]).optional(), favourite: z.number().int().min(0).max(10_000).optional() }).strict(),
  ideaUpdate: z.object({ title: text(300).min(1).optional(), body: text(20_000).optional(), state: z.enum(["open", "set_aside"]).optional() }).strict(),
  item: z.object({ description: text(500).min(1), expects: z.enum(["video", "photo", "audio", "file"]).optional(),
    assignee: z.string().email().optional(), postId: z.string().max(40).optional(), slot: z.number().int().min(0).max(20).optional() }).strict(),
  itemUpdate: z.object({ done: z.boolean().optional(), remove: z.literal(true).optional() }).strict(),
  version: z.object({
    texts: z.record(z.string().max(32), text(100_000)).optional(), on: z.record(z.string().max(32), z.boolean()).optional(),
    textOnly: z.record(z.string().max(32), z.boolean()).optional(),
    firstComments: z.record(z.string().max(32), text(10_000)).optional(),
    media: z.array(z.object({ materialId: z.string().max(40), alt: text(1_000).optional() }).strict()).max(20).optional(),
    title: text(200).min(1).optional(), expectedVersion: z.number().int().min(1),
  }).strict(),
  title: z.object({ title: z.string().trim().min(1).max(200) }).strict(),
  commentAdded: z.object({ account: z.string().max(32), added: z.boolean().optional() }).strict(),
  start: z.object({ idea: z.string().max(40).optional(), space: z.string().max(40).optional(), title: z.string().trim().max(200).optional(),
    accounts: z.array(z.string().max(32)).min(1).max(20), column: z.enum(["drafts", "work"]) }).strict(),
  action: z.object({
    action: z.enum(["work", "drafts", "ready", "approve", "send_back", "back", "schedule", "unschedule", "published", "delete"]),
    version: z.number().int().min(1).optional(), force: z.boolean().optional(), comment: text(5_000).optional(),
    at: time.optional(), url: z.string().url().max(2_000).optional(), account: z.string().max(32).optional(),
  }).strict(),
  comment: z.object({ text: text(5_000).min(1), forAgent: z.boolean(), screen: z.object({
    network: z.string().max(32).optional(), unsaved: z.record(z.string().max(32), text(100_000)).optional(),
    review: z.object({ position: z.number().int().min(1), total: z.number().int().min(1) }).strict().optional(),
  }).strict().optional() }).strict(),
  ask: z.object({ text: text(5_000).min(1).optional() }).strict(),
  model: z.object({ model: z.string().trim().min(1).max(200) }).strict(),
  space: z.object({ name: text(80).min(1), kind: z.enum(["simple", "team"]) }).strict(),
  spaceUpdate: z.object({ name: text(80).min(1).optional() }).strict(),
  member: z.object({ email: z.string().email(), name: text(80).optional(), approver: z.boolean().optional(), remove: z.literal(true).optional() }).strict(),
  agent: z.object({ agentId: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/), remove: z.literal(true).optional() }).strict(),
  account: z.object({ account: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/), label: text(80).optional(), network: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).optional(),
    remove: z.literal(true).optional() }).strict(),
  commands: z.object({ network: z.string().max(32).optional(), commands: z.array(text(80)).max(12) }).strict(),
};

class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export interface WebOptions {
  host: string;
  port: number;
  /** The visitor of a local board (the owner). */
  owner: Actor;
  key: string;
  db: Db;
  board: Board;
  views: Views;
  files: FileStore;
  publisher: Publisher;
  uiPath: string;
  record(code: string): void;
  /** Asks the space's agent to write drafts from an idea; the answer lands with the idea. */
  askIdea?(space: Space, idea: Idea, author: Person, text: string): void;
  /** The model of a post's conversation with its agent (FR-029); absent: the board shows no model. */
  postModel?(space: Space, post: Post): Promise<ConversationModels & { agentId?: string }>;
  setPostModel?(space: Space, post: Post, model: string): Promise<SetModelResult>;
  /** `/stop` in a post's chat: stops the agent's answer; false when it was not answering. */
  stopPost?(postId: string): boolean;
}

/** The board's web page and JSON API (docs/http-api.md), on a local address. */
export class WebServer {
  private server: Server | undefined;
  private ui: string | undefined;

  private readonly options: WebOptions;

  constructor(options: WebOptions) {
    this.options = options;
  }

  get origin(): string { return `http://${this.options.host}:${this.options.port}`; }

  link(): string { return `${this.origin}/?key=${this.options.key}`; }

  async start(): Promise<void> {
    this.ui = await readFile(this.options.uiPath, "utf8");
    const server = createServer((request, response) => { void this.handle(request, response); });
    server.requestTimeout = 0;
    await new Promise<void>((resolve, reject) => {
      server.once("error", (error: NodeJS.ErrnoException) => reject(new ContentError(error.code === "EADDRINUSE" ? "CONTENT_PORT_BUSY" : "CONTENT_STORAGE_FAILED")));
      server.listen(this.options.port, this.options.host, () => resolve());
    });
    this.server = server;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (server === undefined) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private allowedHosts(): Set<string> {
    const { host, port } = this.options;
    const hosts = new Set([`${host}:${port}`]);
    if (host === "127.0.0.1" || host === "localhost") { hosts.add(`127.0.0.1:${port}`); hosts.add(`localhost:${port}`); }
    return hosts;
  }

  private session(request: IncomingMessage): Actor | undefined {
    const cookie = request.headers.cookie ?? "";
    const match = new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]+)`).exec(cookie);
    return match !== null && this.same(match[1] as string, this.token()) ? this.options.owner : undefined;
  }

  /** The session cookie is derived from the key, so it survives restarts and dies with a new key. */
  private token(): string {
    return createHmac("sha256", this.options.key).update("content-session").digest("base64url");
  }

  private same(given: string, expected: string): boolean {
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private keyMatches(given: string): boolean {
    return this.same(given, this.options.key);
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      if (!this.allowedHosts().has(request.headers.host ?? "")) throw new HttpError(421, "CONTENT_DENIED");
      const url = new URL(request.url ?? "/", this.origin);
      if (request.method === "GET" && url.pathname === "/" && url.searchParams.has("key")) {
        if (!this.keyMatches(url.searchParams.get("key") ?? "")) throw new HttpError(401, "CONTENT_DENIED");
        const token = this.token();
        response.writeHead(303, { location: "/", "set-cookie": `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000` });
        response.end();
        return;
      }
      if (request.method === "GET" && url.pathname === "/") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...SECURITY_HEADERS });
        response.end(this.ui);
        return;
      }
      const actor = this.session(request);
      if (actor === undefined) throw new HttpError(401, "CONTENT_DENIED");
      if (request.method === "POST" && request.headers.origin !== this.origin && !this.allowedOrigin(request.headers.origin)) throw new HttpError(403, "CONTENT_DENIED");
      await this.route(request, response, url, actor);
    } catch (caught) {
      this.fail(response, caught);
    }
  }

  /**
   * Chat commands, as in Telegram (FR-029, FR-030): `/stop` stops the agent's answer; `/model` shows the model and the
   * ones offered, `/model <name>` switches it (owner only). Commands are not comments: nothing is kept in the chat.
   */
  private async command(actor: Actor, postId: string, name: string, argument: string): Promise<string> {
    const { board } = this.options;
    const current = (await board.post(actor, postId)).post;
    if (name === "stop") return this.options.stopPost?.(current.id) ? "Агента зупинено." : "Агент зараз нічого не пише.";
    const space = await board.space(current.spaceId);
    const found = await this.options.postModel?.(space, current);
    if (found === undefined || !found.ok) return "Densemble зараз не може показати моделі агента. Спробуйте трохи згодом.";
    const label = (id: string) => found.models.find((model) => model.id === id)?.name ?? id;
    const list = found.models.map((model) => `${model.id === found.current ? "✓" : "•"} ${model.name} (${model.id})`).join("\n");
    if (argument === "") return `Модель: ${label(found.current)}.\nЗмінити: /model <назва>, напр. /model opus\n${list}`;
    if (!board.isOwner(actor)) throw new ContentError("CONTENT_ROLE_REQUIRED");
    const picked = pickModel(argument, found.models);
    if (picked.id === undefined) {
      return picked.matches.length > 1
        ? `«${argument}» підходить кільком моделям: ${picked.matches.map((model) => model.name).join(", ")}. Уточніть.`
        : `Моделі «${argument}» немає.\n${list}`;
    }
    if (picked.id === found.current) return `Агент уже відповідає моделлю ${label(picked.id)}.`;
    const result = await this.options.setPostModel?.(space, current, picked.id);
    if (result === undefined || !result.ok) throw new ContentError("CONTENT_MODEL_UNAVAILABLE", result?.ok === false ? result.code : undefined);
    return `Модель змінено: ${label(picked.id)}. Діє з наступного повідомлення.`;
  }

  /** GET or POST `/api/posts/<id>/model` (FR-029): everyone in the space sees the model; only the owner changes it. */
  private async model(request: IncomingMessage, response: ServerResponse, actor: Actor, postId: string, change: boolean): Promise<void> {
    const { board } = this.options;
    const current = (await board.post(actor, postId)).post;
    const space = await board.space(current.spaceId);
    const canChange = board.isOwner(actor);
    if (change) {
      const input = await this.body(request, schemas.model);
      if (!canChange) throw new ContentError("CONTENT_ROLE_REQUIRED");
      if (this.options.setPostModel === undefined) throw new ContentError("CONTENT_MODEL_UNAVAILABLE");
      const result = await this.options.setPostModel(space, current, input.model);
      if (!result.ok) throw new ContentError(result.code === "MODEL_UNAVAILABLE" ? "CONTENT_MODEL_UNKNOWN" : "CONTENT_MODEL_UNAVAILABLE", result.code);
    }
    const found = await this.options.postModel?.(space, current);
    if (found === undefined || !found.ok) {
      return send(response, 200, { ok: true, available: false, canChange, ...(found && !found.ok ? { reason: found.code } : {}) });
    }
    return send(response, 200, { ok: true, available: true, canChange, agentId: found.agentId, current: found.current, models: found.models });
  }

  private allowedOrigin(origin: string | undefined): boolean {
    return origin !== undefined && [...this.allowedHosts()].some((host) => origin === `http://${host}`);
  }

  private fail(response: ServerResponse, caught: unknown): void {
    let status = 500;
    let code = "CONTENT_STORAGE_FAILED";
    let detail: string | undefined;
    if (caught instanceof HttpError) { status = caught.status; code = caught.code; }
    else if (caught instanceof ContentError) { code = caught.code; detail = caught.detail; status = STATUS[code] ?? 400; }
    else if (caught instanceof z.ZodError) { status = 400; code = "CONTENT_BAD_INPUT"; }
    else this.options.record("CONTENT_HTTP_FAILED");
    if (response.headersSent) { response.destroy(); return; }
    send(response, status, { ok: false, code, message: describe(code), ...(detail === undefined ? {} : { detail }) });
  }

  private async body<T>(request: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
    if (!(request.headers["content-type"] ?? "").startsWith("application/json")) throw new HttpError(415, "CONTENT_BAD_INPUT");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += (chunk as Buffer).length;
      if (size > JSON_LIMIT) throw new HttpError(413, "CONTENT_BAD_INPUT");
      chunks.push(chunk as Buffer);
    }
    let value: unknown;
    try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new HttpError(400, "CONTENT_BAD_INPUT"); }
    return schema.parse(value);
  }

  private async route(request: IncomingMessage, response: ServerResponse, url: URL, actor: Actor): Promise<void> {
    const { board, views } = this.options;
    const parts = url.pathname.split("/").filter((part) => part !== "");
    const get = request.method === "GET";
    const post = request.method === "POST";
    const [root, kind, itemId, sub] = parts;

    if (root === "files" && get && kind !== undefined) return this.file(request, response, actor, kind, url.searchParams.has("download"));
    if (root !== "api") throw new HttpError(404, "CONTENT_NOT_FOUND");

    const spaceParam = url.searchParams.get("space") ?? "";
    if (get && kind === "me") {
      const spaces = await board.spaces(actor);
      const waiting = await board.waiting(actor);
      const me = actor.kind === "person" ? { email: actor.email, name: actor.name } : { email: "", name: actor.agentId };
      return send(response, 200, { ok: true, me, owner: board.isOwner(actor), waiting: waiting.length,
        spaces: await Promise.all(spaces.map(async (space) => views.space(space, (await board.role(space.id, actor)) ?? "member"))) });
    }
    if (get && kind === "board") return send(response, 200, { ok: true, ...(await views.board_(spaceParam, actor)) });
    if (get && kind === "waiting") {
      const items = [];
      for (const item of await board.waiting(actor)) {
        const role = (await board.role(item.space.id, actor)) ?? "member";
        items.push({ ...(await views.card(item.post, item.space, actor, role)), spaceId: item.space.id, spaceName: item.space.name });
      }
      return send(response, 200, { ok: true, items });
    }
    if (get && kind === "set-aside") {
      const { space } = await board.readSpace(spaceParam, actor);
      const ideas = await board.listIdeas(space.id, "set_aside");
      return send(response, 200, { ok: true, ideas: await Promise.all(ideas.map((idea) => views.idea(idea, space))) });
    }
    if (get && kind === "export") {
      if (!board.isOwner(actor)) throw new ContentError("CONTENT_ROLE_REQUIRED");
      await board.readSpace(spaceParam, actor);
      const data = await exportSpace(this.options.db, spaceParam);
      response.writeHead(200, { "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="content-${spaceParam}-${new Date().toISOString().slice(0, 10)}.json"` });
      response.end(`${JSON.stringify(data, null, 2)}\n`);
      return;
    }

    if (kind === "ideas") {
      if (post && itemId === undefined) {
        const input = await this.body(request, schemas.idea);
        const idea = await board.addIdea(actor, { spaceId: input.space, title: input.title, body: input.body, source: "board", elephants: input.elephants });
        return send(response, 200, { ok: true, idea: await views.idea(idea, await board.space(idea.spaceId)) });
      }
      if (itemId === undefined) throw new HttpError(404, "CONTENT_NOT_FOUND");
      if (get && sub === undefined) {
        const found = await board.idea(actor, itemId);
        const space = await board.space(found.idea.spaceId);
        const role = (await board.role(space.id, actor)) ?? "member";
        return send(response, 200, { ok: true, idea: await views.idea(found.idea, space), checklist: found.checklist,
          materials: found.materials.map((material) => views.material(material, space)),
          posts: await Promise.all(found.posts.map((item) => views.card(item, space, actor, role, found.idea.title))), space: views.space(space, role),
          comments: found.comments.map((comment) => ({ id: comment.id, author: comment.author, authorName: views.nameOf(comment.author, space),
            text: comment.text, createdAt: comment.createdAt })) });
      }
      if (post && sub === undefined) {
        const input = await this.body(request, schemas.ideaUpdate);
        const idea = await board.updateIdea(actor, itemId, input);
        return send(response, 200, { ok: true, idea: await views.idea(idea, await board.space(idea.spaceId)) });
      }
      if (post && sub === "elephants") {
        await board.setIdeaElephants(actor, itemId, (await this.body(request, schemas.ideaElephants)).elephants);
        const found = await board.idea(actor, itemId);
        return send(response, 200, { ok: true, idea: await views.idea(found.idea, await board.space(found.idea.spaceId)) });
      }
      if (post && sub === "delete") {
        const files = await board.deleteIdea(actor, itemId);
        for (const file of files) await this.options.files.remove(file).catch(() => undefined);
        return send(response, 200, { ok: true, deleted: true });
      }
      if (post && sub === "ask") {
        const input = await this.body(request, schemas.ask);
        if (actor.kind !== "person") throw new ContentError("CONTENT_ROLE_REQUIRED");
        const person = actor;
        const found = await board.idea(person, itemId);
        this.options.askIdea?.(await board.space(found.idea.spaceId), found.idea, person, input.text ?? "Зроби чернетки з цієї ідеї.");
        return send(response, 200, { ok: true, idea: await views.idea(found.idea, await board.space(found.idea.spaceId)) });
      }
      if (post && sub === "checklist") {
        const input = await this.body(request, schemas.item);
        return send(response, 200, { ok: true, item: await board.addChecklistItem(actor, itemId, input) });
      }
    }
    if (kind === "checklist" && post && itemId !== undefined) {
      await board.updateChecklistItem(actor, itemId, await this.body(request, schemas.itemUpdate));
      return send(response, 200, { ok: true });
    }
    if (kind === "upload" && post) return this.upload(request, response, url, actor);

    if (kind === "posts" && post && itemId === undefined) {
      const input = await this.body(request, schemas.start);
      const started = await board.startPost(actor, { ideaId: input.idea, spaceId: input.space, title: input.title, accounts: input.accounts, column: input.column });
      return send(response, 200, { ok: true, ...(await this.postView(started.id, actor)) });
    }
    if (kind === "posts" && itemId !== undefined) {
      if (get && sub === undefined) return send(response, 200, { ok: true, ...(await this.postView(itemId, actor)) });
      if (post && sub === "version") {
        const input = await this.body(request, schemas.version);
        await board.writeVersion(actor, itemId, { texts: input.texts, on: input.on, textOnly: input.textOnly, firstComments: input.firstComments, title: input.title,
          expectedVersion: input.expectedVersion,
          media: input.media?.map((ref) => ({ materialId: ref.materialId, ...(ref.alt === undefined ? {} : { alt: ref.alt }) })) });
        return send(response, 200, { ok: true, ...(await this.postView(itemId, actor)) });
      }
      if (post && sub === "comment-added") {
        const input = await this.body(request, schemas.commentAdded);
        await board.markComment(actor, itemId, input.account, input.added ?? true);
        return send(response, 200, { ok: true, ...(await this.postView(itemId, actor)) });
      }
      if (post && sub === "title") {
        await board.renamePost(actor, itemId, (await this.body(request, schemas.title)).title);
        return send(response, 200, { ok: true, ...(await this.postView(itemId, actor)) });
      }
      if (sub === "model" && (get || post)) return this.model(request, response, actor, itemId, post);
      if (post && sub === "comments") {
        const input = await this.body(request, schemas.comment);
        const command = input.forAgent ? /^\/(stop|model)(?:@\S+)?(?:\s+([\s\S]*))?$/i.exec(input.text.trim()) : null;
        if (command) {
          const notice = await this.command(actor, itemId, command[1]!.toLowerCase(), (command[2] ?? "").trim());
          return send(response, 200, { ok: true, ...(await this.postView(itemId, actor)), notice });
        }
        await board.addComment(actor, itemId, input.text, input.forAgent, input.screen);
        return send(response, 200, { ok: true, ...(await this.postView(itemId, actor)) });
      }
      if (post && sub === "action") {
        const input = await this.body(request, schemas.action);
        switch (input.action) {
          case "work": await board.takeIntoWork(actor, itemId); break;
          case "drafts": await board.backToDrafts(actor, itemId); break;
          case "ready": await board.submit(actor, itemId, input.force ?? false); break;
          case "approve":
            if (input.version === undefined) throw new HttpError(400, "CONTENT_BAD_INPUT");
            await board.approve(actor, itemId, input.version); break;
          case "send_back":
            if (input.comment === undefined || input.comment.trim() === "") throw new HttpError(400, "CONTENT_BAD_INPUT");
            await board.sendBack(actor, itemId, input.comment); break;
          case "schedule":
            if (input.at === undefined) throw new HttpError(400, "CONTENT_BAD_INPUT");
            await board.schedule(actor, itemId, input.at); break;
          case "unschedule": await board.unschedule(actor, itemId); break;
          case "back": await board.returnToWork(actor, itemId); break;
          case "published": await board.markPublished(actor, itemId, input.account, input.url); break;
          case "delete":
            await board.deletePost(actor, itemId);
            return send(response, 200, { ok: true, deleted: true });
        }
        return send(response, 200, { ok: true, ...(await this.postView(itemId, actor)) });
      }
    }

    if (kind === "directions" && post && itemId !== undefined) {
      let spaceId;
      if (sub === undefined) {
        const input = await this.body(request, schemas.directionUpdate);
        spaceId = (await board.updateDirection(actor, itemId, input)).spaceId;
      } else if (sub === "delete") {
        spaceId = (await board.directionSpace(itemId));
        await board.deleteDirection(actor, itemId);
      } else throw new HttpError(404, "CONTENT_NOT_FOUND");
      return send(response, 200, { ok: true, ...views.zoo(await board.zoo(spaceId)) });
    }
    if (kind === "elephants" && post && itemId !== undefined) {
      let spaceId;
      if (sub === undefined) {
        const input = await this.body(request, schemas.elephantUpdate);
        spaceId = (await board.updateElephant(actor, itemId, { name: input.name, directionId: input.direction, state: input.state,
          favourite: input.favourite })).spaceId;
      } else if (sub === "delete") {
        spaceId = (await board.elephantSpace(itemId));
        await board.deleteElephant(actor, itemId);
      } else throw new HttpError(404, "CONTENT_NOT_FOUND");
      return send(response, 200, { ok: true, ...views.zoo(await board.zoo(spaceId)) });
    }
    if (kind === "spaces" && post && itemId !== undefined && sub === "directions") {
      await board.addDirection(actor, itemId, (await this.body(request, schemas.direction)).name);
      return send(response, 200, { ok: true, ...views.zoo(await board.zoo(itemId)) });
    }
    if (kind === "spaces" && post && itemId !== undefined && sub === "elephants") {
      const input = await this.body(request, schemas.elephant);
      const elephant = await board.addElephant(actor, itemId, { name: input.name, directionId: input.direction });
      return send(response, 200, { ok: true, elephant: views.elephant(elephant), ...views.zoo(await board.zoo(itemId)) });
    }
    if (kind === "spaces" && post) {
      if (itemId !== undefined && sub === "commands") {
        const space = await board.setCommands(actor, itemId, await this.body(request, schemas.commands));
        return send(response, 200, { ok: true, space: views.space(space, (await board.role(space.id, actor)) ?? "member") });
      }
      if (itemId === undefined) {
        const input = await this.body(request, schemas.space);
        const space = await board.createSpace(actor, input);
        return send(response, 200, { ok: true, space: views.space(space, "owner") });
      }
      let space;
      if (sub === undefined) space = await board.updateSpace(actor, itemId, await this.body(request, schemas.spaceUpdate));
      else if (sub === "members") {
        const input = await this.body(request, schemas.member);
        space = await board.setMember(actor, itemId, input.email, input.remove === true ? null : input.name, input.approver);
      } else if (sub === "agents") {
        const input = await this.body(request, schemas.agent);
        space = await board.setAgent(actor, itemId, input.agentId, input.remove !== true);
      } else if (sub === "accounts") {
        const input = await this.body(request, schemas.account);
        space = await board.setAccount(actor, itemId, input.account,
          input.remove === true ? null : { label: input.label ?? input.account, network: input.network ?? "manual" });
      } else throw new HttpError(404, "CONTENT_NOT_FOUND");
      return send(response, 200, { ok: true, space: views.space(space, "owner") });
    }
    throw new HttpError(404, "CONTENT_NOT_FOUND");
  }

  private postView(postId: string, actor: Actor) {
    return this.options.views.post(postId, actor);
  }

  private async upload(request: IncomingMessage, response: ServerResponse, url: URL, actor: Actor): Promise<void> {
    const { board, files, views } = this.options;
    const ideaId = url.searchParams.get("idea") ?? "";
    const itemId = url.searchParams.get("item") ?? undefined;
    const name = url.searchParams.get("name") ?? "file";
    const found = await board.idea(actor, ideaId);
    const stored = await files.write(found.idea.spaceId, name, request);
    let material;
    try {
      material = await board.addMaterial(actor, { ideaId, itemId: itemId === "" ? undefined : itemId, ...stored });
    } catch (caught) {
      await rm(files.path(stored.file), { force: true });
      throw caught;
    }
    send(response, 200, { ok: true, material: views.material(material, await board.space(found.idea.spaceId)) });
  }

  private async file(request: IncomingMessage, response: ServerResponse, actor: Actor, materialId: string, download: boolean): Promise<void> {
    const material = await this.options.board.material(actor, materialId);
    const path = this.options.files.path(material.file);
    const size = (await stat(path)).size;
    const headers: Record<string, string> = {
      "content-type": material.mime, "accept-ranges": "bytes", "cache-control": "private, max-age=3600", "x-content-type-options": "nosniff",
      "content-disposition": `${download ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(material.name)}`,
    };
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? "");
    if (range !== null && (range[1] !== "" || range[2] !== "")) {
      const start = range[1] === "" ? Math.max(0, size - Number(range[2])) : Number(range[1]);
      const end = range[1] === "" || range[2] === "" ? size - 1 : Math.min(Number(range[2]), size - 1);
      if (start > end || start >= size) {
        response.writeHead(416, { "content-range": `bytes */${size}` });
        response.end();
        return;
      }
      response.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${size}`, "content-length": String(end - start + 1) });
      createReadStream(path, { start, end }).on("error", () => response.destroy()).pipe(response);
      return;
    }
    response.writeHead(200, { ...headers, "content-length": String(size) });
    createReadStream(path).on("error", () => response.destroy()).pipe(response);
  }
}

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; media-src 'self' blob:; frame-src 'self'; connect-src 'self'",
};

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}
