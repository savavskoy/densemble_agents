import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { backup, restore } from "../../../src/modules/content/core/backup.js";
import { exportMarkdown, exportSpace } from "../../../src/modules/content/core/export.js";
import { openEmbedded } from "../../../src/modules/content/db/db.js";
import { migrate } from "../../../src/modules/content/db/schema.js";
import { ContentError } from "../../../src/modules/content/model/reasons.js";
import { PALETTE } from "../../../src/modules/content/model/types.js";
import { agent, harness, OWNER, SASHA, STRANGER, twoSpaces, type Harness } from "./helpers.js";

const code = async (promise: Promise<unknown>): Promise<string> => {
  try { await promise; } catch (error) { if (error instanceof ContentError) return error.code; throw error; }
  return "OK";
};

async function published(h: Harness, spaceId: string) {
  const idea = await h.board.addIdea(agent("beast"), { spaceId, title: "Desk tour", proposed: [{ account: "tg-main", format: "post" }] });
  const post = await h.board.createDraft(agent("beast"), { ideaId: idea.id, texts: { "tg-main": "Draft" } });
  await h.board.takeIntoWork(OWNER, post.id);
  await h.board.submit(OWNER, post.id, true);
  h.socialOn.value = false;
  await h.board.schedule(OWNER, post.id, h.clock.now + 5 * 60_000);
  await h.board.markPublished(OWNER, post.id, "tg-main", "https://t.me/c/1");
  return { idea, post: (await h.board.post(OWNER, post.id)).post };
}

describe("directions and elephants (spec 015)", () => {
  it("adds, renames, recolours and reorders directions with palette colours", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const a = await h.board.addDirection(OWNER, youtube.id, "  Career ");
    const b = await h.board.addDirection(OWNER, youtube.id, "Product");
    expect([a.name, a.color, a.position, b.color, b.position]).toEqual(["Career", PALETTE[0], 0, PALETTE[1], 1]);
    await h.board.updateDirection(OWNER, a.id, { color: PALETTE[2]!.toLowerCase() });
    const c = await h.board.addDirection(OWNER, youtube.id, "AI");
    expect(c.color).toBe(PALETTE[0]); // the first colour no direction uses
    for (const name of ["4", "5", "6", "7", "8"]) await h.board.addDirection(OWNER, youtube.id, name);
    const ninth = await h.board.addDirection(OWNER, youtube.id, "9");
    expect(ninth.color).toBe(PALETTE[8 % 7]);
    expect(await code(h.board.addDirection(OWNER, youtube.id, "  "))).toBe("CONTENT_BAD_INPUT");
    expect(await code(h.board.updateDirection(OWNER, a.id, { color: "#000000" }))).toBe("CONTENT_BAD_INPUT");
    await h.board.updateDirection(OWNER, c.id, { position: 0, name: "Artificial intelligence" });
    const { directions } = await h.board.zoo(youtube.id);
    expect(directions.slice(0, 3).map((d) => [d.name, d.position])).toEqual([["Artificial intelligence", 0], ["Career", 1], ["Product", 2]]);
    expect(directions[1]!.color).toBe(PALETTE[2]);
  });

  it("keeps favourites in order; archiving takes an elephant out of favourites", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const direction = await h.board.addDirection(OWNER, youtube.id, "Career");
    const one = await h.board.addElephant(OWNER, youtube.id, { name: "Interviews", directionId: direction.id });
    const two = await h.board.addElephant(OWNER, youtube.id, { name: "Hiring" });
    const three = await h.board.addElephant(OWNER, youtube.id, { name: "Salary" });
    expect(one).toMatchObject({ directionId: direction.id, archived: false, favourite: null });
    await h.board.updateElephant(OWNER, one.id, { state: "favourite" });
    await h.board.updateElephant(OWNER, two.id, { state: "favourite" });
    await h.board.updateElephant(OWNER, three.id, { state: "favourite" });
    expect((await h.board.updateElephant(OWNER, one.id, { state: "favourite" })).favourite).toBe(0); // already a favourite: stays
    await h.board.updateElephant(OWNER, three.id, { favourite: 0 });
    const order = (await h.board.zoo(youtube.id)).elephants.filter((e) => e.favourite !== null).sort((x, y) => x.favourite! - y.favourite!).map((e) => e.name);
    expect(order).toEqual(["Salary", "Interviews", "Hiring"]);
    h.clock.now += 1_000;
    const archived = await h.board.updateElephant(OWNER, one.id, { state: "archived" });
    expect(archived).toMatchObject({ archived: true, favourite: null, updatedAt: h.clock.now });
    expect(await code(h.board.updateElephant(OWNER, one.id, { favourite: 0 }))).toBe("CONTENT_BAD_INPUT");
    expect(await h.board.updateElephant(OWNER, one.id, { state: "active" })).toMatchObject({ archived: false, favourite: null });
    expect(await h.board.updateElephant(OWNER, two.id, { state: "active", directionId: direction.id, name: "Hiring well" }))
      .toMatchObject({ favourite: null, directionId: direction.id, name: "Hiring well" });
  });

  it("deleting an elephant detaches it and keeps the cards; deleting a direction leaves its elephants without one", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const direction = await h.board.addDirection(OWNER, youtube.id, "Career");
    const a = await h.board.addElephant(OWNER, youtube.id, { name: "A", directionId: direction.id });
    const b = await h.board.addElephant(OWNER, youtube.id, { name: "B" });
    const idea = await h.board.addIdea(OWNER, { spaceId: youtube.id, title: "Idea", elephants: [a.id, b.id, a.id] });
    expect((await h.board.ideaElephants([idea.id])).get(idea.id)).toEqual([a.id, b.id]);
    await h.board.deleteElephant(OWNER, a.id);
    expect((await h.board.ideaElephants([idea.id])).get(idea.id)).toEqual([b.id]);
    expect((await h.board.idea(OWNER, idea.id)).idea.title).toBe("Idea");
    await h.board.updateElephant(OWNER, b.id, { directionId: direction.id });
    await h.board.deleteDirection(OWNER, direction.id);
    expect((await h.board.zoo(youtube.id))).toMatchObject({ directions: [], elephants: [{ id: b.id, directionId: null }] });
  });

  it("attaches elephants to a published post's idea without touching versions, approvals, column or times", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const { idea, post } = await published(h, youtube.id);
    const e1 = await h.board.addElephant(OWNER, youtube.id, { name: "Workspace" });
    const e2 = await h.board.addElephant(OWNER, youtube.id, { name: "Tools" });
    const before = await h.board.post(OWNER, post.id);
    const ideaBefore = (await h.board.idea(OWNER, idea.id)).idea;
    h.clock.now += 60_000;
    expect(await h.board.setIdeaElephants(agent("beast"), idea.id, [e2.id, e1.id])).toEqual([e2.id, e1.id]);
    const after = await h.board.post(OWNER, post.id);
    expect(after.post).toEqual(before.post);
    expect(after.versions).toEqual(before.versions);
    expect(after.approvals).toEqual(before.approvals);
    expect((await h.board.idea(OWNER, idea.id)).idea).toEqual(ideaBefore);
    const card = await h.views.card(after.post, after.space, OWNER, "owner");
    expect(card).toMatchObject({ elephants: [e2.id, e1.id], column: "published" });
    expect(card.publishedAt).toEqual(expect.any(Number));
    await h.board.setIdeaElephants(OWNER, idea.id, []);
    expect((await h.board.ideaElephants([idea.id])).has(idea.id)).toBe(false);
  });

  it("lets owner, members and permitted agents manage them; refuses strangers and other spaces' ids", async () => {
    const h = await harness();
    const { youtube, vernadsky } = await twoSpaces(h);
    const byMember = await h.board.addDirection(SASHA, vernadsky.id, "Library");
    const byAgent = await h.board.addElephant(agent("smm"), vernadsky.id, { name: "Exhibitions", directionId: byMember.id });
    expect(await code(h.board.updateElephant(SASHA, byAgent.id, { state: "favourite" }))).toBe("OK");
    const idea = await h.board.addIdea(SASHA, { spaceId: vernadsky.id, title: "Expo" });
    expect(await code(h.board.setIdeaElephants(agent("smm"), idea.id, [byAgent.id]))).toBe("OK");
    expect(await code(h.board.addDirection(STRANGER, vernadsky.id, "X"))).toBe("CONTENT_DENIED");
    expect(await code(h.board.addElephant(agent("beast"), vernadsky.id, { name: "X" }))).toBe("CONTENT_DENIED");
    expect(await code(h.board.updateElephant(STRANGER, byAgent.id, { name: "X" }))).toBe("CONTENT_DENIED");
    expect(await code(h.board.deleteDirection(agent("beast"), byMember.id))).toBe("CONTENT_DENIED");
    expect(await code(h.board.setIdeaElephants(STRANGER, idea.id, []))).toBe("CONTENT_DENIED");
    expect(await code(h.board.readZoo(STRANGER, vernadsky.id))).toBe("CONTENT_DENIED");
    const foreign = await h.board.addElephant(OWNER, youtube.id, { name: "Shorts" });
    const foreignDirection = await h.board.addDirection(OWNER, youtube.id, "Video");
    expect(await code(h.board.setIdeaElephants(OWNER, idea.id, [foreign.id]))).toBe("CONTENT_ELEPHANT_UNKNOWN");
    expect(await code(h.board.addIdea(OWNER, { spaceId: vernadsky.id, title: "x", elephants: [foreign.id] }))).toBe("CONTENT_ELEPHANT_UNKNOWN");
    expect(await code(h.board.addElephant(OWNER, vernadsky.id, { name: "x", directionId: foreignDirection.id }))).toBe("CONTENT_ELEPHANT_UNKNOWN");
    expect(await code(h.board.updateElephant(OWNER, byAgent.id, { directionId: foreignDirection.id }))).toBe("CONTENT_ELEPHANT_UNKNOWN");
  });
});

describe("elephants in storage (spec 015)", () => {
  it("migration 8 keeps the data of version 7", async () => {
    const db = await openEmbedded();
    await migrate(db, 7);
    await db.query("insert into spaces (id, name, kind, created_at) values ('s-1', 'YouTube', 'simple', 1)");
    await db.query("insert into ideas (id, space_id, title, author, created_at, updated_at) values ('i-1', 's-1', 'A', 'x', 1, 1)");
    await db.query("insert into posts (id, space_id, idea_id, col, created_at, updated_at) values ('p-1', 's-1', 'i-1', 'published', 1, 1)");
    await migrate(db);
    expect(await db.query("select id, col from posts")).toEqual([{ id: "p-1", col: "published" }]);
    expect(await db.query("select id, title from ideas")).toEqual([{ id: "i-1", title: "A" }]);
    expect(await db.query("select * from elephants")).toEqual([]);
  });

  it("backs up, restores and exports directions, elephants and attachments", async () => {
    const h = await harness();
    const { youtube } = await twoSpaces(h);
    const direction = await h.board.addDirection(OWNER, youtube.id, "Career");
    const main = await h.board.addElephant(OWNER, youtube.id, { name: "Interviews", directionId: direction.id });
    const other = await h.board.addElephant(OWNER, youtube.id, { name: "Hiring" });
    await h.board.updateElephant(OWNER, main.id, { state: "favourite" });
    const idea = await h.board.addIdea(OWNER, { spaceId: youtube.id, title: "Mock interview", elephants: [main.id, other.id] });
    const file = await backup(h.db, h.files.root, join(h.dir, "backup"), 14);
    const fresh = await openEmbedded();
    await restore(fresh, join(h.dir, "restored"), file);
    expect(await fresh.query("select idea_id, elephant_id, position from idea_elephants order by position"))
      .toEqual([{ idea_id: idea.id, elephant_id: main.id, position: 0 }, { idea_id: idea.id, elephant_id: other.id, position: 1 }]);
    expect(await fresh.query("select id, fav_position, direction_id from elephants where id = $1", [main.id]))
      .toEqual([{ id: main.id, fav_position: 0, direction_id: direction.id }]);
    const data = await exportSpace(h.db, youtube.id);
    expect(data.format).toBe("densemble-content-export/4");
    expect((data.directions as unknown[]).length).toBe(1);
    expect((data.elephants as unknown[]).length).toBe(2);
    expect((data.ideaElephants as unknown[]).length).toBe(2);
    expect(exportMarkdown(data)).toContain("Elephants: Interviews, Hiring");
  });

  it("restores a backup made before elephants", async () => {
    const h = await harness();
    await h.board.createSpace(OWNER, { name: "YouTube", kind: "simple" });
    const file = await backup(h.db, h.files.root, join(h.dir, "backup"), 14);
    const { readFile, writeFile } = await import("node:fs/promises");
    const dump = JSON.parse(await readFile(file, "utf8"));
    dump.format = "densemble-content-backup/3";
    for (const table of ["directions", "elephants", "idea_elephants"]) delete dump.tables[table];
    await writeFile(file, JSON.stringify(dump));
    const fresh = await openEmbedded();
    await restore(fresh, join(h.dir, "restored"), file);
    expect(await fresh.query("select name from spaces")).toEqual([{ name: "YouTube" }]);
    expect(await fresh.query("select * from directions")).toEqual([]);
  });
});
