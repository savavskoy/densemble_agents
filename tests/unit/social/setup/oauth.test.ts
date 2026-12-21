import { describe, expect, it } from "vitest";
import { setupLinkedIn } from "../../../../src/modules/social/setup/linkedin.js";
import { setupThreads } from "../../../../src/modules/social/setup/threads.js";
import type { SetupDeps } from "../../../../src/modules/social/setup/types.js";
import { NOW, browserReturning, capture, expectNoSecrets, fileStore, json, routedFetch, scripted, socialSecrets, testTls } from "./helpers.js";
import type { Call } from "./helpers.js";

const APP_ID = "1234567890";
const APP_SECRET = "fake-app-secret-0000";
const SHORT = "SHORT-LIVED-FAKE";
const LONG = "LONG-LIVED-FAKE-TOKEN";
const DAY = 86_400_000;

async function setup(answers: string[], routes: Parameters<typeof routedFetch>[0], openBrowser: SetupDeps["openBrowser"], initial?: unknown, timeoutMs = 5_000) {
  const files = await fileStore(initial);
  const net = routedFetch(routes);
  const script = scripted(answers);
  const output = capture();
  const deps: SetupDeps = { fetch: net.fetch, prompt: script.prompt, openBrowser, clock: { now: () => NOW }, secrets: files.store, out: output.out, callback: { timeoutMs, ...await testTls() } };
  return { files, net, script, output, deps };
}

const form = (call: Call): URLSearchParams => new URLSearchParams(call.body);

function threadsRoutes(): Parameters<typeof routedFetch>[0] {
  return [["https://graph.threads.com/", (call) => {
    if (call.url.endsWith("/oauth/access_token")) return form(call).get("code") === "CODE1" ? json({ access_token: SHORT, user_id: 4242 }) : json({}, 400);
    if (call.url.startsWith("https://graph.threads.com/access_token?")) return json({ access_token: LONG, token_type: "bearer", expires_in: 5_184_000 });
    if (call.url.startsWith("https://graph.threads.com/v1.0/me?")) return json({ id: "4242", username: "test-owner" });
    return undefined;
  }]];
}

describe("social-setup threads", () => {
  it("runs the browser flow, exchanges twice and saves the documented secrets", async () => {
    const seen: { url?: string } = {};
    const { files, net, script, output, deps } = await setup([APP_ID, APP_SECRET], threadsRoutes(), browserReturning((s) => `code=CODE1%23_&state=${s}`, seen));
    await setupThreads(deps, "th");
    expect(await socialSecrets(files.path)).toEqual({
      th_access_token: LONG, th_user_id: "4242", th_token_issued_at: String(NOW), th_token_expires_at: String(NOW + 60 * DAY),
      th_app_id: APP_ID, th_app_secret: APP_SECRET,
    });
    const authorize = new URL(seen.url as string);
    expect(authorize.origin + authorize.pathname).toBe("https://threads.com/oauth/authorize");
    expect(authorize.searchParams.get("scope")).toBe("threads_basic,threads_content_publish,threads_manage_insights");
    expect(authorize.searchParams.get("redirect_uri")).toMatch(/^https:\/\/threads\.test:\d+\/callback$/);
    expect(authorize.searchParams.get("state")!.length).toBeGreaterThanOrEqual(30);
    expect(form(net.calls[0]!).get("client_secret")).toBe(APP_SECRET);
    expect(script.asked.map((a) => a.hidden)).toEqual([false, true]);
    expectNoSecrets(output.text() + script.asked.map((a) => a.question).join("\n"), [APP_SECRET, SHORT, LONG]);
  });

  it("rejects a state mismatch and saves nothing", async () => {
    const { files, net, deps } = await setup([APP_ID, APP_SECRET], threadsRoutes(), browserReturning(() => "code=CODE1&state=forged"));
    await expect(setupThreads(deps, "th")).rejects.toThrow(/state/);
    expect(net.calls).toHaveLength(0);
    expect(await files.store.names()).toEqual([]);
  });

  it("times out when the browser never comes back", async () => {
    const { files, deps } = await setup([APP_ID, APP_SECRET], threadsRoutes(), async () => undefined, undefined, 60);
    await expect(setupThreads(deps, "th")).rejects.toThrow(/Час очікування/);
    expect(await files.store.names()).toEqual([]);
  });

  it("reports a denied authorization", async () => {
    const { deps } = await setup([APP_ID, APP_SECRET], threadsRoutes(), browserReturning((s) => `error=access_denied&state=${s}`));
    await expect(setupThreads(deps, "th")).rejects.toThrow(/Доступ не надано/);
  });

  it("a rejected code exchange saves nothing and does not show the answer", async () => {
    const { files, deps } = await setup([APP_ID, APP_SECRET], threadsRoutes(), browserReturning((s) => `code=BAD&state=${s}`));
    await expect(setupThreads(deps, "th")).rejects.toThrow(/Threads відхилив/);
    expect(await files.store.names()).toEqual([]);
  });

  it("a re-run (renewal) replaces the token and keeps app credentials on Enter", async () => {
    const initial = { modules: { social: { th_access_token: "OLD", th_app_id: APP_ID, th_app_secret: APP_SECRET, th_token_expires_at: "1" } } };
    const { files, deps } = await setup(["", ""], threadsRoutes(), browserReturning((s) => `code=CODE1&state=${s}`), initial);
    await setupThreads(deps, "th");
    const saved = await socialSecrets(files.path);
    expect(saved["th_access_token"]).toBe(LONG);
    expect(saved["th_token_expires_at"]).toBe(String(NOW + 60 * DAY));
    expect(saved["th_app_secret"]).toBe(APP_SECRET);
  });

  it("a fixed --port is used for the redirect", async () => {
    const seen: { url?: string } = {};
    const free = 41_731 + Math.floor(Math.random() * 1000);
    const { deps } = await setup([APP_ID, APP_SECRET], threadsRoutes(), browserReturning((s) => `code=CODE1&state=${s}`, seen));
    deps.callback = { ...deps.callback, port: free, timeoutMs: 5_000 };
    await setupThreads(deps, "th");
    expect(new URL(seen.url as string).searchParams.get("redirect_uri")).toBe(`https://threads.test:${free}/callback`);
  });

  it("refuses unsupported HTTP callbacks without opening the browser or saving", async () => {
    const { files, net, deps } = await setup([APP_ID, APP_SECRET], threadsRoutes(), async () => { throw new Error("must not open"); });
    deps.callback = { timeoutMs: 50 };
    await expect(setupThreads(deps, "th")).rejects.toThrow(/HTTPS callback/);
    expect(net.calls).toHaveLength(0);
    expect(await files.store.names()).toEqual([]);
  });

  it("does not replace an account with a different token owner", async () => {
    const initial = { modules: { social: { th_user_id: "another-person" } } };
    const { files, deps } = await setup([APP_ID, APP_SECRET], threadsRoutes(), browserReturning((s) => `code=CODE1&state=${s}`), initial);
    await expect(setupThreads(deps, "th")).rejects.toThrow(/інший Threads/);
    expect(await socialSecrets(files.path)).toEqual({ th_user_id: "another-person" });
  });

  it("rejects disagreement between the code exchange and long-lived token owner", async () => {
    const routes = threadsRoutes();
    routes.unshift(["https://graph.threads.com/v1.0/me?", () => json({ id: "wrong-person" })]);
    const { files, deps } = await setup([APP_ID, APP_SECRET], routes, browserReturning((s) => `code=CODE1&state=${s}`));
    await expect(setupThreads(deps, "th")).rejects.toThrow(/не підтвердив/);
    expect(await files.store.names()).toEqual([]);
  });

  it("uses the exact profile string when the exchange returns an unsafe integer", async () => {
    const routes = threadsRoutes();
    routes.unshift(["https://graph.threads.com/oauth/access_token", () => json({ access_token: SHORT, user_id: 17841405793187219 })]);
    routes.unshift(["https://graph.threads.com/v1.0/me?", () => json({ id: "17841405793187219" })]);
    const { files, deps } = await setup([APP_ID, APP_SECRET], routes, browserReturning((s) => `code=CODE1&state=${s}`));
    await setupThreads(deps, "th");
    expect((await socialSecrets(files.path))["th_user_id"]).toBe("17841405793187219");
  });
});

const CLIENT_ID = "li-client-fake";
const CLIENT_SECRET = "li-secret-fake-0000";
const LI_TOKEN = "LI-ACCESS-FAKE";

function linkedinRoutes(): Parameters<typeof routedFetch>[0] {
  return [
    ["https://www.linkedin.com/oauth/v2/accessToken", (call) => form(call).get("code") === "CODE2" ? json({ access_token: LI_TOKEN, expires_in: 5_184_000 }) : json({}, 400)],
    ["https://api.linkedin.com/v2/userinfo", () => json({ sub: "person-fake-1", name: "Ім'я Прізвище", given_name: "Ім'я", family_name: "Прізвище" })],
  ];
}

describe("social-setup linkedin", () => {
  it("authorizes with the three scopes, saves token and person id, reports the displayName", async () => {
    const seen: { url?: string } = {};
    const { files, net, script, output, deps } = await setup([CLIENT_ID, CLIENT_SECRET], linkedinRoutes(), browserReturning((s) => `code=CODE2&state=${s}`, seen));
    await setupLinkedIn(deps, "li");
    expect(await socialSecrets(files.path)).toEqual({
      li_access_token: LI_TOKEN, li_person_id: "person-fake-1", li_expires_at: String(NOW + 60 * DAY), li_client_id: CLIENT_ID, li_client_secret: CLIENT_SECRET,
    });
    expect(new URL(seen.url as string).searchParams.get("scope")).toBe("openid profile w_member_social");
    expect(net.calls.at(-1)?.url).toBe("https://api.linkedin.com/v2/userinfo");
    expect(output.text()).toContain('displayName: "Ім\'я Прізвище"');
    expect(script.asked.map((a) => a.hidden)).toEqual([false, true]);
    expectNoSecrets(output.text(), [CLIENT_SECRET, LI_TOKEN]);
  });

  it("state mismatch, timeout and a bad token exchange save nothing", async () => {
    for (const [browser, message] of [
      [browserReturning(() => "code=CODE2&state=forged"), /state/],
      [async () => undefined, /Час очікування/],
      [browserReturning((s) => `code=NOPE&state=${s}`), /LinkedIn відхилив/],
    ] as const) {
      const { files, deps } = await setup([CLIENT_ID, CLIENT_SECRET], linkedinRoutes(), browser, undefined, 80);
      await expect(setupLinkedIn(deps, "li")).rejects.toThrow(message);
      expect(await files.store.names()).toEqual([]);
    }
  });

  it("does not silently replace an existing LinkedIn identity", async () => {
    const { files, deps } = await setup([CLIENT_ID, CLIENT_SECRET], linkedinRoutes(), browserReturning((s) => `code=CODE2&state=${s}`),
      { modules: { social: { li_person_id: "another-person" } } });
    await expect(setupLinkedIn(deps, "li")).rejects.toThrow(/інший LinkedIn/);
    expect(await socialSecrets(files.path)).toEqual({ li_person_id: "another-person" });
  });

  it("refuses an account id configured for another network before prompting", async () => {
    const { files, script, deps } = await setup([], linkedinRoutes(), async () => undefined);
    deps.knownAccounts = [{ id: "th", network: "threads" }];
    await expect(setupLinkedIn(deps, "th")).rejects.toThrow(/іншій мережі/);
    expect(script.asked).toHaveLength(0);
    expect(await files.store.names()).toEqual([]);
  });
});
