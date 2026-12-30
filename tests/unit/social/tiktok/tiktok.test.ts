import { describe, expect, it } from "vitest";
import { chunks, createTikTokFactory } from "../../../../src/modules/social/connectors/tiktok/index.js";
import { parseExact } from "../../../../src/modules/social/connectors/tiktok/api.js";
import { MemoryTokenVault, type TokenVault } from "../../../../src/modules/social/connectors/threads/vault.js";
import { plainDeadline } from "../../../../src/modules/social/connectors/upload.js";
import { checkPost } from "../../../../src/modules/social/core/check.js";
import { connectorContract } from "../support/connector-contract.js";
import { json, recorder, videoPost, type Reply, type Seen } from "../support/video.js";

const UPLOAD = "https://upload.tiktokapis.com/u?id=1";
const REFRESH = "SECRET-REFRESH-0";
const ok = (data: unknown) => json({ data, error: { code: "ok" } });
const err = (code: string, status = 403) => json({ data: {}, error: { code } }, status);
const DIRECT = { mode: "direct", privacy: "PUBLIC_TO_EVERYONE" };

function setup(options: Record<string, unknown> = {}, statuses: string[] = [], overrides: (seen: Seen) => Reply | undefined = () => undefined, vault: TokenVault = new MemoryTokenVault()) {
  const state = { clock: 1_800_000_000_000, refreshes: 0 };
  const net = recorder((seen) => {
    const special = overrides(seen);
    if (special !== undefined) return special;
    if (seen.url.endsWith("/oauth/token/")) {
      state.refreshes += 1;
      return json({ access_token: `SECRET-ACCESS-${state.refreshes}`, expires_in: 7200, refresh_token: `SECRET-REFRESH-${state.refreshes}`, refresh_expires_in: 15_552_000 });
    }
    if (seen.url.includes("/creator_info/")) return ok({ creator_username: "oleh", privacy_level_options: ["PUBLIC_TO_EVERYONE", "SELF_ONLY"], max_video_post_duration_sec: 300 });
    if (seen.url.endsWith("/video/init/")) return ok({ publish_id: "pub1", upload_url: UPLOAD });
    if (seen.url === UPLOAD) return new Response(null, { status: 201 });
    if (seen.url.includes("/status/fetch/")) return new Response(`{"data":${statuses.length > 1 ? statuses.shift() : statuses[0] ?? '{"status":"SEND_TO_USER_INBOX"}'},"error":{"code":"ok"}}`);
    if (seen.url.includes("/user/info/")) return ok({ user: { open_id: "o1", follower_count: 9 } });
    throw new Error(`unexpected ${seen.url}`);
  });
  const secrets: Record<string, string> = { tiktok_refresh_token: REFRESH, client_key: "k", client_secret: "cs", open_id: "o1", scope: "user.info.basic,video.list,video.upload" };
  const factory = createTikTokFactory({ fetch: net.fetch, vault, waitUntil: async (at) => { state.clock = Math.max(state.clock, at); }, deadline: plainDeadline });
  const make = () => factory({ account: { id: "tt", network: "tiktok", displayName: "T", permittedAgents: [], options }, secrets: { get: (name) => secrets[name] }, now: () => state.clock });
  return { ...net, state, secrets, make, connector: make() };
}

connectorContract("tiktok", () => setup().connector, { secretValues: ["SECRET-"], textOnlyViolations: ["SOCIAL_TIKTOK_VIDEO_REQUIRED"] });

describe("tiktok drafts", () => {
  it("sends the video to the inbox and says that the owner finishes there", async () => {
    const { connector, calls } = setup({}, ['{"status":"PROCESSING_UPLOAD"}', '{"status":"SEND_TO_USER_INBOX"}']);
    expect(await connector.publish(videoPost("0123456789"), "k")).toEqual({ status: "handed_over", remoteId: "pub1", code: "SOCIAL_TIKTOK_IN_INBOX" });
    expect(JSON.parse(calls.find((call) => call.url.endsWith("/inbox/video/init/"))!.body)).toEqual({ source_info: { source: "FILE_UPLOAD", video_size: 10, chunk_size: 10, total_chunk_count: 1 } });
    const put = calls.find((call) => call.url === UPLOAD)!;
    expect(put).toMatchObject({ method: "PUT", body: "0123456789", headers: { "content-range": "bytes 0-9/10", "content-type": "video/mp4" } });
    expect(put.headers["authorization"]).toBeUndefined();
  });
});

describe("tiktok direct posts", () => {
  it("posts with the chosen privacy and links the video by its exact 64-bit id", async () => {
    const { connector, calls } = setup(DIRECT, ['{"status":"PUBLISH_COMPLETE"}', '{"status":"PUBLISH_COMPLETE","publicaly_available_post_id":[7512345678901234567]}']);
    expect(await connector.publish(videoPost("x"), "k")).toEqual({ status: "published", remoteId: "7512345678901234567", url: "https://www.tiktok.com/@oleh/video/7512345678901234567" });
    expect(JSON.parse(calls.find((call) => call.url.endsWith("/publish/video/init/"))!.body).post_info).toMatchObject({ title: "Опис", privacy_level: "PUBLIC_TO_EVERYONE", disable_comment: false });
  });

  it("reports a post without a link when moderation takes long", async () => {
    expect(await setup(DIRECT, ['{"status":"PUBLISH_COMPLETE"}']).connector.publish(videoPost("x"), "k")).toEqual({ status: "published", remoteId: "pub1" });
  });

  it("requires a chosen privacy that TikTok allows, and the creator's length limit", async () => {
    expect(() => setup({ mode: "direct" })).toThrow("SOCIAL_TIKTOK_OPTIONS_INVALID");
    const refused = setup({ mode: "direct", privacy: "FOLLOWER_OF_CREATOR" });
    expect(await refused.connector.publish(videoPost("x"), "k")).toEqual({ status: "rejected", code: "SOCIAL_TIKTOK_PRIVACY_NOT_ALLOWED" });
    expect(refused.calls.some((call) => call.url.endsWith("/init/"))).toBe(false);
    expect(await setup(DIRECT).connector.publish(videoPost("x", {}, 301), "k")).toEqual({ status: "rejected", code: "SOCIAL_TIKTOK_VIDEO_TOO_LONG" });
  });

  it("names an app without TikTok's audit", async () => {
    const { connector } = setup(DIRECT, [], (seen) => seen.url.endsWith("/video/init/") ? err("unaudited_client_can_only_post_to_private_accounts") : undefined);
    expect(await connector.publish(videoPost("x"), "k")).toEqual({ status: "rejected", code: "SOCIAL_TIKTOK_UNAUDITED" });
  });
});

describe("tiktok outcomes", () => {
  it("lets the status decide when the last answer was lost; a refused upload or video is a rejection", async () => {
    const lost = (seen: Seen): Reply | undefined => seen.url === UPLOAD ? "drop" : undefined;
    expect(await setup({}, [], lost).connector.publish(videoPost("x"), "k")).toMatchObject({ status: "handed_over" });
    expect(await setup({}, ['{"status":"PROCESSING_UPLOAD"}'], lost).connector.publish(videoPost("x"), "k")).toMatchObject({ status: "unknown" });
    expect(await setup({}, [], (seen) => seen.url === UPLOAD ? new Response(null, { status: 400 }) : undefined).connector.publish(videoPost("x"), "k")).toEqual({ status: "rejected", code: "SOCIAL_TIKTOK_UPLOAD_FAILED" });
    expect(await setup({}, ['{"status":"FAILED","fail_reason":"frame_rate_check_failed"}']).connector.publish(videoPost("x"), "k")).toEqual({ status: "rejected", code: "SOCIAL_TIKTOK_VIDEO_REFUSED" });
  });

  it("splits large files as TikTok requires: whole pieces, the last with the remainder", () => {
    const MIB = 1024 * 1024;
    expect(chunks(64 * MIB).ranges).toHaveLength(1);
    const { size, ranges } = chunks(100 * MIB + 7);
    expect(size).toBe(32 * MIB);
    expect(ranges).toEqual([{ start: 0, end: 32 * MIB - 1 }, { start: 32 * MIB, end: 64 * MIB - 1 }, { start: 64 * MIB, end: 100 * MIB + 6 }]);
  });

  it("counts an emoji as two characters, like TikTok", () => {
    expect(checkPost(videoPost("x", { text: "😀".repeat(1_100) }), setup().connector)).toEqual([]);
    expect(checkPost(videoPost("x", { text: "😀".repeat(1_101) }), setup().connector).map((v) => v.code)).toEqual(["SOCIAL_TEXT_TOO_LONG"]);
  });

  it("keeps large integers exact and other values as they are", () => {
    expect(parseExact('{"a":7512345678901234567,"b":5,"c":"x"}')).toEqual({ a: "7512345678901234567", b: 5, c: "x" });
  });
});

describe("tiktok access", () => {
  it("refreshes once for connectors used together and next time uses the replaced refresh token", async () => {
    const { make, calls, state } = setup();
    await Promise.all([make().health!(), make().health!()]);
    expect(state.refreshes).toBe(1);
    state.clock += 3 * 3_600_000;
    await make().health!();
    const sent = calls.filter((call) => call.url.endsWith("/oauth/token/")).map((call) => new URLSearchParams(call.body).get("refresh_token"));
    expect(sent).toEqual([REFRESH, "SECRET-REFRESH-1"]);
  });

  it("continues from the saved token after a restart, and from the new secret after connecting again", async () => {
    const vault = new MemoryTokenVault();
    await setup({}, [], undefined, vault).connector.health!();
    const restarted = setup({}, [], undefined, vault);
    await restarted.connector.health!();
    expect(restarted.state.refreshes).toBe(0);
    restarted.secrets["tiktok_refresh_token"] = "SECRET-NEW";
    await restarted.make().health!();
    expect(new URLSearchParams(restarted.calls.find((call) => call.url.endsWith("/oauth/token/"))!.body).get("refresh_token")).toBe("SECRET-NEW");
  });

  it("keeps a replaced token that could not be saved and saves it on the next use", async () => {
    const vault = new MemoryTokenVault();
    const write = vault.write.bind(vault);
    vault.write = async () => { throw Object.assign(new Error("full"), { code: "SOCIAL_TIKTOK_TOKEN_STORE_FAILED" }); };
    const { make, state } = setup({}, [], undefined, vault);
    expect((await make().health!()).capabilities.publishing).toMatchObject({ code: "SOCIAL_TIKTOK_TOKEN_STORE_FAILED" });
    vault.write = write;
    expect((await make().health!()).capabilities.publishing).toMatchObject({ state: "ready" });
    expect(state.refreshes).toBe(1);
    expect(vault.records.get("tt")).toMatchObject({ refreshToken: "SECRET-REFRESH-1" });
  });

  it("reports a direct account without the publishing permission", async () => {
    expect((await setup(DIRECT).connector.health!()).capabilities).toMatchObject({ publishing: { code: "SOCIAL_TIKTOK_PERMISSION_MISSING" }, history: { state: "ready" } });
  });
});

describe("tiktok history", () => {
  it("follows the cursor back to the start of the period", async () => {
    const video = (id: string, at: number) => ({ id, create_time: at, video_description: "d", duration: 5, view_count: 3 });
    let page = 0;
    const { connector } = setup({}, [], (seen) => seen.url.includes("/video/list/") ? (page += 1) === 1 ? ok({ videos: [video("3", 900), video("2", 500)], cursor: 500_000, has_more: true })
      : ok({ videos: [video("1", 100)], cursor: 100_000, has_more: true }) : undefined);
    expect((await connector.readHistory!({ from: 400_000, to: 800_000 })).map((entry) => entry.remoteId)).toEqual(["2"]);
    expect(page).toBe(2);
  });
});
