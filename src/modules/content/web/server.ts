import { createHmac, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, rm, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { z } from "zod";
import type { Board, VideoShape } from "../core/board.js";
import { exportSpace } from "../core/export.js";
import type { FileStore } from "../core/files.js";
import type { Publisher } from "../core/publisher.js";
import type { Storage } from "../core/storage.js";
import type { Voices } from "../core/voice.js";
import { withActivity, type Views } from "../core/views.js";
import type { Db } from "../db/db.js";
import { ContentError, describe } from "../model/reasons.js";
import type { Actor, Idea, Person, Post, Space } from "../model/types.js";
import type { ConversationModels, SetModelResult } from "../../core-api.js";
import { pickModel, type BoardChat } from "../core/chat.js";
import { backTo, type GoogleSignIn, sessionCookieValue, sessionPerson } from "./google.js";

const COOKIE = "content_session";
/** One flow cookie per sign-in in progress, named by its `state`, so two tabs signing in at once do not break each other. */
const FLOW_COOKIE = "content_signin_";
const JSON_LIMIT = 1_000_000;
/** A voice message in base64: ten minutes even from a browser that ignores the page's bitrate. */
const VOICE_LIMIT = 20_000_000;

const STATUS: Readonly<Record<string, number>> = {
  CONTENT_DENIED: 403, CONTENT_ROLE_REQUIRED: 403, CONTENT_OWNER_WORD_REQUIRED: 403, CONTENT_NOT_FOUND: 404, CONTENT_SPACE_UNKNOWN: 404,
  CONTENT_ELEPHANT_UNKNOWN: 404,
  CONTENT_CONFLICT: 409, CONTENT_EMPTY_POST: 409, CONTENT_MISSING_MATERIALS: 409, CONTENT_WRONG_COLUMN: 409, CONTENT_FILE_TOO_LARGE: 413,
  CONTENT_VIDEO_MISSING: 409, CONTENT_TITLE_MISSING: 409, CONTENT_TEXT_TOO_LONG: 409, CONTENT_MATERIAL_IN_USE: 409, CONTENT_REELS_UNAVAILABLE: 503,
  CONTENT_FILE_FREED: 410, CONTENT_FILE_GONE: 410, CONTENT_FILE_NO_SOURCE: 409, CONTENT_FETCH_UNAVAILABLE: 503,
};

const time = z.union([z.number(), z.string().trim().min(10).max(40)]).transform((value, ctx) => {
  const at = typeof value === "number" ? value
    : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(value) ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(at)) { ctx.addIssue({ code: "custom", message: "time" }); return z.NEVER; }
  return at;
});
const text = (max: number) => z.string().max(max);
const postScreen = z.object({
  network: z.string().max(32).optional(), unsaved: z.record(z.string().max(32), text(100_000)).optional(),
  review: z.object({ position: z.number().int().min(1), total: z.number().int().min(1) }).strict().optional(),
  script: text(20_000).optional(), titles: z.record(z.string().max(32), text(1_000)).optional(),
}).strict();
const boardScreen = z.object({ view: z.enum(["board", "mine", "calendar"]).optional(), filter: z.string().max(60).optional() }).strict();
const recording = {
  audio: z.string().min(1).max(VOICE_LIMIT).transform((value) => Buffer.from(value, "base64")),
  duration: z.number().positive().max(100_000), peaks: z.array(z.number().int().min(0).max(100)).max(100),
};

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
  itemUpdate: z.object({ done: z.boolean().optional(), remove: z.literal(true).optional(), description: text(500).min(1).optional() }).strict(),
  script: z.object({ script: text(20_000) }).strict(),
  version: z.object({
    texts: z.record(z.string().max(32), text(100_000)).optional(), on: z.record(z.string().max(32), z.boolean()).optional(),
    textOnly: z.record(z.string().max(32), z.boolean()).optional(),
    firstComments: z.record(z.string().max(32), text(10_000)).optional(),
    titles: z.record(z.string().max(32), text(1_000)).optional(),
    media: z.array(z.object({ materialId: z.string().max(40), alt: text(1_000).optional() }).strict()).max(20).optional(),
    title: text(200).min(1).optional(), expectedVersion: z.number().int().min(1),
  }).strict(),
  title: z.object({ title: z.string().trim().min(1).max(200) }).strict(),
  commentAdded: z.object({ account: z.string().max(32), added: z.boolean().optional() }).strict(),
  start: z.object({ idea: z.string().max(40).optional(), space: z.string().max(40).optional(), title: z.string().trim().max(200).optional(),
    accounts: z.array(z.string().max(32)).min(1).max(20), column: z.enum(["drafts", "work"]), format: z.enum(["post", "vertical"]).optional() }).strict(),
  action: z.object({
    action: z.enum(["work", "drafts", "ready", "approve", "send_back", "back", "schedule", "unschedule", "published", "delete", "remove_network"]),
    version: z.number().int().min(1).optional(), force: z.boolean().optional(), comment: text(5_000).optional(),
    at: time.optional(), url: z.string().url().max(2_000).optional(), account: z.string().max(32).optional(),
  }).strict(),
  comment: z.object({ text: text(5_000).min(1), forAgent: z.boolean(), attachments: z.array(z.string().max(40)).max(20).optional(),
    screen: postScreen.optional() }).strict(),
  postVoice: z.object({ ...recording, screen: postScreen.optional() }).strict(),
  boardVoice: z.object({ ...recording, screen: boardScreen.optional() }).strict(),
  ask: z.object({ text: text(5_000).min(1).optional() }).strict(),
  boardChat: z.object({ text: z.string().trim().max(5_000), attachments: z.array(z.string().max(40)).max(20).optional(),
    screen: boardScreen.optional() }).strict().refine((input) => input.text !== "" || (input.attachments?.length ?? 0) > 0),
  file: z.object({ name: text(200).optional(), source: text(2_000).optional() }).strict(),
  use: z.object({ idea: z.string().max(40) }).strict(),
  keep: z.object({ keep: z.boolean() }).strict(),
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
  /** The visitor of a local board; on a board with sign-in, whoever signs in with this email. */
  owner: Person;
  key: string;
  /** The address people open (behind a reverse proxy); absent: `http://host:port`. */
  publicUrl?: string | undefined;
  /**
   * Google sign-in instead of the keyed link; sessions last `sessionDays` and are signed with `key`, kept apart from
   * the board key that keyed links once carried.
   */
  signIn?: { client: GoogleSignIn; sessionDays: number; key: string } | undefined;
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
  /** Spec 018: cancels a post's variants being rendered (`/stop`, a deleted post); returns how many. */
  cancelEdits?(postId: string): number;
  /** Spec 018: size and length of a stored video, when `reels` can tell. */
  probe?(file: string): Promise<VideoShape | undefined>;
  /** Spec 021: one stored copy per content, removing files nothing uses, freeing and fetching back, «Сховище». */
  storage?: Storage | undefined;
  /** Voice messages in the chats; absent: the page has no microphone. */
  voices?: Pick<Voices, "ready" | "toPost" | "toBoard" | "retry"> | undefined;
  /** Spec 019: a person's chat with the space's agent about the board; absent: the board has no chat. */
  boardChat?: Pick<BoardChat, "ask" | "thinking" | "activity" | "stop" | "newSession" | "model" | "setModel"> | undefined;
}

/** What `/stop` and `/model` act on: a post's chat or a board chat (FR-029, FR-030, spec 019 FR-008). */
interface ChatTarget {
  stop(): string;
  models(): Promise<(ConversationModels & { agentId?: string }) | undefined>;
  setModel(model: string): Promise<SetModelResult | undefined>;
}

/** The board's web page and JSON API (docs/http-api.md): on a local address from a keyed link, or for a team with Google sign-in. */
export class WebServer {
  private server: Server | undefined;
  private ui: string | undefined;

  private readonly options: WebOptions;

  constructor(options: WebOptions) {
    this.options = options;
  }

  get origin(): string { return this.options.publicUrl ?? this.direct; }

  private get direct(): string { return `http://${this.options.host}:${this.options.port}`; }

  /** Where the board opens: the keyed link on a local board; the plain address where people sign in. */
  link(): string { return this.options.signIn === undefined ? `${this.origin}/?key=${this.options.key}` : `${this.origin}/`; }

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
    if (this.options.publicUrl !== undefined) hosts.add(new URL(this.options.publicUrl).host);
    return hosts;
  }

  private session(request: IncomingMessage): Actor | undefined {
    const value = cookieOf(request, this.named(COOKIE));
    if (value === undefined) return undefined;
    if (this.options.signIn === undefined) return this.same(value, this.token()) ? this.options.owner : undefined;
    const person = sessionPerson(this.options.signIn.key, value);
    // The owner keeps the name from the settings; everyone else is known by email and shown by the provider's name.
    return person?.email === this.options.owner.email ? this.options.owner : person;
  }

  private get secure(): boolean { return this.origin.startsWith("https:"); }

  /** On https, `__Host-`: the browser takes the cookie only from this exact host, never from a sibling subdomain. */
  private named(name: string): string { return this.secure ? `__Host-${name}` : name; }

  private cookie(name: string, value: string, maxAge: number, sameSite: "Strict" | "Lax"): string {
    return `${this.named(name)}=${value}; HttpOnly; SameSite=${sameSite}; Path=/; Max-Age=${maxAge}${this.secure ? "; Secure" : ""}`;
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
      if (url.pathname.startsWith("/auth/")) return await this.auth(request, response, url);
      if (request.method === "GET" && url.pathname === "/" && url.searchParams.has("key") && this.options.signIn === undefined) {
        if (!this.keyMatches(url.searchParams.get("key") ?? "")) throw new HttpError(401, "CONTENT_DENIED");
        const token = this.token();
        response.writeHead(303, { location: "/", "set-cookie": this.cookie(COOKIE, token, 31_536_000, "Strict") });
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
      if (request.method === "POST" && !this.allowedOrigin(request.headers.origin)) throw new HttpError(403, "CONTENT_DENIED");
      await this.route(request, response, url, actor);
    } catch (caught) {
      this.fail(response, caught);
    }
  }

  /**
   * Google sign-in (`auth.mode: "google"`): `/auth/login` goes to Google, `/auth/callback` comes back with the person,
   * `POST /auth/logout` forgets them in this browser.
   */
  private async auth(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const signIn = this.options.signIn;
    if (signIn === undefined) throw new HttpError(404, "CONTENT_NOT_FOUND");
    if (request.method === "GET" && url.pathname === "/auth/login") {
      try {
        const { location, flow, state } = signIn.client.begin(backTo(url.searchParams.get("back")));
        // Lax: Google sends the browser back with a cross-site navigation.
        response.writeHead(303, { location, "cache-control": "no-store", "set-cookie": this.cookie(FLOW_COOKIE + state, flow, 600, "Lax") });
        response.end();
      } catch (caught) {
        this.signinFailed(response, caught);
      }
      return;
    }
    if (request.method === "GET" && url.pathname === "/auth/callback") {
      // A state that is not one of ours names no cookie; the flow of a failed attempt simply expires.
      const state = url.searchParams.get("state") ?? "";
      const flow = /^[A-Za-z0-9_-]{16,64}$/.test(state) ? cookieOf(request, this.named(FLOW_COOKIE + state)) : undefined;
      try {
        const { person, back } = await signIn.client.finish(url.searchParams, flow);
        const session = sessionCookieValue(signIn.key, person, signIn.sessionDays);
        response.writeHead(303, { location: back, "cache-control": "no-store",
          "set-cookie": [this.cookie(FLOW_COOKIE + state, "", 0, "Lax"), this.cookie(COOKIE, session, signIn.sessionDays * 86_400, "Strict")] });
        response.end();
      } catch (caught) {
        this.signinFailed(response, caught);
      }
      return;
    }
    if (request.method === "POST" && url.pathname === "/auth/logout") {
      if (!this.allowedOrigin(request.headers.origin)) throw new HttpError(403, "CONTENT_DENIED");
      response.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
        "set-cookie": this.cookie(COOKIE, "", 0, "Strict") });
      response.end(JSON.stringify({ ok: true, login: "/auth/login" }));
      return;
    }
    throw new HttpError(404, "CONTENT_NOT_FOUND");
  }

  /** A person, not a script, sees a failed sign-in: a short page with the cause and a way to try again. */
  private signinFailed(response: ServerResponse, caught: unknown): void {
    const code = caught instanceof ContentError ? caught.code : "CONTENT_SIGNIN_FAILED";
    if (!(caught instanceof ContentError)) this.options.record("CONTENT_HTTP_FAILED");
    this.options.record(code);
    response.writeHead(code === "CONTENT_SIGNIN_UNAVAILABLE" ? 502 : 401, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
      ...SECURITY_HEADERS });
    response.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Вхід на дошку</title>
<div style="font:16px system-ui,sans-serif;max-width:420px;margin:15vh auto;padding:0 16px;text-align:center">
<h2>Не вдалося увійти</h2><p>${escapeHtml(describe(code))}</p><p><a href="/auth/login">Спробувати ще раз</a></p></div>\n`);
  }

  /**
   * Chat commands, as in Telegram (FR-029, FR-030): `/stop` stops the agent's answer; `/model` shows the model and the
   * ones offered, `/model <name>` switches it (owner only). Commands are not comments: nothing is kept in the chat.
   */
  private async command(actor: Actor, target: ChatTarget, name: string, argument: string): Promise<string> {
    const { board } = this.options;
    if (name === "stop") return target.stop();
    const found = await target.models();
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
    const result = await target.setModel(picked.id);
    if (result === undefined || !result.ok) throw new ContentError("CONTENT_MODEL_UNAVAILABLE", result?.ok === false ? result.code : undefined);
    return `Модель змінено: ${label(picked.id)}. Діє з наступного повідомлення.`;
  }

  private async postTarget(actor: Actor, postId: string): Promise<ChatTarget> {
    const { board } = this.options;
    const current = (await board.post(actor, postId)).post;
    const space = await board.space(current.spaceId);
    return {
      stop: () => {
        const stopped = this.options.stopPost?.(current.id) === true;
        const edits = this.options.cancelEdits?.(current.id) ?? 0;
        if (edits > 0) return stopped ? "Агента й монтаж зупинено." : "Монтаж зупинено.";
        return stopped ? "Агента зупинено." : "Агент зараз нічого не пише.";
      },
      models: async () => this.options.postModel?.(space, current),
      setModel: async (model) => this.options.setPostModel?.(space, current, model),
    };
  }

  private async boardTarget(person: Person, spaceId: string): Promise<ChatTarget> {
    const { board } = this.options;
    const chats = this.options.boardChat;
    if (chats === undefined) throw new HttpError(404, "CONTENT_NOT_FOUND");
    const space = await board.space(spaceId);
    const { chat } = await board.boardChat(person, space.id);
    return {
      stop: () => chats.stop(chat.id) ? "Агента зупинено." : "Агент зараз нічого не пише.",
      models: async () => chats.model(space, chat),
      setModel: async (model) => chats.setModel(space, chat, model),
    };
  }

  /** `GET`/`POST /api/board-chat` (spec 019): the person's board chat in a space, its current session only. */
  private async boardChatView(person: Person, spaceId: string, notice?: string): Promise<Record<string, unknown>> {
    const { board, views } = this.options;
    const space = await board.space(spaceId);
    const { chat, messages } = await board.boardChat(person, space.id);
    const voices = await board.voicesOf(messages.map((message) => message.voice));
    const files = new Map((await board.materialsOf(messages.flatMap((message) => message.attachments))).map((material) => [material.id, material]));
    return { ok: true, ...(space.agents[0] === undefined ? {} : { agentId: space.agents[0] }),
      messages: messages.map(({ voice, ...message }) => ({ ...message, authorName: views.nameOf(message.author, space), ...views.voice(voices.get(voice ?? "")),
        attachments: message.attachments.flatMap((materialId) => { const material = files.get(materialId);
          return material === undefined ? [] : [views.material(material, space)]; }) })),
      thinking: this.options.boardChat?.thinking(chat.id) === true, ...withActivity(this.options.boardChat?.activity(chat.id)),
      ...(notice === undefined ? {} : { notice }) };
  }

  /** GET or POST `/api/posts/<id>/model` (FR-029): everyone in the space sees the model; only the owner changes it. */
  private async model(request: IncomingMessage, response: ServerResponse, actor: Actor, target: ChatTarget, change: boolean): Promise<void> {
    const { board } = this.options;
    const canChange = board.isOwner(actor);
    if (change) {
      const input = await this.body(request, schemas.model);
      if (!canChange) throw new ContentError("CONTENT_ROLE_REQUIRED");
      const result = await target.setModel(input.model);
      if (result === undefined) throw new ContentError("CONTENT_MODEL_UNAVAILABLE");
      if (!result.ok) throw new ContentError(result.code === "MODEL_UNAVAILABLE" ? "CONTENT_MODEL_UNKNOWN" : "CONTENT_MODEL_UNAVAILABLE", result.code);
    }
    const found = await target.models();
    if (found === undefined || !found.ok) {
      return send(response, 200, { ok: true, available: false, canChange, ...(found && !found.ok ? { reason: found.code } : {}) });
    }
    return send(response, 200, { ok: true, available: true, canChange, agentId: found.agentId, current: found.current, models: found.models });
  }

  private allowedOrigin(origin: string | undefined): boolean {
    if (origin === undefined) return false;
    if (origin === this.origin) return true;
    // Direct local access over plain http, never `http://` + the public host (it would pass a page served over http there).
    const publicHost = this.options.publicUrl === undefined ? undefined : new URL(this.options.publicUrl).host;
    return [...this.allowedHosts()].some((host) => host !== publicHost && origin === `http://${host}`);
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
    // On a board with sign-in, the page goes to `login` when the session is missing or over.
    const login = status === 401 && this.options.signIn !== undefined ? { login: "/auth/login" } : {};
    send(response, status, { ok: false, code, message: describe(code), ...(detail === undefined ? {} : { detail }), ...login });
  }

  private async body<T>(request: IncomingMessage, schema: z.ZodType<T>, limit = JSON_LIMIT): Promise<T> {
    if (!(request.headers["content-type"] ?? "").startsWith("application/json")) throw new HttpError(415, "CONTENT_BAD_INPUT");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += (chunk as Buffer).length;
      if (size > limit) throw new HttpError(413, "CONTENT_BAD_INPUT");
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
    const [root, kind, itemId, sub, subId, subAction] = parts;

    if (root === "files" && get && kind !== undefined) return this.file(request, response, actor, kind, url.searchParams.has("download"));
    if (root === "voices" && get && kind !== undefined) {
      const voice = await board.voice(actor, kind);
      return this.stream(request, response, this.options.files.path(voice.file), { "content-type": voice.mime });
    }
    if (root !== "api") throw new HttpError(404, "CONTENT_NOT_FOUND");

    const spaceParam = url.searchParams.get("space") ?? "";
    if (get && kind === "me") {
      const spaces = await board.spaces(actor);
      const waiting = await board.waiting(actor);
      const me = actor.kind === "person" ? { email: actor.email, name: actor.name } : { email: "", name: actor.agentId };
      return send(response, 200, { ok: true, me, owner: board.isOwner(actor), ownerName: this.options.owner.name,
        auth: this.options.signIn === undefined ? "local" : "google", voice: await this.options.voices?.ready() ?? false, waiting: waiting.length,
        spaces: await Promise.all(spaces.map(async (space) => views.space(space, (await board.role(space.id, actor)) ?? "member"))) });
    }
    if (kind === "board-chat" && (get || post)) {
      if (actor.kind !== "person") throw new ContentError("CONTENT_ROLE_REQUIRED");
      const chats = this.options.boardChat;
      if (chats === undefined) throw new HttpError(404, "CONTENT_NOT_FOUND");
      if (itemId === "model") return this.model(request, response, actor, await this.boardTarget(actor, spaceParam), post);
      if (itemId === "voice" && post && this.options.voices !== undefined) {
        const { screen, ...recorded } = await this.body(request, schemas.boardVoice, VOICE_LIMIT);
        await this.options.voices.toBoard(actor, spaceParam, recorded, screen);
        return send(response, 200, await this.boardChatView(actor, spaceParam));
      }
      if (itemId !== undefined) throw new HttpError(404, "CONTENT_NOT_FOUND");
      if (get) return send(response, 200, await this.boardChatView(actor, spaceParam));
      const input = await this.body(request, schemas.boardChat);
      const command = (input.attachments?.length ?? 0) > 0 ? null : /^\/(stop|model|new)(?:@\S+)?(?:\s+([\s\S]*))?$/i.exec(input.text.trim());
      if (command?.[1]?.toLowerCase() === "new") {
        const space = await board.space(spaceParam);
        await chats.newSession(space, (await board.boardChat(actor, space.id)).chat);
        return send(response, 200, await this.boardChatView(actor, spaceParam, "Нова розмова. Агент не пам'ятає попередньої."));
      }
      if (command) {
        const notice = await this.command(actor, await this.boardTarget(actor, spaceParam), command[1]!.toLowerCase(), (command[2] ?? "").trim());
        return send(response, 200, await this.boardChatView(actor, spaceParam, notice));
      }
      const space = await board.space(spaceParam);
      const { chat } = await board.boardChat(actor, space.id);
      await chats.ask(space, chat, actor, input.text.trim(), input.screen, input.attachments ?? []);
      return send(response, 200, await this.boardChatView(actor, spaceParam));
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
        const posts = (await board.idea(actor, itemId)).posts;
        const files = await board.deleteIdea(actor, itemId);
        for (const item of posts) this.options.cancelEdits?.(item.id);
        await this.release(files);
        return send(response, 200, { ok: true, deleted: true });
      }
      if (post && sub === "keep") {
        const idea = await board.keepFiles(actor, itemId, (await this.body(request, schemas.keep)).keep);
        return send(response, 200, { ok: true, idea: await views.idea(idea, await board.space(idea.spaceId)) });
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
    if (kind === "materials" && post && itemId !== undefined && sub === "delete") {
      await board.removeMaterial(actor, itemId);
      return send(response, 200, { ok: true, removed: true });
    }
    if (kind === "checklist" && post && itemId !== undefined) {
      await board.updateChecklistItem(actor, itemId, await this.body(request, schemas.itemUpdate));
      return send(response, 200, { ok: true });
    }
    if (kind === "voices" && post && itemId !== undefined && sub === "retry" && this.options.voices !== undefined) {
      await this.options.voices.retry(actor, itemId);
      return send(response, 200, { ok: true });
    }
    if (kind === "upload" && post) return this.upload(request, response, url, actor);
    if (kind === "files" && get && itemId === undefined) {
      const { space } = await board.readSpace(spaceParam, actor);
      const elephant = url.searchParams.get("elephant");
      const list = await board.filesOf(actor, space.id, elephant === null ? { library: true } : { elephantId: elephant });
      return send(response, 200, { ok: true, files: list.map((material) => views.material(material, space)) });
    }
    if (kind === "files" && post && itemId !== undefined) return this.fileAction(request, response, actor, itemId, sub);
    if (kind === "storage" && get) {
      if (this.options.storage === undefined) throw new HttpError(404, "CONTENT_NOT_FOUND");
      return send(response, 200, { ok: true, ...(await this.options.storage.stats(actor, spaceParam)) });
    }

    if (kind === "posts" && post && itemId === undefined) {
      const input = await this.body(request, schemas.start);
      const started = await board.startPost(actor, { ideaId: input.idea, spaceId: input.space, title: input.title, accounts: input.accounts, column: input.column,
        format: input.format });
      return send(response, 200, { ok: true, ...(await this.postView(started.id, actor)) });
    }
    if (kind === "posts" && itemId !== undefined) {
      if (get && sub === undefined) return send(response, 200, { ok: true, ...(await this.postView(itemId, actor)) });
      if (post && sub === "version") {
        const input = await this.body(request, schemas.version);
        await board.writeVersion(actor, itemId, { texts: input.texts, on: input.on, textOnly: input.textOnly, firstComments: input.firstComments, title: input.title,
          titles: input.titles, expectedVersion: input.expectedVersion,
          media: input.media?.map((ref) => ({ materialId: ref.materialId, ...(ref.alt === undefined ? {} : { alt: ref.alt }) })) });
        return send(response, 200, { ok: true, ...(await this.postView(itemId, actor)) });
      }
      if (post && sub === "script") {
        await board.setScript(actor, itemId, (await this.body(request, schemas.script)).script);
        return send(response, 200, { ok: true, ...(await this.postView(itemId, actor)) });
      }
      if (post && sub === "variants" && subId !== undefined && subAction === "choose") {
        await board.chooseVariant(actor, itemId, subId);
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
      if (sub === "model" && (get || post)) return this.model(request, response, actor, await this.postTarget(actor, itemId), post);
      if (post && sub === "comments") {
        const input = await this.body(request, schemas.comment);
        const command = input.forAgent ? /^\/(stop|model)(?:@\S+)?(?:\s+([\s\S]*))?$/i.exec(input.text.trim()) : null;
        if (command) {
          const notice = await this.command(actor, await this.postTarget(actor, itemId), command[1]!.toLowerCase(), (command[2] ?? "").trim());
          return send(response, 200, { ok: true, ...(await this.postView(itemId, actor)), notice });
        }
        await board.addComment(actor, itemId, input.text, input.forAgent, input.screen, input.attachments ?? []);
        return send(response, 200, { ok: true, ...(await this.postView(itemId, actor)) });
      }
      if (post && sub === "voice" && this.options.voices !== undefined) {
        if (actor.kind !== "person") throw new ContentError("CONTENT_ROLE_REQUIRED");
        const { screen, ...recorded } = await this.body(request, schemas.postVoice, VOICE_LIMIT);
        await this.options.voices.toPost(actor, itemId, recorded, screen);
        return send(response, 200, { ok: true, ...(await this.postView(itemId, actor)) });
      }
      if (post && sub === "action") {
        const input = await this.body(request, schemas.action);
        switch (input.action) {
          case "work": await board.takeIntoWork(actor, itemId); break;
          case "drafts": await board.backToDrafts(actor, itemId); break;
          case "remove_network":
            if (input.account === undefined) throw new HttpError(400, "CONTENT_BAD_INPUT");
            await board.removeTarget(actor, itemId, input.account, input.version); break;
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
            this.options.cancelEdits?.(itemId);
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
        await this.release(await board.deleteElephant(actor, itemId));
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

  /** Removes stored files nothing uses any more (spec 021: files are shared by every record of the same content). */
  private async release(files: readonly string[]): Promise<void> {
    if (this.options.storage !== undefined) { await this.options.storage.release(files); return; }
    for (const file of await this.options.board.unusedFiles(files)) await this.options.files.remove(file).catch(() => undefined);
  }

  /**
   * `POST /api/upload?name=…` with one of: `idea` (a material; `item` covers a checklist item; `attach=1` sent in the
   * post's chat), `elephant` (its files), `library=<space>` (the space's shelf) or `chat=<space>` (an attachment of the
   * person's board chat). Spec 021: content stored already in the space is kept once.
   */
  private async upload(request: IncomingMessage, response: ServerResponse, url: URL, actor: Actor): Promise<void> {
    const { board, files, views } = this.options;
    const q = (key: string) => url.searchParams.get(key) ?? undefined;
    const name = q("name") ?? "file";
    const elephantId = q("elephant");
    const library = q("library");
    const chatSpace = q("chat");
    let spaceId: string;
    let chatId: string | undefined;
    if (elephantId !== undefined) spaceId = await board.elephantSpace(elephantId);
    else if (library !== undefined || chatSpace !== undefined) spaceId = (await board.readSpace(library ?? chatSpace ?? "", actor)).space.id;
    else spaceId = (await board.idea(actor, q("idea") ?? "")).idea.spaceId;
    if (chatSpace !== undefined) {
      if (actor.kind !== "person") throw new ContentError("CONTENT_ROLE_REQUIRED");
      chatId = (await board.boardChat(actor, spaceId)).chat.id;
    }
    await board.readSpace(spaceId, actor);
    const written = await files.write(spaceId, name, request);
    const stored = this.options.storage === undefined ? written : await this.options.storage.keepOne(spaceId, written);
    let material;
    let existing = false;
    try {
      const shape = stored.kind === "video" ? await this.options.probe?.(stored.file) : undefined;
      const extra = shape === undefined ? {} : { shape };
      if (elephantId !== undefined || library !== undefined || chatId !== undefined) {
        ({ material, existing } = await board.addFile(actor, { spaceId, elephantId, library: library !== undefined, chatId, ...stored, ...extra }));
        if (existing) await this.release([stored.file]);
      } else {
        const itemId = q("item");
        material = await board.addMaterial(actor, { ideaId: q("idea") ?? "", itemId: itemId === "" ? undefined : itemId, attachment: q("attach") === "1",
          ...stored, ...extra });
      }
    } catch (caught) {
      if (stored.file === written.file) await rm(files.path(stored.file), { force: true });
      throw caught;
    }
    send(response, 200, { ok: true, material: views.material(material, await board.space(spaceId)), ...(existing ? { existing: true } : {}) });
  }

  /** `POST /api/files/<id>[/delete|/free|/fetch|/use]` (spec 021): an elephant's or the shelf's file. */
  private async fileAction(request: IncomingMessage, response: ServerResponse, actor: Actor, materialId: string, action: string | undefined): Promise<void> {
    const { board, views, storage } = this.options;
    if (action === "use") {
      const material = await board.useFile(actor, materialId, (await this.body(request, schemas.use)).idea);
      return send(response, 200, { ok: true, material: views.material(material, await board.space(material.spaceId)) });
    }
    if (action === "delete") {
      await this.release([await board.deleteFile(actor, materialId)]);
      return send(response, 200, { ok: true, deleted: true });
    }
    if (action === "free" || action === "fetch") {
      if (storage === undefined) throw new HttpError(404, "CONTENT_NOT_FOUND");
      if (action === "free") await storage.free(actor, materialId); else await storage.fetchBack(actor, materialId);
    } else if (action === undefined) {
      const input = await this.body(request, schemas.file);
      await board.updateFile(actor, materialId, input);
    } else throw new HttpError(404, "CONTENT_NOT_FOUND");
    const material = await board.material(actor, materialId);
    send(response, 200, { ok: true, material: views.material(material, await board.space(material.spaceId)) });
  }

  private async file(request: IncomingMessage, response: ServerResponse, actor: Actor, materialId: string, download: boolean): Promise<void> {
    const material = await this.options.board.material(actor, materialId);
    if (material.freedAt !== null) throw new ContentError(material.elephantId !== null && material.source !== "" ? "CONTENT_FILE_FREED" : "CONTENT_FILE_GONE");
    if (material.elephantId !== null && request.headers.range === undefined) await this.options.board.touchFile(material.id);
    return this.stream(request, response, this.options.files.path(material.file), { "content-type": material.mime,
      "content-disposition": `${download ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(material.name)}` });
  }

  /** A stored file, whole or the asked range of it. */
  private async stream(request: IncomingMessage, response: ServerResponse, path: string, type: Record<string, string>): Promise<void> {
    const size = (await stat(path)).size;
    const headers = { "accept-ranges": "bytes", "cache-control": "private, max-age=3600", "x-content-type-options": "nosniff", ...type };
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

function cookieOf(request: IncomingMessage, name: string): string | undefined {
  const match = new RegExp(`(?:^|;\\s*)${name}=([A-Za-z0-9_.-]+)`).exec(request.headers.cookie ?? "");
  return match?.[1];
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}
