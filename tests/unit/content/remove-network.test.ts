import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { invokeAbility } from "../../../src/modules/content/abilities.js";
import type { AbilityCall } from "../../../src/modules/core-api.js";
import { WebServer } from "../../../src/modules/content/web/server.js";
import { harness, OWNER, twoSpaces, type Harness } from "./helpers.js";

const KEY = "k".repeat(43);
let server: WebServer | undefined;
afterEach(async () => { await server?.stop(); server = undefined; });

async function start(h: Harness): Promise<(path: string, body?: unknown) => Promise<any>> {
  const uiPath = join(h.dir, "ui.html");
  await writeFile(uiPath, "<!doctype html><title>Board</title>");
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  server = new WebServer({ host: "127.0.0.1", port, owner: OWNER, key: KEY, db: h.db, board: h.board, views: h.views, files: h.files,
    publisher: h.publisher, uiPath, record: () => undefined });
  await server.start();
  const origin = `http://127.0.0.1:${port}`;
  const login = await fetch(`${origin}/?key=${KEY}`, { redirect: "manual" });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] as string;
  return (path, body) => fetch(`${origin}${path}`, body === undefined ? { headers: { cookie } } : { method: "POST",
    headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json() as Promise<any>);
}

describe("removing a network from a post (Oleh, 2026-12-25)", () => {
  it("takes a network out of a draft or a post in work with its text, unlike switching it off", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    await h.board.setAccount(OWNER, youtube.id, "threads-main", { label: "Threads", network: "threads" });
    const idea = await h.board.addIdea(OWNER, { spaceId: youtube.id, title: "Desk tour", source: "board" });
    const beast = { kind: "agent" as const, agentId: "beast", ownerWord: false };
    const post = await h.board.createDraft(beast, { ideaId: idea.id, texts: { "tg-main": "TG", "threads-main": "TH" },
      firstComments: { "tg-main": "link" } });

    const kept = await h.board.removeTarget(OWNER, post.id, "tg-main", post.version);
    expect(kept).toMatchObject({ column: "drafts", version: post.version + 1 });
    expect(kept.targets.map((target) => target.account)).toEqual(["threads-main"]);
    const detail = await h.board.post(OWNER, post.id);
    expect(detail.current.texts).toEqual({ "threads-main": "TH" });
    expect(detail.current.firstComments).toEqual({});
    await expect(h.board.removeTarget(OWNER, post.id, "threads-main")).rejects.toMatchObject({ code: "CONTENT_BAD_INPUT" });
    await expect(h.board.removeTarget(OWNER, post.id, "tg-main")).rejects.toMatchObject({ code: "CONTENT_BAD_INPUT" });
    await expect(h.board.removeTarget(OWNER, post.id, "threads-main", 1)).rejects.toMatchObject({ code: "CONTENT_CONFLICT" });

    // the network can come back with a new text; a post past In work keeps its networks
    await h.board.takeIntoWork(OWNER, post.id);
    const back = await h.board.writeVersion(OWNER, post.id, { texts: { "tg-main": "TG again" }, expectedVersion: kept.version });
    expect(back.targets.map((target) => target.account)).toEqual(["threads-main", "tg-main"]);
    await h.board.submit(OWNER, post.id, true);
    await expect(h.board.removeTarget(OWNER, post.id, "tg-main")).rejects.toMatchObject({ code: "CONTENT_WRONG_COLUMN" });
  });

  it("is an action over HTTP and a part of content_post_write", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    await h.board.setAccount(OWNER, youtube.id, "threads-main", { label: "Threads", network: "threads" });
    const idea = await h.board.addIdea(OWNER, { spaceId: youtube.id, title: "Desk tour", source: "board" });
    const beast = { kind: "agent" as const, agentId: "beast", ownerWord: false };
    const post = await h.board.createDraft(beast, { ideaId: idea.id, texts: { "tg-main": "TG", "threads-main": "TH" } });
    const json = await start(h);
    const view = await json(`/api/posts/${post.id}/action`, { action: "remove_network", account: "tg-main", version: post.version });
    expect(view.nets.map((net: { account: string }) => net.account)).toEqual(["threads-main"]);
    expect(await json(`/api/posts/${post.id}/action`, { action: "remove_network" })).toMatchObject({ ok: false, code: "CONTENT_BAD_INPUT" });

    const other = await h.board.createDraft(beast, { ideaId: idea.id, texts: { "tg-main": "TG", "threads-main": "TH" } });
    const deps = { db: h.db, board: h.board, views: h.views, files: h.files, link: () => "http://127.0.0.1/?key=x" };
    const call: AbilityCall = { scope: { ownerId: 1, botId: "b", chatId: 1, topicId: null }, agentId: "beast", userId: 1, owner: true,
      workspace: h.dir, signal: new AbortController().signal };
    expect(await invokeAbility(deps, "content_post_write", { post: other.id, remove: ["threads-main"] }, call)).toMatchObject({ ok: true });
    expect((await h.board.post(OWNER, other.id)).post.targets.map((target) => target.account)).toEqual(["tg-main"]);

    // with basedOn and a text in one call: one check against what the agent saw, then the version on top
    const third = await h.board.createDraft(beast, { ideaId: idea.id, texts: { "tg-main": "TG", "threads-main": "TH" } });
    expect(await invokeAbility(deps, "content_post_write", { post: third.id, remove: ["tg-main"], texts: { "threads-main": "TH 2" },
      basedOn: third.version }, call)).toMatchObject({ ok: true });
    expect((await h.board.post(OWNER, third.id)).current.texts).toEqual({ "threads-main": "TH 2" });
    expect(await invokeAbility(deps, "content_post_write", { post: third.id, remove: ["threads-main"], texts: { "threads-main": "x" } }, call))
      .toMatchObject({ ok: false, code: "CONTENT_BAD_INPUT" });
  });
});
