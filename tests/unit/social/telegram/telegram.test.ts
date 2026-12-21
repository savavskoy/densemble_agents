import { mkdir, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NetworkRegistry, type Connector, type ConnectorEnv } from "../../../../src/modules/social/connectors/contract.js";
import {
  TelegramReaderError, createTelegramConnector, register, resetMemoryExports, resetTelegramState, telegramReasons,
  type ReaderPost, type TelegramReader, type TelegramOptions,
} from "../../../../src/modules/social/connectors/telegram/index.js";
import type { PublishablePost } from "../../../../src/modules/social/model/types.js";
import { connectorContract } from "../support/connector-contract.js";

const TOKEN = "123456:SECRET-token_value";
const API_HASH = "0123456789abcdef0123456789abcdef";
const SESSION = "SESSION-STRING-VALUE";
const SECRET_VALUES = [TOKEN, API_HASH, SESSION, "SECRET-token_value"];
const CHANNEL = "@test_channel_x";

let clock = 1_000_000;
const now = (): number => clock;

function env(secrets: Record<string, string> = {}, channel: string | null = CHANNEL): ConnectorEnv {
  const all: Record<string, string> = { bot_token: TOKEN, ...secrets };
  const account = { id: "tg-test", network: "telegram", displayName: "Test", permittedAgents: [], ...(channel === null ? {} : { options: { channel } }) };
  return { account, secrets: { get: (name) => all[name] }, now };
}
const READER = { reader_api_id: "12345", reader_api_hash: API_HASH, reader_session: SESSION };

interface Call { method: string; json?: Record<string, unknown>; form?: FormData }
function fakeApi(handlers: Record<string, (call: Call) => unknown> = {}) {
  const calls: Call[] = [];
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = url.split("/").pop()!;
    const call: Call = { method };
    if (init?.body instanceof FormData) call.form = init.body;
    else if (typeof init?.body === "string") call.json = JSON.parse(init.body) as Record<string, unknown>;
    calls.push(call);
    const handler = handlers[method];
    const answer = handler === undefined ? { ok: true, result: { message_id: 77 } } : handler(call);
    if (answer instanceof Error) throw answer;
    if (answer instanceof Response) return answer;
    return new Response(JSON.stringify(answer), { status: 200 });
  };
  return { calls, fetchFn };
}
const apiError = (error_code: number, description: string, extra: object = {}): Response =>
  new Response(JSON.stringify({ ok: false, error_code, description, ...extra }), { status: error_code });

const text = (t: string, over: Partial<PublishablePost> = {}): PublishablePost => ({ text: t, formats: [], links: [], media: [], ...over });

async function files(...names: string[]): Promise<string[]> {
  const dir = join(import.meta.dirname, `.fixtures-${randomUUID()}`);
  await mkdir(dir);
  fixtureDirs.push(dir);
  const out: string[] = [];
  for (const name of names) { const p = join(dir, name); await writeFile(p, "bytes"); out.push(p); }
  return out;
}
const fixtureDirs: string[] = [];
afterEach(async () => { await Promise.all(fixtureDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

function fakeReader(posts: ReaderPost[], opts: { checkError?: TelegramReaderError; pageError?: TelegramReaderError } = {}) {
  const state = { checks: 0, pages: 0, closed: 0 };
  const reader: TelegramReader = {
    async check() { state.checks += 1; if (opts.checkError) throw opts.checkError; },
    async fetchPage({ beforeId, beforeDate, limit }) {
      state.pages += 1;
      if (opts.pageError) throw opts.pageError;
      return posts.filter((p) => (beforeId === undefined || p.messageId < beforeId) && (beforeDate === undefined || p.date <= beforeDate))
        .sort((a, b) => b.messageId - a.messageId).slice(0, limit);
    },
    async close() { state.closed += 1; },
  };
  return { reader, state };
}

beforeEach(() => { clock = 1_000_000; resetTelegramState(); resetMemoryExports(); });

function good(): Connector {
  return createTelegramConnector(env(), { fetch: fakeApi().fetchFn });
}
connectorContract("telegram", good, { secretValues: SECRET_VALUES });

describe("telegram publishing", () => {
  it("sends text with entities mapped to the Bot API", async () => {
    const api = fakeApi();
    const c = createTelegramConnector(env(), { fetch: api.fetchFn });
    const out = await c.publish(text("Hello bold link", {
      formats: [{ start: 6, end: 10, type: "bold" }, { start: 0, end: 5, type: "strike" }],
      links: [{ start: 11, end: 15, url: "https://example.com" }],
    }), "k");
    expect(out).toEqual({ status: "published", remoteId: "77", url: "https://t.me/test_channel_x/77" });
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]!.method).toBe("sendMessage");
    expect(api.calls[0]!.json).toMatchObject({ chat_id: CHANNEL, text: "Hello bold link", entities: [
      { type: "strikethrough", offset: 0, length: 5 }, { type: "bold", offset: 6, length: 4 },
      { type: "text_link", offset: 11, length: 4, url: "https://example.com" }] });
  });

  it("builds a private-channel link from a numeric id", async () => {
    const c = createTelegramConnector(env({}, "-1001234567890"), { fetch: fakeApi().fetchFn });
    expect(await c.publish(text("x"), "k")).toMatchObject({ url: "https://t.me/c/1234567890/77" });
  });

  it("sends one photo and one video with caption and streaming", async () => {
    const [photo, video] = await files("a.jpg", "b.mp4");
    const api = fakeApi();
    const c = createTelegramConnector(env(), { fetch: api.fetchFn });
    await c.publish(text("cap", { formats: [{ start: 0, end: 3, type: "italic" }], media: [{ kind: "photo", path: photo!, mimeType: "image/jpeg", bytes: 5 }] }), "k");
    await c.publish(text("", { media: [{ kind: "video", path: video!, mimeType: "video/mp4", bytes: 5, durationSeconds: 12.4 }] }), "k2");
    expect(api.calls.map((x) => x.method)).toEqual(["sendPhoto", "sendVideo"]);
    expect(api.calls[0]!.form!.get("caption")).toBe("cap");
    expect(JSON.parse(String(api.calls[0]!.form!.get("caption_entities")))).toEqual([{ type: "italic", offset: 0, length: 3 }]);
    expect(api.calls[1]!.form!.get("supports_streaming")).toBe("true");
    expect(api.calls[1]!.form!.get("duration")).toBe("12");
    expect(api.calls[1]!.form!.get("caption")).toBeNull();
  });

  it("sends an album in one request with the caption on the first item and the first message id", async () => {
    const [a, b, v] = await files("a.jpg", "b.png", "c.mp4");
    const api = fakeApi({ sendMediaGroup: () => ({ ok: true, result: [{ message_id: 90 }, { message_id: 91 }, { message_id: 92 }] }) });
    const c = createTelegramConnector(env(), { fetch: api.fetchFn });
    const out = await c.publish(text("album", { media: [
      { kind: "photo", path: a!, mimeType: "image/jpeg", bytes: 5 }, { kind: "photo", path: b!, mimeType: "image/png", bytes: 5 },
      { kind: "video", path: v!, mimeType: "video/mp4", bytes: 5 }] }), "k");
    expect(out).toMatchObject({ status: "published", remoteId: "90" });
    expect(api.calls).toHaveLength(1);
    const media = JSON.parse(String(api.calls[0]!.form!.get("media"))) as Record<string, unknown>[];
    expect(media.map((m) => m["type"])).toEqual(["photo", "photo", "video"]);
    expect(media[0]!["caption"]).toBe("album");
    expect(media[1]!["caption"]).toBeUndefined();
    expect(api.calls[0]!.form!.get("f2")).not.toBeNull();
  });

  it("a missing file is a clean rejection and no request is sent", async () => {
    const api = fakeApi();
    const c = createTelegramConnector(env(), { fetch: api.fetchFn });
    const out = await c.publish(text("x", { media: [{ kind: "photo", path: "/nonexistent/zz.jpg", mimeType: "image/jpeg", bytes: 5 }] }), "k");
    expect(out).toEqual({ status: "rejected", code: "SOCIAL_MEDIA_COPY_FAILED" });
    expect(api.calls).toHaveLength(0);
  });

  it.each([
    ["network error", () => new Error(`socket hang up ${TOKEN}`)],
    ["server error 500", () => apiError(500, "Internal Server Error")],
    ["bad gateway 502 without json", () => new Response("<html>", { status: 502 })],
    ["ok without a message id", () => ({ ok: true, result: true })],
    ["success body on HTTP 500", () => new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), { status: 500 })],
    ["zero message id", () => ({ ok: true, result: { message_id: 0 } })],
    ["negative message id", () => ({ ok: true, result: { message_id: -1 } })],
  ])("%s ends as unknown and is never retried", async (_n, answer) => {
    const api = fakeApi({ sendMessage: answer });
    const out = await createTelegramConnector(env(), { fetch: api.fetchFn }).publish(text("x"), "k");
    expect(out).toEqual({ status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" });
    expect(api.calls).toHaveLength(1);
    expect(JSON.stringify(out)).not.toContain("SECRET");
  });

  const failure = (code: string): Error => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(`connect ${TOKEN}`), { code }) });

  it.each(["ECONNREFUSED", "ENOTFOUND", "UND_ERR_CONNECT_TIMEOUT"])("a request that never left (%s) is sent again and can publish", async (code) => {
    let failures = 2;
    const api = fakeApi({ sendMessage: () => failures-- > 0 ? failure(code) : { ok: true, result: { message_id: 5 } } });
    const pauses: number[] = [];
    const reports: Record<string, unknown>[] = [];
    const out = await createTelegramConnector(env(), {
      fetch: api.fetchFn, waitUntil: async (at) => { pauses.push(at - clock); },
      report: (_code, metadata) => { reports.push(metadata); },
    }).publish(text("x"), "k");
    expect(out).toMatchObject({ status: "published", remoteId: "5" });
    expect(api.calls).toHaveLength(3);
    expect(pauses).toEqual([5_000, 10_000]);
    expect(reports).toEqual([1, 2].map((attempt) => ({ method: "sendMessage", reason: `fetch:${code}`, sent: false, attempt })));
    expect(JSON.stringify(reports)).not.toContain("SECRET");
  });

  it("a network that stays unreachable ends as a definite failure after three attempts", async () => {
    const api = fakeApi({ sendMessage: () => failure("ECONNREFUSED") });
    const out = await createTelegramConnector(env(), { fetch: api.fetchFn }).publish(text("x"), "k");
    expect(out).toEqual({ status: "rejected", code: "SOCIAL_NETWORK_UNREACHABLE" });
    expect(api.calls).toHaveLength(3);
  });

  it("a reset after connecting may have reached Telegram: unknown, reported, never resent", async () => {
    const api = fakeApi({ sendMessage: () => failure("ECONNRESET") });
    const reports: Record<string, unknown>[] = [];
    const out = await createTelegramConnector(env(), { fetch: api.fetchFn, report: (_c, m) => { reports.push(m); } }).publish(text("x"), "k");
    expect(out).toEqual({ status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" });
    expect(api.calls).toHaveLength(1);
    expect(reports).toEqual([{ method: "sendMessage", reason: "fetch:ECONNRESET", sent: true, attempt: 1 }]);
  });

  it("does not accept a partial album response as published", async () => {
    const [a, b] = await files("a.jpg", "b.jpg");
    const api = fakeApi({ sendMediaGroup: () => ({ ok: true, result: [{ message_id: 90 }] }) });
    const out = await createTelegramConnector(env(), { fetch: api.fetchFn }).publish(text("", { media:
      [a!, b!].map((path) => ({ kind: "photo", path, mimeType: "image/jpeg", bytes: 5 })) }), "k");
    expect(out).toEqual({ status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" });
    expect(api.calls).toHaveLength(1);
  });

  it("uses the injected scheduler deadline, cancels it, and never retries an aborted request", async () => {
    const controller = new AbortController();
    const cancel = vi.fn();
    const deadline = vi.fn(() => ({ signal: controller.signal, cancel }));
    const fetch = vi.fn(async (_url: string, init?: RequestInit): Promise<Response> => {
      expect(init?.signal).toBe(controller.signal);
      expect(init?.redirect).toBe("error");
      controller.abort();
      throw new Error(TOKEN);
    });
    const out = await createTelegramConnector(env(), { fetch, deadline }).publish(text("x"), "k");
    expect(out).toEqual({ status: "unknown", code: "SOCIAL_OUTCOME_UNKNOWN" });
    expect(deadline).toHaveBeenCalledWith(300_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each([
    [401, "Unauthorized", "SOCIAL_TELEGRAM_BOT_TOKEN_INVALID"],
    [400, "Bad Request: chat not found", "SOCIAL_TELEGRAM_BOT_NOT_ADMIN"],
    [403, "Forbidden: bot is not a member of the channel chat", "SOCIAL_TELEGRAM_BOT_NOT_ADMIN"],
    [400, "Bad Request: not enough rights to send text messages to the chat", "SOCIAL_TELEGRAM_BOT_NOT_ADMIN"],
    [429, "Too Many Requests: retry after 5", "SOCIAL_TELEGRAM_RATE_LIMITED"],
    [413, "Request Entity Too Large", "SOCIAL_MEDIA_TOO_LARGE"],
    [400, "Bad Request: can't parse entities", "SOCIAL_PUBLISH_REJECTED"],
  ])("definite refusal %i %s is rejected as %s", async (status, description, code) => {
    const api = fakeApi({ sendMessage: () => apiError(status, description, status === 429 ? { parameters: { retry_after: 5 } } : {}) });
    expect(await createTelegramConnector(env(), { fetch: api.fetchFn }).publish(text("x"), "k")).toEqual({ status: "rejected", code });
    expect(api.calls).toHaveLength(1);
  });
});

describe("telegram validation and render", () => {
  const c = good();
  const photo = { kind: "photo" as const, path: "/a.jpg", mimeType: "image/jpeg", bytes: 1 };
  it("limits caption to 1024 with media and text to 4096 without", () => {
    expect(c.validate({ text: "x".repeat(1025), formats: [], links: [], media: [photo] }).map((v) => v.code)).toEqual(["SOCIAL_TEXT_TOO_LONG"]);
    expect(c.validate({ text: "x".repeat(1025), formats: [], links: [], media: [] })).toEqual([]);
    expect(c.validate({ text: "x".repeat(4097), formats: [], links: [], media: [] }).map((v) => v.code)).toEqual(["SOCIAL_TEXT_TOO_LONG"]);
  });
  it("counts UTF-16 units conservatively", () => {
    expect(c.validate({ text: "😀".repeat(520), formats: [], links: [], media: [photo] })).toHaveLength(1);
  });
  it("rejects code combined with other formatting", () => {
    const v = c.validate({ text: "abcdef", formats: [{ start: 0, end: 4, type: "code" }, { start: 2, end: 5, type: "bold" }], links: [], media: [] });
    expect(v.map((x) => x.code)).toContain("SOCIAL_FORMAT_UNSUPPORTED");
  });
  it("rejects crossing formatting and nested links, but allows a link inside bold", () => {
    expect(c.validate(text("abcdef", { formats: [
      { start: 0, end: 4, type: "bold" }, { start: 2, end: 6, type: "italic" },
    ] }))).toContainEqual(expect.objectContaining({ detail: "crossing-entities" }));
    const link = { start: 1, end: 4, url: "https://example.com" };
    expect(c.validate(text("abcdef", { links: [link, { ...link, start: 2, end: 3 }] })))
      .toContainEqual(expect.objectContaining({ detail: "nested-links" }));
    expect(c.validate(text("abcdef", { formats: [{ start: 0, end: 6, type: "bold" }], links: [link] }))).toEqual([]);
  });
  it("declares album limits and reader sources", () => {
    const caps = c.capabilities();
    expect(caps.media.maxItems).toBe(10);
    expect(caps.history).toBe("reader-account");
    expect(caps.stats.metrics).toEqual(["views", "forwards", "reactions", "comments"]);
  });
  it("every new reason has a Ukrainian cause and fix", () => {
    for (const reason of Object.values(telegramReasons)) { expect(reason.cause).toMatch(/[а-яіїєґ]/i); expect(reason.fix).toMatch(/[а-яіїєґ]/i); }
  });
});

describe("telegram factory", () => {
  it("fails with fixed codes when not configured", () => {
    expect(() => createTelegramConnector(env({}, null), {})).toThrowError(expect.objectContaining({ code: "SOCIAL_NOT_CONFIGURED" }));
    expect(() => createTelegramConnector(env({}, "not a channel"), {})).toThrowError(expect.objectContaining({ code: "SOCIAL_TELEGRAM_CHANNEL_INVALID" }));
  });
  it("accepts the channel from the interim `channel` secret and registers under telegram", () => {
    const e = env({ channel: CHANNEL }, null);
    expect(createTelegramConnector(e, {}).network).toBe("telegram");
    const registry = new NetworkRegistry();
    register(registry);
    expect(registry.networks()).toEqual(["telegram"]);
  });
});

describe("telegram health", () => {
  const admin = { ok: true, result: { status: "administrator", can_post_messages: true } };
  const base = (member: unknown = admin): Record<string, (c: Call) => unknown> => ({
    getMe: () => ({ ok: true, result: { id: 555, is_bot: true } }),
    getChat: () => ({ ok: true, result: { id: -1001234567890, type: "channel" } }),
    getChatMember: () => member,
  });

  it("publishing ready and reader not configured", async () => {
    const report = await createTelegramConnector(env(), { fetch: fakeApi(base()).fetchFn }).health!();
    expect(report.capabilities).toEqual({
      publishing: { state: "ready", code: "SOCIAL_READY" },
      history: { state: "not_configured", code: "SOCIAL_TELEGRAM_READER_NOT_CONFIGURED" },
      statistics: { state: "not_configured", code: "SOCIAL_TELEGRAM_READER_NOT_CONFIGURED" },
    });
  });

  it.each([
    ["no post right", { ok: true, result: { status: "administrator", can_post_messages: false } }, "SOCIAL_TELEGRAM_BOT_NO_POST_RIGHT"],
    ["plain member", { ok: true, result: { status: "member" } }, "SOCIAL_TELEGRAM_BOT_NOT_ADMIN"],
    ["kicked", { ok: true, result: { status: "kicked" } }, "SOCIAL_TELEGRAM_BOT_NOT_ADMIN"],
  ])("bot %s", async (_n, member, code) => {
    const report = await createTelegramConnector(env(), { fetch: fakeApi(base(member)).fetchFn }).health!();
    expect(report.capabilities.publishing).toEqual({ state: "unavailable", code });
  });

  it("revoked token and unreachable network", async () => {
    const revoked = await createTelegramConnector(env(), { fetch: fakeApi({ getMe: () => apiError(401, "Unauthorized") }).fetchFn }).health!();
    expect(revoked.capabilities.publishing).toEqual({ state: "unavailable", code: "SOCIAL_TELEGRAM_BOT_TOKEN_INVALID" });
    const down = await createTelegramConnector(env(), { fetch: fakeApi({ getMe: () => new Error("x") }).fetchFn }).health!();
    expect(down.capabilities.publishing).toEqual({ state: "unavailable", code: "SOCIAL_NETWORK_UNREACHABLE" });
  });

  it("a channel that is not a channel is invalid", async () => {
    const h = base(); h["getChat"] = () => ({ ok: true, result: { id: 1, type: "supergroup" } });
    const report = await createTelegramConnector(env(), { fetch: fakeApi(h).fetchFn }).health!();
    expect(report.capabilities.publishing).toEqual({ state: "unavailable", code: "SOCIAL_TELEGRAM_CHANNEL_INVALID" });
  });

  it.each([
    ["session_lost", "unavailable", "SOCIAL_TELEGRAM_READER_SESSION_LOST"],
    ["banned", "unavailable", "SOCIAL_TELEGRAM_READER_BANNED"],
    ["not_member", "unavailable", "SOCIAL_TELEGRAM_READER_NOT_MEMBER"],
    ["flood_wait", "degraded", "SOCIAL_TELEGRAM_READER_FLOOD_WAIT"],
  ] as const)("reader %s does not break publishing", async (kind, state, code) => {
    const { reader, state: rs } = fakeReader([], { checkError: new TelegramReaderError(kind, 30) });
    const c = createTelegramConnector(env(READER), { fetch: fakeApi(base()).fetchFn, readerFactory: () => reader });
    const report = await c.health!();
    expect(report.capabilities.publishing).toEqual({ state: "ready", code: "SOCIAL_READY" });
    expect(report.capabilities.history).toEqual({ state, code });
    expect(report.capabilities.statistics).toEqual({ state, code });
    expect(rs.closed).toBe(1);
    expect(JSON.stringify(report)).not.toContain("SECRET");
  });

  it("a healthy reader reports ready", async () => {
    const { reader } = fakeReader([]);
    const report = await createTelegramConnector(env(READER), { fetch: fakeApi(base()).fetchFn, readerFactory: () => reader }).health!();
    expect(report.capabilities.history).toEqual({ state: "ready", code: "SOCIAL_READY" });
  });

  it.each(["check", "close"] as const)("bounds a hung reader %s without losing publishing health", async (phase) => {
    let started!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const controller = new AbortController();
    const cancel = vi.fn();
    const close = vi.fn(async () => {
      if (phase === "close") { started(); await new Promise<void>(() => {}); }
    });
    const reader: TelegramReader = {
      async check() { if (phase === "check") { started(); await new Promise<void>(() => {}); } },
      async fetchPage() { return []; },
      close,
    };
    const deadline = vi.fn((timeout: number) => timeout === 10_000
      ? { signal: controller.signal, cancel }
      : { signal: new AbortController().signal, cancel: () => {} });
    const c = createTelegramConnector(env(READER), { fetch: fakeApi(base()).fetchFn, readerFactory: () => reader, deadline });
    const pending = c.health!();
    await entered;
    controller.abort(new Error(SESSION));
    expect((await pending).capabilities).toEqual({
      publishing: { state: "ready", code: "SOCIAL_READY" },
      history: { state: "unavailable", code: "SOCIAL_NETWORK_UNREACHABLE" },
      statistics: { state: "unavailable", code: "SOCIAL_NETWORK_UNREACHABLE" },
    });
    expect(deadline).toHaveBeenCalledWith(10_000);
    expect(cancel).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it("missing publishing credentials do not disable the reader", async () => {
    const { reader } = fakeReader([{ messageId: 1, date: 1, text: "read only", media: [] }]);
    const api = fakeApi();
    const c = createTelegramConnector(env({ ...READER, bot_token: "" }), { fetch: api.fetchFn, readerFactory: () => reader });
    expect((await c.health!()).capabilities).toEqual({
      publishing: { state: "not_configured", code: "SOCIAL_CREDENTIALS_MISSING" },
      history: { state: "ready", code: "SOCIAL_READY" }, statistics: { state: "ready", code: "SOCIAL_READY" },
    });
    expect(await c.readHistory!({ from: 0, to: 2 })).toHaveLength(1);
    expect(await c.publish(text("x"), "k")).toEqual({ status: "rejected", code: "SOCIAL_CREDENTIALS_MISSING" });
    expect(api.calls).toHaveLength(0);
  });

  it("rejects a resolved numeric channel mismatch and preserves rate-limit health reasons", async () => {
    const report = await createTelegramConnector(env({}, "-1009999999999"), { fetch: fakeApi(base()).fetchFn }).health!();
    expect(report.capabilities.publishing?.code).toBe("SOCIAL_TELEGRAM_CHANNEL_INVALID");
    const handlers = base();
    handlers["getChat"] = () => apiError(429, "retry later");
    const limited = await createTelegramConnector(env(), { fetch: fakeApi(handlers).fetchFn }).health!();
    expect(limited.capabilities.publishing?.code).toBe("SOCIAL_TELEGRAM_RATE_LIMITED");
  });

  it("redacts synchronous reader factory errors", async () => {
    const c = createTelegramConnector(env(READER), { readerFactory: () => { throw new Error(TOKEN); } });
    await expect(c.readStats!({ from: 0, to: 2 })).rejects.toMatchObject({ code: "SOCIAL_CONNECTOR_ERROR" });
  });

  it("retains a flood block when the injected store fails to persist it", async () => {
    const { reader, state } = fakeReader([], { pageError: new TelegramReaderError("flood_wait", 100) });
    const options = { readerFactory: () => reader, floodStore: { get: () => undefined, set: () => { throw new Error(SESSION); } } };
    for (let i = 0; i < 2; i++) {
      await expect(createTelegramConnector(env(READER), options).readStats!({ from: 0, to: 2 }))
        .rejects.toMatchObject({ code: "SOCIAL_TELEGRAM_READER_FLOOD_WAIT" });
    }
    expect(state.pages).toBe(1);
  });

  it("a flood wait silences the reader until it passes", async () => {
    const { reader, state } = fakeReader([], { pageError: new TelegramReaderError("flood_wait", 100) });
    const c = createTelegramConnector(env(READER), { fetch: fakeApi().fetchFn, readerFactory: () => reader });
    await expect(c.readHistory!({ from: 0, to: 9e12 })).rejects.toMatchObject({ code: "SOCIAL_TELEGRAM_READER_FLOOD_WAIT" });
    expect(state.pages).toBe(1);
    await expect(c.readHistory!({ from: 0, to: 9e12 })).rejects.toMatchObject({ code: "SOCIAL_TELEGRAM_READER_FLOOD_WAIT" });
    expect(state.pages).toBe(1); // no request during the wait
    clock += 101_000;
    await expect(c.readHistory!({ from: 0, to: 9e12 })).rejects.toBeDefined();
    expect(state.pages).toBe(2);
  });
});

describe("telegram reading", () => {
  const post = (messageId: number, date: number, extra: Partial<ReaderPost> = {}): ReaderPost => ({ messageId, date, text: `p${messageId}`, media: [], ...extra });
  const opts = (posts: ReaderPost[], extra: Partial<TelegramOptions> = {}): { options: TelegramOptions; sleeps: number[]; state: ReturnType<typeof fakeReader>["state"] } => {
    const { reader, state } = fakeReader(posts);
    const sleeps: number[] = [];
    return { options: { fetch: fakeApi().fetchFn, readerFactory: () => reader, sleep: async (ms) => { sleeps.push(ms); }, ...extra }, sleeps, state };
  };

  it("groups albums into one history entry and keeps the period", async () => {
    const { options } = opts([
      post(1, 100), post(10, 5000, { groupId: "g", text: "", media: [{ kind: "photo" }] }),
      post(11, 5000, { groupId: "g", text: "caption", media: [{ kind: "video", durationSeconds: 3 }] }), post(20, 9000),
    ]);
    const entries = await createTelegramConnector(env(READER), options).readHistory!({ from: 1000, to: 8000 });
    expect(entries).toEqual([{ remoteId: "10", publishedAt: 5000, text: "caption", url: "https://t.me/test_channel_x/10",
      media: [{ kind: "photo" }, { kind: "video", durationSeconds: 3 }] }]);
  });

  it("reconciles an imported album's individual messages when the live reader returns", async () => {
    const { options } = opts([
      post(10, 5000, { groupId: "album", text: "caption", media: [{ kind: "photo" }] }),
      post(11, 5000, { groupId: "album", text: "", media: [{ kind: "photo" }] }),
    ], { exportStore: () => ({ load: () => [
      { remoteId: "10", publishedAt: 5000, text: "caption", media: [{ kind: "photo" }] },
      { remoteId: "11", publishedAt: 5000, text: "", media: [{ kind: "photo" }] },
    ], save: () => {} }) });
    const entries = await createTelegramConnector(env(READER), options).readHistory!({ from: 0, to: 6000 });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ remoteId: "10", media: [{ kind: "photo" }, { kind: "photo" }] });
  });

  it("reads gently: small pages, a pause between pages, a hard page cap", async () => {
    const many = Array.from({ length: 400 }, (_, i) => post(i + 1, 10_000 + i));
    const { options, sleeps, state } = opts(many, { pageDelayMs: 1500 });
    const c = createTelegramConnector(env(READER), options);
    await expect(c.readHistory!({ from: 0, to: 1e9 }))
      .rejects.toMatchObject({ code: "SOCIAL_TELEGRAM_HISTORY_INCOMPLETE" });
    expect(c.historyIsComplete!()).toBe(false);
    expect(state.pages).toBe(6);
    expect(sleeps).toEqual([1500, 1500, 1500, 1500, 1500]);
  });

  it("reports history completeness per call and instance, never treating export fallback as full coverage", async () => {
    const { reader } = fakeReader([post(1, 1000)]);
    const fetchPage = reader.fetchPage;
    let broken = false;
    reader.fetchPage = async (page) => {
      if (broken) throw new TelegramReaderError("network");
      return fetchPage(page);
    };
    const options: TelegramOptions = { readerFactory: () => reader, exportStore: () => ({
      load: () => [{ remoteId: "1", publishedAt: 1000, text: "import", media: [] }], save: () => {},
    }) };
    const c = createTelegramConnector(env(READER), options);
    expect(c.historyIsComplete!()).toBe(false);
    await c.readHistory!({ from: 0, to: 2000 });
    expect(c.historyIsComplete!()).toBe(true);
    broken = true;
    expect(await c.readHistory!({ from: 0, to: 2000 })).toEqual([
      { remoteId: "1", publishedAt: 1000, text: "import", media: [] },
    ]);
    expect(c.historyIsComplete!()).toBe(false);
    broken = false;
    await c.readHistory!({ from: 0, to: 2000 });
    expect(c.historyIsComplete!()).toBe(true);
    expect(createTelegramConnector(env(READER), options).historyIsComplete!()).toBe(false);
  });

  it("seeks an older period before reading, and pages using the core scheduler", async () => {
    const many = Array.from({ length: 400 }, (_, i) => post(i + 1, 10_000 + i));
    const waitUntil = vi.fn(async () => {});
    const { options, state, sleeps } = opts(many, { waitUntil });
    const entries = await createTelegramConnector(env(READER), options).readHistory!({ from: 10_000, to: 10_054 });
    expect(entries).toHaveLength(55);
    expect(state.pages).toBe(2);
    expect(waitUntil).toHaveBeenCalledWith(clock + 2000);
    expect(sleeps).toEqual([]);
  });

  it("fails closed rather than inventing a local pagination timer", async () => {
    const { reader, state } = fakeReader(Array.from({ length: 51 }, (_, i) => post(i + 1, 1000)));
    await expect(createTelegramConnector(env(READER), { readerFactory: () => reader }).readHistory!({ from: 0, to: 2000 }))
      .rejects.toMatchObject({ code: "SOCIAL_TELEGRAM_READER_SCHEDULER_REQUIRED" });
    expect(state.pages).toBe(1);
    expect(state.closed).toBe(1);
  });

  it("stats omit counters the network did not send instead of reporting zero", async () => {
    const { options } = opts([post(5, 5000, { views: 100, forwards: 3, reactions: 9 }), post(6, 5100, { views: 50, comments: 0 })]);
    clock = 777;
    const stats = await createTelegramConnector(env(READER), options).readStats!({ from: 0, to: 1e9 });
    expect(stats).toEqual([
      { remoteId: "5", takenAt: 777, metrics: { views: 100, forwards: 3, reactions: 9 } },
      { remoteId: "6", takenAt: 777, metrics: { views: 50, comments: 0 } },
    ]);
  });

  it("without reader credentials, reading says why", async () => {
    await expect(createTelegramConnector(env(), { fetch: fakeApi().fetchFn }).readStats!({ from: 0, to: 1 }))
      .rejects.toMatchObject({ code: "SOCIAL_TELEGRAM_READER_NOT_CONFIGURED" });
  });
});

describe("telegram export import", () => {
  const exportJson = (id: number, type = "public_channel"): string => JSON.stringify({
    name: "Test", type, id, messages: [
      { id: 1, type: "service", date: "2026-01-01T10:00:00", date_unixtime: "1767261600", action: "create_channel" },
      { id: 2, type: "message", date: "2026-01-02T10:00:00", date_unixtime: "1767348000", text: [{ type: "bold", text: "Hi" }, " there"], photo: "photos/a.jpg", photo_file_size: 42 },
      { id: 3, type: "message", date: "2026-01-03T10:00:00", date_unixtime: "1767434400", text: "vid", file: "video_files/a.mp4", media_type: "video_file", duration_seconds: 7, file_size: 99 },
    ] });
  const api = (): ReturnType<typeof fakeApi> => fakeApi({ getChat: () => ({ ok: true, result: { id: -1001234567890, type: "channel" } }) });
  const write = async (content: string): Promise<string> => { const [p] = await files("result.json"); await writeFile(p!, content); return p!; };

  it("imports a matching export and serves it when the reader is gone", async () => {
    const c = createTelegramConnector(env(), { fetch: api().fetchFn });
    expect(await c.importExport!(await write(exportJson(1234567890)))).toEqual({ imported: 2 });
    const entries = await createTelegramConnector(env(), { fetch: api().fetchFn }).readHistory!({ from: 0, to: 9e12 });
    expect(entries).toEqual([
      { remoteId: "2", publishedAt: 1767348000000, text: "Hi there", url: "https://t.me/test_channel_x/2", media: [{ kind: "photo", bytes: 42 }] },
      { remoteId: "3", publishedAt: 1767434400000, text: "vid", url: "https://t.me/test_channel_x/3", media: [{ kind: "video", durationSeconds: 7, bytes: 99 }] },
    ]);
  });

  describe("telegram account statistics", () => {
    it.each([123, 0])("returns an actually reported follower count %i without publishing credentials", async (followers) => {
      const { reader, state } = fakeReader([]);
      reader.readFollowers = async () => followers;
      const fetch = vi.fn();
      clock = 123456;
      const c = createTelegramConnector(env({ ...READER, bot_token: "" }), { readerFactory: () => reader, fetch });
      expect(await c.readAccountStats!()).toEqual({ takenAt: 123456, followers });
      expect(state.closed).toBe(1);
      expect(fetch).not.toHaveBeenCalled();
    });

    it.each([undefined, -1, NaN, 1.5])("missing/invalid followers (%s) do not disable post metrics", async (followers) => {
      const { reader } = fakeReader([{ messageId: 1, date: 1, text: "post", media: [], views: 10 }]);
      reader.readFollowers = async () => followers;
      const c = createTelegramConnector(env(READER), { readerFactory: () => reader });
      await expect(c.readAccountStats!()).rejects.toMatchObject({ code: "SOCIAL_TELEGRAM_FOLLOWERS_UNAVAILABLE" });
      expect(await c.readStats!({ from: 0, to: 2 })).toEqual([{ remoteId: "1", takenAt: clock, metrics: { views: 10 } }]);
    });

    it("uses fixed reasons for missing credentials and reader failure, without exposing library text", async () => {
      await expect(createTelegramConnector(env(), {}).readAccountStats!())
        .rejects.toMatchObject({ code: "SOCIAL_TELEGRAM_READER_NOT_CONFIGURED" });
      const { reader, state } = fakeReader([]);
      reader.readFollowers = async () => { throw new TelegramReaderError("session_lost"); };
      const c = createTelegramConnector(env(READER), { readerFactory: () => reader });
      await expect(c.readAccountStats!()).rejects.toMatchObject({ code: "SOCIAL_TELEGRAM_READER_SESSION_LOST" });
      reader.readFollowers = async () => { throw new Error(SESSION); };
      await expect(c.readAccountStats!()).rejects.toMatchObject({ code: "SOCIAL_CONNECTOR_ERROR" });
      expect(state.closed).toBe(2);
    });
  });

  it("history uses the export while health shows degraded history and unavailable statistics", async () => {
    const h = { getMe: () => ({ ok: true, result: { id: 5, is_bot: true } }), getChat: () => ({ ok: true, result: { id: -1001234567890, type: "channel" } }),
      getChatMember: () => ({ ok: true, result: { status: "administrator", can_post_messages: true } }) };
    const { reader } = fakeReader([], { checkError: new TelegramReaderError("session_lost") });
    const options = { fetch: fakeApi(h).fetchFn, readerFactory: () => reader };
    await createTelegramConnector(env(READER), options).importExport!(await write(exportJson(1234567890)));
    const report = await createTelegramConnector(env(READER), options).health!();
    expect(report.capabilities.history).toEqual({ state: "degraded", code: "SOCIAL_TELEGRAM_READER_SESSION_LOST" });
    expect(report.capabilities.statistics).toEqual({ state: "unavailable", code: "SOCIAL_TELEGRAM_READER_SESSION_LOST" });
  });

  it("rejects another channel, a non-channel and garbage with fixed codes and no path leak", async () => {
    const c = createTelegramConnector(env(), { fetch: api().fetchFn });
    const wrong = await write(exportJson(999));
    await expect(c.importExport!(wrong)).rejects.toMatchObject({ code: "SOCIAL_TELEGRAM_EXPORT_MISMATCH" });
    await expect(c.importExport!(await write(exportJson(1234567890, "personal_chat")))).rejects.toMatchObject({ code: "SOCIAL_TELEGRAM_EXPORT_MISMATCH" });
    const garbage = await write("not json");
    const error = await c.importExport!(garbage).catch((e: Error) => e);
    expect(error).toMatchObject({ code: "SOCIAL_TELEGRAM_EXPORT_INVALID" });
    expect(String((error as Error).message)).not.toContain(garbage);
    await expect(c.importExport!("/no/such/file.json")).rejects.toMatchObject({ code: "SOCIAL_TELEGRAM_EXPORT_INVALID" });
  });

  it("a numeric channel setting is matched without asking the bot", async () => {
    const a = api();
    const c = createTelegramConnector(env({}, "-1001234567890"), { fetch: a.fetchFn });
    expect(await c.importExport!(await write(exportJson(1234567890)))).toEqual({ imported: 2 });
    expect(a.calls).toHaveLength(0);
  });

  it("numeric export fallback works without bot or reader credentials and reports degraded history", async () => {
    const c = createTelegramConnector(env({ bot_token: "" }, "-1001234567890"), { fetch: api().fetchFn });
    await c.importExport!(await write(exportJson(1234567890)));
    expect(await c.readHistory!({ from: 0, to: 9e12 })).toHaveLength(2);
    expect((await c.health!()).capabilities).toMatchObject({
      publishing: { state: "not_configured" }, history: { state: "degraded" }, statistics: { state: "not_configured" },
    });
  });

  it("rejects malformed entries atomically without replacing a valid import", async () => {
    const c = createTelegramConnector(env({}, "-1001234567890"), {});
    await c.importExport!(await write(exportJson(1234567890)));
    const malformed = JSON.parse(exportJson(1234567890)) as { messages: Record<string, unknown>[] };
    malformed.messages[2]!["date_unixtime"] = "broken";
    await expect(c.importExport!(await write(JSON.stringify(malformed))))
      .rejects.toMatchObject({ code: "SOCIAL_TELEGRAM_EXPORT_INVALID" });
    expect(await c.readHistory!({ from: 0, to: 9e12 })).toHaveLength(2);
  });
});
