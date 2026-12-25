import { describe, expect, it } from "vitest";
import { setupInstagram } from "../../../../src/modules/social/setup/instagram.js";
import { main } from "../../../../src/modules/social/setup/main.js";
import { showStatus } from "../../../../src/modules/social/setup/status.js";
import type { SetupDeps } from "../../../../src/modules/social/setup/types.js";
import { NOW, browserReturning, capture, expectNoSecrets, fileStore, json, routedFetch, scripted, socialSecrets, testTls } from "./helpers.js";
import type { Call } from "./helpers.js";

const APP_ID = "9876543210";
const APP_SECRET = "fake-ig-app-secret-0000";
const SHORT = "IG-SHORT-LIVED-FAKE";
const LONG = "IG-LONG-LIVED-FAKE-TOKEN";
const DAY = 86_400_000;

async function setup(answers: string[], routes: Parameters<typeof routedFetch>[0], openBrowser: SetupDeps["openBrowser"], initial?: unknown) {
  const files = await fileStore(initial);
  const net = routedFetch(routes);
  const script = scripted(answers);
  const output = capture();
  const deps: SetupDeps = { fetch: net.fetch, prompt: script.prompt, openBrowser, clock: { now: () => NOW }, secrets: files.store, out: output.out, callback: { timeoutMs: 5_000, ...await testTls() } };
  return { files, net, script, output, deps };
}

const form = (call: Call): URLSearchParams => new URLSearchParams(call.body);

function instagramRoutes(me: Record<string, unknown> = { id: "app-scoped-1", user_id: "17841400000000001", username: "maxitalk", account_type: "BUSINESS" },
  short: unknown = { data: [{ access_token: SHORT, user_id: "app-scoped-1", permissions: "instagram_business_basic" }] }): Parameters<typeof routedFetch>[0] {
  return [
    ["https://api.instagram.com/oauth/access_token", (call) => form(call).get("code") === "CODE1" ? json(short) : json({}, 400)],
    ["https://graph.instagram.com/access_token?", (call) => new URL(call.url).searchParams.get("grant_type") === "ig_exchange_token"
      ? json({ access_token: LONG, token_type: "bearer", expires_in: 5_184_000 }) : json({}, 400)],
    ["https://graph.instagram.com/v27.0/me?", () => json(me)],
  ];
}

describe("social-setup instagram", () => {
  it("runs Business Login, exchanges twice, checks a professional account and saves the secrets", async () => {
    const seen: { url?: string } = {};
    const { files, net, script, output, deps } = await setup([APP_ID, APP_SECRET], instagramRoutes(), browserReturning((s) => `code=CODE1%23_&state=${s}`, seen));
    await setupInstagram(deps, "ig");
    expect(await socialSecrets(files.path)).toEqual({
      ig_access_token: LONG, ig_user_id: "17841400000000001", ig_token_issued_at: String(NOW), ig_token_expires_at: String(NOW + 60 * DAY),
      ig_app_id: APP_ID, ig_app_secret: APP_SECRET, ig_account_type: "BUSINESS",
    });
    const authorize = new URL(seen.url as string);
    expect(authorize.origin + authorize.pathname).toBe("https://www.instagram.com/oauth/authorize");
    expect(authorize.searchParams.get("scope")).toBe("instagram_business_basic,instagram_business_content_publish,instagram_business_manage_comments,instagram_business_manage_insights");
    expect(authorize.searchParams.get("redirect_uri")).toMatch(/^https:\/\/threads\.test:\d+\/callback$/);
    expect(form(net.calls[0]!).get("client_secret")).toBe(APP_SECRET);
    expect(form(net.calls[0]!).get("grant_type")).toBe("authorization_code");
    expect(new URL(net.calls[2]!.url).searchParams.get("fields")).toBe("id,user_id,username,account_type");
    expect(output.text()).toContain("@maxitalk");
    expect(script.asked.map((a) => a.hidden)).toEqual([false, true]);
    expectNoSecrets(output.text() + script.asked.map((a) => a.question).join("\n"), [APP_SECRET, SHORT, LONG]);
  });

  it("accepts a flat code-exchange answer matching the professional account id", async () => {
    const routes = instagramRoutes(undefined, { access_token: SHORT, user_id: 17841400000000001n.toString(), permissions: [] });
    const { files, deps } = await setup([APP_ID, APP_SECRET], routes, browserReturning((s) => `code=CODE1&state=${s}`));
    await setupInstagram(deps, "ig");
    expect((await socialSecrets(files.path))["ig_user_id"]).toBe("17841400000000001");
  });

  it("refuses a personal account with the fix and saves nothing", async () => {
    const routes = instagramRoutes({ id: "app-scoped-1", user_id: "17841400000000001", username: "me", account_type: "PERSONAL" });
    const { files, deps } = await setup([APP_ID, APP_SECRET], routes, browserReturning((s) => `code=CODE1&state=${s}`));
    await expect(setupInstagram(deps, "ig")).rejects.toThrow(/особистий.*Перейти на професійний/);
    expect(await files.store.names()).toEqual([]);
  });

  it("refuses another token owner, a rejected code and an HTTP callback without saving", async () => {
    const other = await setup([APP_ID, APP_SECRET], instagramRoutes(), browserReturning((s) => `code=CODE1&state=${s}`), { modules: { social: { ig_user_id: "another" } } });
    await expect(setupInstagram(other.deps, "ig")).rejects.toThrow(/інший обліковий запис Instagram/);
    expect(await socialSecrets(other.files.path)).toEqual({ ig_user_id: "another" });
    const mismatch = await setup([APP_ID, APP_SECRET], instagramRoutes({ id: "x", user_id: "17841400000000009", account_type: "BUSINESS" }), browserReturning((s) => `code=CODE1&state=${s}`));
    await expect(setupInstagram(mismatch.deps, "ig")).rejects.toThrow(/не підтвердив/);
    const bad = await setup([APP_ID, APP_SECRET], instagramRoutes(), browserReturning((s) => `code=BAD&state=${s}`));
    await expect(setupInstagram(bad.deps, "ig")).rejects.toThrow(/Instagram відхилив/);
    const http = await setup([APP_ID, APP_SECRET], instagramRoutes(), async () => { throw new Error("must not open"); });
    http.deps.callback = { timeoutMs: 50 };
    await expect(setupInstagram(http.deps, "ig")).rejects.toThrow(/HTTPS callback/);
    for (const run of [mismatch, bad, http]) expect(await run.files.store.names()).toEqual([]);
  });

  it("is a social-setup command, and status tells Instagram from Threads by its marker", async () => {
    const output = capture();
    expect(await main(["--help"], { out: output.out })).toBe(0);
    expect(output.text()).toContain("social-setup instagram <accountId>");
    const { store } = await fileStore({ modules: { social: {
      ig_access_token: "IG-VALUE", ig_user_id: "1", ig_token_issued_at: String(NOW), ig_token_expires_at: String(NOW + 30 * DAY), ig_account_type: "BUSINESS",
      th_access_token: "TH-VALUE", th_user_id: "2", th_token_issued_at: String(NOW), th_token_expires_at: String(NOW + 30 * DAY),
    } } });
    const status = capture();
    await showStatus({ fetch: async () => { throw new Error("offline"); }, prompt: async () => "", openBrowser: async () => undefined, clock: { now: () => NOW }, secrets: store, out: status.out });
    expect(status.text()).toContain("Обліковий запис ig (instagram)");
    expect(status.text()).toContain("Обліковий запис th (threads)");
    expect(status.text()).toContain("є       ig_account_type");
    expectNoSecrets(status.text(), ["IG-VALUE", "TH-VALUE"]);
  });
});
