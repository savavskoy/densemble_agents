import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { z } from "zod";
import { ContentError } from "../model/reasons.js";
import type { Person } from "../model/types.js";

const FLOW_MS = 10 * 60_000;
const TIMEOUT_MS = 10_000;

/** Google's sign-in endpoints (https://accounts.google.com/.well-known/openid-configuration). Tests pass their own. */
export const GOOGLE = {
  authorization: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  keys: "https://www.googleapis.com/oauth2/v3/certs",
  /** Google signs ID tokens with either form of its issuer. */
  issuers: ["https://accounts.google.com", "accounts.google.com"],
};
export type GoogleEndpoints = typeof GOOGLE;

const tokenSchema = z.object({ id_token: z.string().min(1) });
const flowSchema = z.object({ state: z.string(), nonce: z.string(), verifier: z.string(), back: z.string() }).strict();
const sessionSchema = z.object({ email: z.string().email(), name: z.string() }).strict();

/** A value signed with a key for one purpose, with its expiry: `<payload>.<mac>`, both base64url. */
export function seal(key: string, purpose: string, value: unknown, expiresAt: number): string {
  const body = Buffer.from(JSON.stringify({ value, expiresAt })).toString("base64url");
  return `${body}.${mac(key, purpose, body)}`;
}

export function unseal(key: string, purpose: string, sealed: string, now = Date.now()): unknown {
  const [body, given, extra] = sealed.split(".");
  if (body === undefined || given === undefined || extra !== undefined) return undefined;
  const expected = Buffer.from(mac(key, purpose, body));
  const actual = Buffer.from(given);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { value?: unknown; expiresAt?: unknown };
    return typeof parsed.expiresAt === "number" && parsed.expiresAt > now ? parsed.value : undefined;
  } catch { return undefined; }
}

function mac(key: string, purpose: string, body: string): string {
  return createHmac("sha256", key).update(`${purpose}.${body}`).digest("base64url");
}

/** Where to land after sign-in: the board, or a post, idea or the calendar by its `#…` link. */
export function backTo(hash: string | null): string {
  return hash !== null && /^#[A-Za-z0-9_-]{1,80}$/.test(hash) ? `/${hash}` : "/";
}

export interface GoogleOptions {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** Signs the flow cookie; the server signs sessions with the same key. */
  key: string;
  endpoints?: GoogleEndpoints;
}

/**
 * Google sign-in: the authorization code flow with PKCE, `state` and `nonce`, the ID token checked against Google's
 * keys. A person is known by their verified Google email; nothing else of the Google account is kept.
 */
export class GoogleSignIn {
  private keys: JWTVerifyGetKey | undefined;

  private readonly options: GoogleOptions;
  private readonly endpoints: GoogleEndpoints;

  constructor(options: GoogleOptions) {
    this.options = options;
    this.endpoints = options.endpoints ?? GOOGLE;
  }

  /** Google's sign-in address and the signed flow to keep in a short-lived cookie until the callback. */
  begin(back: string, now = Date.now()): { location: string; flow: string; state: string } {
    const state = randomBytes(16).toString("base64url");
    const nonce = randomBytes(16).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const location = new URL(this.endpoints.authorization);
    for (const [name, value] of Object.entries({
      response_type: "code", client_id: this.options.clientId, redirect_uri: this.options.redirectUri, scope: "openid email profile",
      state, nonce, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
      // Someone with several Google accounts picks the one the owner added.
      prompt: "select_account",
    })) location.searchParams.set(name, value);
    return { location: location.href, flow: seal(this.options.key, "signin-flow", { state, nonce, verifier, back }, now + FLOW_MS), state };
  }

  /** The callback: the person who signed in and where they were going. Any mismatch is `CONTENT_SIGNIN_FAILED`. */
  async finish(query: URLSearchParams, flowCookie: string | undefined, now = Date.now()): Promise<{ person: Person; back: string }> {
    const flow = flowSchema.safeParse(flowCookie === undefined ? undefined : unseal(this.options.key, "signin-flow", flowCookie, now));
    const code = query.get("code");
    if (!flow.success || code === null || !same(query.get("state") ?? "", flow.data.state)) throw new ContentError("CONTENT_SIGNIN_FAILED");
    const idToken = await this.exchange(code, flow.data.verifier);
    this.keys ??= createRemoteJWKSet(new URL(this.endpoints.keys), { timeoutDuration: TIMEOUT_MS });
    let claims;
    try {
      ({ payload: claims } = await jwtVerify(idToken, this.keys, {
        issuer: this.endpoints.issuers, audience: this.options.clientId, currentDate: new Date(now), clockTolerance: 60,
        algorithms: ["RS256"], requiredClaims: ["sub", "iat", "exp"],
      }));
    } catch {
      throw new ContentError("CONTENT_SIGNIN_FAILED");
    }
    // OpenID Connect Core 3.1.3.7: an `azp`, when present, is this client.
    if (claims.nonce !== flow.data.nonce || (claims.azp !== undefined && claims.azp !== this.options.clientId)) {
      throw new ContentError("CONTENT_SIGNIN_FAILED");
    }
    const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
    if (claims.email_verified !== true || !z.string().email().safeParse(email).success) throw new ContentError("CONTENT_SIGNIN_EMAIL");
    const name = typeof claims.name === "string" && claims.name.trim() !== "" ? claims.name.trim().slice(0, 80) : email.split("@")[0] as string;
    return { person: { kind: "person", email, name }, back: flow.data.back };
  }

  private async exchange(code: string, verifier: string): Promise<string> {
    const { clientId, clientSecret, redirectUri } = this.options;
    const body = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier,
      client_id: clientId, client_secret: clientSecret });
    let response: Response;
    try {
      response = await fetch(this.endpoints.token, { method: "POST", body, signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" } });
    } catch {
      throw new ContentError("CONTENT_SIGNIN_UNAVAILABLE");
    }
    try {
      if (!response.ok) throw new Error("token");
      return tokenSchema.parse(await response.json()).id_token;
    } catch {
      throw new ContentError("CONTENT_SIGNIN_FAILED");
    }
  }
}

/** The signed-in person in a session cookie, valid for `days`. */
export function sessionCookieValue(key: string, person: Person, days: number, now = Date.now()): string {
  return seal(key, "signin-session", { email: person.email, name: person.name }, now + days * 86_400_000);
}

export function sessionPerson(key: string, value: string, now = Date.now()): Person | undefined {
  const parsed = sessionSchema.safeParse(unseal(key, "signin-session", value, now));
  return parsed.success ? { kind: "person", ...parsed.data } : undefined;
}

function same(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
