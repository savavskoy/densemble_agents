import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { setupTikTok } from "../../../../src/modules/social/setup/tiktok.js";
import { YOUTUBE_SCOPES, setupYouTube } from "../../../../src/modules/social/setup/youtube.js";
import { showStatus } from "../../../../src/modules/social/setup/status.js";
import type { SetupDeps } from "../../../../src/modules/social/setup/types.js";
import { NOW, browserReturning, capture, expectNoSecrets, fileStore, json, routedFetch, scripted, socialSecrets } from "./helpers.js";

async function setup(answers: string[], routes: Parameters<typeof routedFetch>[0], initial?: unknown) {
  const files = await fileStore(initial);
  const net = routedFetch(routes);
  const output = capture();
  const seen: { url?: string } = {};
  const deps: SetupDeps = { fetch: net.fetch, prompt: scripted(answers).prompt, openBrowser: browserReturning((state) => `code=CODE&state=${state}`, seen),
    clock: { now: () => NOW }, secrets: files.store, out: output.out, callback: { timeoutMs: 5_000 } };
  return { files, net, output, deps, seen };
}
const CLIENT = "123-abc.apps.googleusercontent.com";
const google = (extra: Record<string, unknown> = {}): Parameters<typeof routedFetch>[0] => [
  ["https://oauth2.googleapis.com/token", () => json({ access_token: "FAKE-ACCESS", refresh_token: "FAKE-REFRESH", scope: YOUTUBE_SCOPES.join(" "), ...extra })],
  ["https://www.googleapis.com/youtube/v3/channels", () => json({ items: [{ id: "UC1", snippet: { title: "Канал" } }] })],
];

describe("social-setup youtube", () => {
  it("logs in over a plain loopback address with PKCE and saves the channel", async () => {
    const { files, net, output, deps, seen } = await setup([CLIENT, "fake-secret"], google());
    await setupYouTube(deps, "yt");
    expect(await socialSecrets(files.path)).toEqual({ yt_youtube_refresh_token: "FAKE-REFRESH", yt_channel_id: "UC1", yt_client_id: CLIENT, yt_client_secret: "fake-secret", yt_refresh_expires_at: "0" });
    const authorize = new URL(seen.url!).searchParams;
    const verifier = new URLSearchParams(net.calls[0]!.body).get("code_verifier")!;
    expect(authorize.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(authorize.get("code_challenge")).toBe(createHash("sha256").update(verifier).digest("base64url"));
    expectNoSecrets(output.text(), ["fake-secret", "FAKE-REFRESH", "FAKE-ACCESS"]);
    output.lines.length = 0;
    await showStatus(deps);
    expect(output.text()).toContain("Обліковий запис yt (youtube)");
  });

  it("warns about an app in Testing and refuses partial consent or another channel", async () => {
    const testing = await setup([CLIENT, "s"], google({ refresh_token_expires_in: 604_800 }));
    await setupYouTube(testing.deps, "yt");
    expect(testing.output.text()).toMatch(/Testing/);
    const partial = await setup([CLIENT, "s"], google({ scope: YOUTUBE_SCOPES[1] }));
    await expect(setupYouTube(partial.deps, "yt")).rejects.toThrow(/не всі дозволи/);
    expect(await partial.files.store.names()).toEqual([]);
    const other = await setup([CLIENT, "s"], google(), { modules: { social: { yt_channel_id: "UC9" } } });
    await expect(setupYouTube(other.deps, "yt")).rejects.toThrow(/інший канал/);
  });
});

describe("social-setup tiktok", () => {
  const tiktok = (scope: string): Parameters<typeof routedFetch>[0] => [["https://open.tiktokapis.com/v2/oauth/token/",
    () => json({ access_token: "FAKE-ACCESS", expires_in: 7200, refresh_token: "FAKE-REFRESH", refresh_expires_in: 15_552_000, open_id: "o1", scope })]];
  const DRAFT = "user.info.basic,user.info.stats,video.list,video.upload";

  it("uses TikTok's hex challenge and asks for direct posting only when wanted", async () => {
    const { files, net, output, deps, seen } = await setup(["key1", "fake-secret", "н"], tiktok(DRAFT));
    await setupTikTok(deps, "tt");
    expect(await socialSecrets(files.path)).toEqual({ tt_tiktok_refresh_token: "FAKE-REFRESH", tt_client_key: "key1", tt_client_secret: "fake-secret", tt_open_id: "o1", tt_scope: DRAFT });
    const authorize = new URL(seen.url!).searchParams;
    expect(authorize.get("scope")).toBe(DRAFT);
    expect(authorize.get("code_challenge")).toBe(createHash("sha256").update(new URLSearchParams(net.calls[0]!.body).get("code_verifier")!).digest("hex"));
    expectNoSecrets(output.text(), ["fake-secret", "FAKE-REFRESH", "FAKE-ACCESS"]);
  });

  it("saves nothing when a permission was refused", async () => {
    const { files, deps } = await setup(["key1", "s", "т"], tiktok(DRAFT));
    await expect(setupTikTok(deps, "tt")).rejects.toThrow(/video\.publish/);
    expect(await files.store.names()).toEqual([]);
  });
});
