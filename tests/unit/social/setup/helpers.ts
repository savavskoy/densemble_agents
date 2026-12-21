import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { request } from "node:https";
import { join } from "node:path";
import { afterAll, expect } from "vitest";
import { createSecretsFile } from "../../../../src/modules/social/setup/secrets-file.js";
import type { FetchFn, Output, Prompt, SecretsStore, SetupDeps } from "../../../../src/modules/social/setup/types.js";
import { SetupAborted } from "../../../../src/modules/social/setup/types.js";

export const NOW = Date.UTC(2026, 11, 5, 10, 0, 0);

export interface Asked { question: string; hidden: boolean }

/** Prompt that answers from a queue; throws if the command asks more than scripted. */
export function scripted(answers: string[]): { prompt: Prompt; asked: Asked[]; left(): number } {
  const asked: Asked[] = [];
  const queue = [...answers];
  const prompt: Prompt = async (question, options) => {
    asked.push({ question, hidden: options?.hidden === true });
    const next = queue.shift();
    if (next === undefined) throw new SetupAborted();
    return next;
  };
  return { prompt, asked, left: () => queue.length };
}

export function capture(): { out: Output; lines: string[]; text(): string } {
  const lines: string[] = [];
  return { out: { line: (t) => lines.push(t), warn: (t) => lines.push(t) }, lines, text: () => lines.join("\n") };
}

export interface Call { url: string; method: string; body: string }
type Route = (call: Call) => Response | undefined | Promise<Response | undefined>;

/** Routes by URL prefix in order; unmatched requests fail the test (no live calls). */
export function routedFetch(routes: [string, Route][]): { fetch: FetchFn; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn: FetchFn = async (input, init) => {
    const call: Call = { url: input, method: (init?.method ?? "GET").toUpperCase(), body: typeof init?.body === "string" ? init.body : "" };
    calls.push(call);
    for (const [prefix, route] of routes) {
      if (!input.startsWith(prefix)) continue;
      const response = await route(call);
      if (response !== undefined) return response;
    }
    throw new Error(`unexpected request ${input.split("?")[0]}`);
  };
  return { fetch: fetchFn, calls };
}

export const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const scratch: string[] = [];
afterAll(async () => { await Promise.all(scratch.map((path) => rm(path, { recursive: true, force: true }))); });
export async function tempDir(): Promise<string> {
  const path = join(import.meta.dirname, `.setup-test-${randomUUID()}`);
  await mkdir(path);
  scratch.push(path);
  return path;
}

let tlsOptions: Promise<{ hostname: string; tlsCert: string; tlsKey: string }> | undefined;
export function testTls() {
  return tlsOptions ??= (async () => {
    const dir = await tempDir();
    const tlsCert = join(dir, "cert.pem");
    const tlsKey = join(dir, "key.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-keyout", tlsKey, "-out", tlsCert, "-subj", "/CN=threads.test"], { stdio: "ignore" });
    return { hostname: "threads.test", tlsCert, tlsKey };
  })();
}

export async function fileStore(initial?: unknown): Promise<{ store: SecretsStore; path: string; read(): Promise<Record<string, unknown>> }> {
  const path = join(await tempDir(), "secrets.local.json");
  if (initial !== undefined) await writeFile(path, JSON.stringify(initial, null, 2) + "\n");
  return { store: createSecretsFile(path), path, read: async () => JSON.parse(await readFile(path, "utf8")) as Record<string, unknown> };
}

export async function socialSecrets(path: string): Promise<Record<string, string>> {
  const root = JSON.parse(await readFile(path, "utf8")) as { modules?: { social?: Record<string, string> } };
  return root.modules?.social ?? {};
}

/** Opens the "browser": calls the local redirect with the given query once the authorize URL is known. */
export function browserReturning(query: (state: string) => string, seen: { url?: string } = {}): SetupDeps["openBrowser"] {
  return async (url) => {
    seen.url = url;
    const parsed = new URL(url);
    const redirect = parsed.searchParams.get("redirect_uri") as string;
    const state = parsed.searchParams.get("state") as string;
    const callback = new URL(`${redirect}?${query(state)}`);
    if (callback.protocol === "https:") {
      const req = request(callback, { rejectUnauthorized: false, lookup: (_host, _options, done) => done(null, [{ address: "127.0.0.1", family: 4 }]) }, (res) => res.resume());
      req.on("error", () => undefined);
      req.end();
    } else void fetch(callback).then((r) => r.arrayBuffer()).catch(() => undefined);
  };
}

export function expectNoSecrets(text: string, secrets: string[]): void {
  for (const secret of secrets) expect(text.includes(secret), "a secret value leaked into output").toBe(false);
}
