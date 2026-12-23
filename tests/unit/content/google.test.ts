import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, describe, expect, it } from "vitest";
import { contentSettingsSchema } from "../../../src/modules/content/settings.js";
import { GoogleSignIn, seal, sessionCookieValue, sessionPerson } from "../../../src/modules/content/web/google.js";
import { WebServer } from "../../../src/modules/content/web/server.js";
import { harness, OWNER, SASHA, twoSpaces, type Harness } from "./helpers.js";

const KEY = "k".repeat(43);
const SIGNIN_KEY = "o".repeat(43);
const CLIENT = "board-client.apps.googleusercontent.com";
const SECRET = "s3cret:with space";

interface Provider {
  issuer: string;
  /** Claims of the next ID token, besides iss/aud/nonce/exp; `null`: the token endpoint refuses the code. */
  next: Record<string, unknown> | null;
  /** The last token request, to check PKCE and the client's credentials. */
  last?: URLSearchParams & { authorization?: string | undefined };
  challenges: Map<string, { challenge: string; nonce: string }>;
  stop(): Promise<void>;
}

/** A stand-in for Google: keys, an authorization endpoint that signs in at once, a token endpoint. */
async function provider(): Promise<Provider> {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", state.issuer);
    const json = (body: unknown, status = 200) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
    if (url.pathname === "/jwks") return json({ keys: [jwk] });
    if (url.pathname === "/authorize") {
      const code = `code-${state.challenges.size + 1}`;
      state.challenges.set(code, { challenge: url.searchParams.get("code_challenge") ?? "", nonce: url.searchParams.get("nonce") ?? "" });
      const back = new URL(url.searchParams.get("redirect_uri") ?? "");
      back.searchParams.set("code", code);
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      response.writeHead(302, { location: back.href });
      return response.end();
    }
    if (url.pathname === "/token" && request.method === "POST") {
      let raw = "";
      request.on("data", (chunk: Buffer) => { raw += chunk.toString("utf8"); });
      request.on("end", () => {
        const form = Object.assign(new URLSearchParams(raw), { authorization: request.headers.authorization });
        state.last = form;
        const issued = state.challenges.get(form.get("code") ?? "");
        const verifier = form.get("code_verifier") ?? "";
        if (state.next === null || issued === undefined || createHash("sha256").update(verifier).digest("base64url") !== issued.challenge) {
          return json({ error: "invalid_grant" }, 400);
        }
        void new SignJWT({ nonce: issued.nonce, ...state.next }).setProtectedHeader({ alg: "RS256", kid: "k1" })
          .setSubject(String(state.next.sub ?? "user-1")).setIssuer(state.issuer).setAudience(CLIENT).setIssuedAt().setExpirationTime("5m").sign(privateKey)
          .then((idToken) => json({ id_token: idToken, access_token: "a", token_type: "Bearer" }));
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const state: Provider = {
    issuer: `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`,
    next: { email: SASHA.email, email_verified: true, name: "Sasha K" },
    challenges: new Map(),
    stop: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
  return state;
}

let idp: Provider | undefined;
let board: WebServer | undefined;
afterEach(async () => {
  await board?.stop();
  await idp?.stop();
  board = undefined;
  idp = undefined;
});

async function start(h: Harness, publicUrlOf = (port: number) => `http://localhost:${port}`): Promise<{ origin: string; idp: Provider; port: number }> {
  idp = await provider();
  const uiPath = join(h.dir, "ui.html");
  await writeFile(uiPath, "<!doctype html><title>Board</title>");
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const publicUrl = publicUrlOf(port);
  const client = new GoogleSignIn({ clientId: CLIENT, clientSecret: SECRET, redirectUri: `${publicUrl}/auth/callback`, key: SIGNIN_KEY,
    endpoints: { authorization: `${idp.issuer}/authorize`, token: `${idp.issuer}/token`, keys: `${idp.issuer}/jwks`, issuers: [idp.issuer] } });
  board = new WebServer({ host: "127.0.0.1", port, owner: OWNER, key: KEY, publicUrl, signIn: { client, sessionDays: 30, key: SIGNIN_KEY }, db: h.db,
    board: h.board, views: h.views, files: h.files, publisher: h.publisher, uiPath, record: () => undefined });
  await board.start();
  return { origin: publicUrl, idp, port };
}

/** The `name=value` of the cookie set by the response whose name starts with `prefix`. */
const cookieValue = (response: Response, prefix: string) =>
  response.headers.getSetCookie().find((line) => line.startsWith(prefix))?.split(";")[0] as string | undefined;

/** Sign-in as the provider's next person, following the redirects by hand to see each cookie. */
async function signIn(origin: string, back = ""): Promise<{ session: string | undefined; callback: Response }> {
  const login = await fetch(`${origin}/auth/login${back}`, { redirect: "manual" });
  expect(login.status).toBe(303);
  const flow = cookieValue(login, "content_signin_");
  expect(login.headers.getSetCookie()[0]).toMatch(/^content_signin_[\w-]{16,}=[^;]+; HttpOnly; SameSite=Lax; Path=\/; Max-Age=600$/);
  const authorize = await fetch(login.headers.get("location") ?? "", { redirect: "manual" });
  const callback = await fetch(authorize.headers.get("location") ?? "", { redirect: "manual", headers: { cookie: flow ?? "" } });
  return { session: cookieValue(callback, "content_session="), callback };
}

describe("board sign-in with Google", () => {
  it("lets a member in by verified email and shows only their spaces", async () => {
    const h = await harness();
    await twoSpaces(h);
    const { origin, idp: op } = await start(h);
    const denied = await fetch(`${origin}/api/me`);
    expect(denied.status).toBe(401);
    expect(await denied.json()).toMatchObject({ ok: false, code: "CONTENT_DENIED", login: "/auth/login" });

    const login = await fetch(`${origin}/auth/login`, { redirect: "manual" });
    const authorize = new URL(login.headers.get("location") ?? "");
    expect(Object.fromEntries(authorize.searchParams)).toMatchObject({ response_type: "code", client_id: CLIENT, scope: "openid email profile",
      redirect_uri: `${origin}/auth/callback`, code_challenge_method: "S256", prompt: "select_account" });

    const { session, callback } = await signIn(origin, "?back=%23p-abc");
    expect(callback.status).toBe(303);
    expect(callback.headers.get("location")).toBe("/#p-abc");
    expect(callback.headers.getSetCookie().join("\n")).toMatch(/content_session=[^;]+; HttpOnly; SameSite=Strict; Path=\/; Max-Age=2592000/);
    expect(op.last?.get("code_verifier")).toBeTruthy();
    expect(op.last?.get("client_secret")).toBe(SECRET);
    expect(op.last?.get("client_id")).toBe(CLIENT);
    const me = await (await fetch(`${origin}/api/me`, { headers: { cookie: session ?? "" } })).json() as any;
    expect(me).toMatchObject({ ok: true, auth: "google", owner: false, ownerName: "Owner", me: { email: SASHA.email, name: "Sasha K" } });
    expect(me.spaces.map((space: { name: string }) => space.name)).toEqual(["Vernadsky"]);
    // A member is not the owner: creating a space is refused.
    const created = await fetch(`${origin}/api/spaces`, { method: "POST", headers: { cookie: session ?? "", origin, "content-type": "application/json" },
      body: JSON.stringify({ name: "Mine", kind: "simple" }) });
    expect(created.status).toBe(403);
    // Logout forgets the session in the browser.
    const out = await fetch(`${origin}/auth/logout`, { method: "POST", headers: { cookie: session ?? "", origin } });
    expect(out.headers.getSetCookie()[0]).toMatch(/^content_session=; .*Max-Age=0/);
  });

  it("knows the owner by the owner's email, and a stranger sees no spaces", async () => {
    const h = await harness();
    await twoSpaces(h);
    const { origin, idp: op } = await start(h);
    op.next = { email: "Owner@Example.com", email_verified: true, name: "Someone else" };
    const owner = await signIn(origin);
    const me = await (await fetch(`${origin}/api/me`, { headers: { cookie: owner.session ?? "" } })).json() as any;
    expect(me).toMatchObject({ owner: true, me: { email: OWNER.email, name: "Owner" } });
    expect(me.spaces).toHaveLength(2);
    op.next = { email: "nobody@example.com", email_verified: true };
    const stranger = await signIn(origin);
    const seen = await (await fetch(`${origin}/api/me`, { headers: { cookie: stranger.session ?? "" } })).json() as any;
    expect(seen).toMatchObject({ owner: false, spaces: [], me: { name: "nobody" } });
  });

  it("refuses unverified email, a wrong state, a missing flow and a refused code", async () => {
    const h = await harness();
    const { origin, idp: op } = await start(h);
    op.next = { email: SASHA.email, email_verified: false };
    const unverified = await signIn(origin);
    expect(unverified.callback.status).toBe(401);
    expect(unverified.session).toBeUndefined();
    expect(await unverified.callback.text()).toContain("не підтвердив email");

    op.next = { email: SASHA.email, email_verified: true };
    const login = await fetch(`${origin}/auth/login`, { redirect: "manual" });
    const flow = cookieValue(login, "content_signin_") ?? "";
    const back = new URL((await fetch(login.headers.get("location") ?? "", { redirect: "manual" })).headers.get("location") ?? "");
    back.searchParams.set("state", "forged");
    expect((await fetch(back, { redirect: "manual", headers: { cookie: flow } })).status).toBe(401);
    const fresh = await fetch(`${origin}/auth/login`, { redirect: "manual" });
    const freshBack = (await fetch(fresh.headers.get("location") ?? "", { redirect: "manual" })).headers.get("location") ?? "";
    expect((await fetch(freshBack, { redirect: "manual" })).status).toBe(401); // no flow cookie: another browser
    op.next = { email: SASHA.email, email_verified: true, azp: "another-client" };
    expect((await signIn(origin)).callback.status).toBe(401);
    op.next = null;
    expect((await signIn(origin)).callback.status).toBe(401);
  });

  it("lets two tabs sign in at the same time", async () => {
    const h = await harness();
    const { origin } = await start(h);
    const [a, b] = [await fetch(`${origin}/auth/login`, { redirect: "manual" }), await fetch(`${origin}/auth/login`, { redirect: "manual" })];
    const jar = [cookieValue(a, "content_signin_"), cookieValue(b, "content_signin_")].join("; "); // one browser holds both
    const back = async (login: Response) => (await fetch(login.headers.get("location") ?? "", { redirect: "manual" })).headers.get("location") ?? "";
    const [backA, backB] = [await back(a), await back(b)];
    const second = await fetch(backB, { redirect: "manual", headers: { cookie: jar } });
    const first = await fetch(backA, { redirect: "manual", headers: { cookie: jar } });
    expect([first.status, second.status]).toEqual([303, 303]);
    expect(cookieValue(first, "content_session=")).toBeDefined();
  });

  it("on https names cookies __Host- and takes no plain-http Origin of the public host", async () => {
    const h = await harness();
    const { port } = await start(h, () => "https://board.example.test");
    const call = (path: string, method: string, headers: Record<string, string>) => new Promise<{ status: number; cookies: string[] }>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path, method, headers: { host: "board.example.test", ...headers } }, (res) => {
        res.resume();
        resolve({ status: res.statusCode ?? 0, cookies: ([] as string[]).concat(res.headers["set-cookie"] ?? []) });
      });
      req.on("error", reject);
      req.end();
    });
    const login = await call("/auth/login", "GET", {});
    expect(login.status).toBe(303);
    expect(login.cookies[0]).toMatch(/^__Host-content_signin_[\w-]+=[^;]+; HttpOnly; SameSite=Lax; Path=\/; Max-Age=600; Secure$/);
    const session = `__Host-content_session=${sessionCookieValue(SIGNIN_KEY, OWNER, 1)}`;
    expect((await call("/auth/logout", "POST", { cookie: session, origin: "http://board.example.test" })).status).toBe(403);
    const out = await call("/auth/logout", "POST", { cookie: session, origin: "https://board.example.test" });
    expect(out.status).toBe(200);
    expect(out.cookies[0]).toMatch(/^__Host-content_session=; .*Max-Age=0; Secure$/);
    // The unprefixed name is not read on https: a sibling subdomain cannot plant it.
    expect((await call("/api/me", "GET", { cookie: `content_session=${sessionCookieValue(SIGNIN_KEY, OWNER, 1)}` })).status).toBe(401);
    expect((await call("/api/me", "GET", { cookie: session })).status).toBe(200);
  });

  it("drops the keyed link, needs the board's Origin and rejects forged or expired sessions", async () => {
    const h = await harness();
    const { origin } = await start(h);
    const keyed = await fetch(`${origin}/?key=${KEY}`, { redirect: "manual" });
    expect(keyed.status).toBe(200);
    expect(keyed.headers.getSetCookie()).toEqual([]);
    expect(board?.link()).toBe(`${origin}/`);
    const forged = `content_session=${seal("x".repeat(43), "signin-session", { email: OWNER.email, name: "Owner" }, Date.now() + 60_000)}`;
    expect((await fetch(`${origin}/api/me`, { headers: { cookie: forged } })).status).toBe(401);
    // The board key of old keyed links makes no session.
    const fromBoardKey = `content_session=${sessionCookieValue(KEY, OWNER, 1)}`;
    expect((await fetch(`${origin}/api/me`, { headers: { cookie: fromBoardKey } })).status).toBe(401);
    const old = sessionCookieValue(SIGNIN_KEY, OWNER, 1, Date.now() - 2 * 86_400_000);
    expect(sessionPerson(SIGNIN_KEY, old)).toBeUndefined();
    expect((await fetch(`${origin}/api/me`, { headers: { cookie: `content_session=${old}` } })).status).toBe(401);
    const { session } = await signIn(origin);
    const foreign = await fetch(`${origin}/api/ideas`, { method: "POST", headers: { cookie: session ?? "", origin: "https://evil.example",
      "content-type": "application/json" }, body: JSON.stringify({ space: "x", title: "y" }) });
    expect(foreign.status).toBe(403);
  });

  it("shows a page when Google cannot be reached", async () => {
    const h = await harness();
    const { origin, idp: op } = await start(h);
    const login = await fetch(`${origin}/auth/login`, { redirect: "manual" });
    const flow = cookieValue(login, "content_signin_") ?? "";
    const back = (await fetch(login.headers.get("location") ?? "", { redirect: "manual" })).headers.get("location") ?? "";
    await op.stop();
    idp = undefined;
    const callback = await fetch(back, { redirect: "manual", headers: { cookie: flow } });
    expect(callback.status).toBe(502);
    expect(await callback.text()).toContain("зв&#39;язатися з Google");
  });
});

describe("content settings for a server board", () => {
  const google = { mode: "google", clientId: "123-abc.apps.googleusercontent.com" };
  it("needs an https public address, a Google client id and a real owner email with google", () => {
    expect(contentSettingsSchema.parse({}).auth).toEqual({ mode: "local" });
    expect(contentSettingsSchema.parse({ auth: {} }).auth).toEqual({ mode: "local" });
    const parsed = contentSettingsSchema.parse({ web: { publicUrl: "https://board.example.com/" }, auth: google, owner: { email: "o@example.com" } });
    expect(parsed.web.publicUrl).toBe("https://board.example.com");
    expect(parsed.auth).toMatchObject({ mode: "google", sessionDays: 30 });
    expect(contentSettingsSchema.safeParse({ auth: google, owner: { email: "o@example.com" } }).success).toBe(false);
    expect(contentSettingsSchema.safeParse({ web: { publicUrl: "https://board.example.com" }, auth: google }).success).toBe(false);
    expect(contentSettingsSchema.safeParse({ web: { publicUrl: "http://board.example.com" }, auth: google, owner: { email: "o@example.com" } }).success).toBe(false);
    expect(contentSettingsSchema.safeParse({ web: { publicUrl: "https://board.example.com/x" } }).success).toBe(false);
    expect(contentSettingsSchema.safeParse({ web: { publicUrl: "https://board.example.com" }, auth: { ...google, clientId: "GOCSPX-secret" },
      owner: { email: "o@example.com" } }).success).toBe(false);
  });
});
