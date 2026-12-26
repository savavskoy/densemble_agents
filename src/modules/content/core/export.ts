import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Db } from "../db/db.js";

/** A space's ideas, posts, versions, approvals, comments, material list, directions, elephants and video variants (FR-027, specs 015, 018). */
export async function exportSpace(db: Db, spaceId: string): Promise<Record<string, unknown>> {
  const q = (sql: string) => db.query(sql, [spaceId]);
  return {
    format: "densemble-content-export/6",
    exportedAt: new Date().toISOString(),
    space: (await q("select * from spaces where id = $1"))[0],
    members: await q("select email, name, approver, added_at, removed_at from members where space_id = $1"),
    agents: await q("select agent_id from space_agents where space_id = $1"),
    accounts: await q("select account, label, network from space_accounts where space_id = $1"),
    ideas: await q("select * from ideas where space_id = $1 order by created_at"),
    checklist: await q("select c.* from checklist c join ideas i on i.id = c.idea_id where i.space_id = $1 order by c.idea_id, c.position"),
    materials: await q(`select id, idea_id, elephant_id, library, source, freed_at, name, mime, kind, bytes, sha256, added_by, created_at, width, height,
      duration from materials where space_id = $1 and chat_id is null`),
    posts: await q("select * from posts where space_id = $1 order by created_at"),
    targets: await q("select t.* from post_targets t join posts p on p.id = t.post_id where p.space_id = $1 order by t.post_id, t.position"),
    versions: await q("select v.* from post_versions v join posts p on p.id = v.post_id where p.space_id = $1 order by v.post_id, v.n"),
    approvals: await q("select a.* from approvals a join posts p on p.id = a.post_id where p.space_id = $1 order by a.at"),
    comments: await q("select c.* from comments c join ideas i on i.id = c.idea_id where i.space_id = $1 order by c.created_at"),
    directions: await q("select * from directions where space_id = $1 order by position"),
    elephants: await q("select * from elephants where space_id = $1 order by lower(name)"),
    ideaElephants: await q("select x.* from idea_elephants x join ideas i on i.id = x.idea_id where i.space_id = $1 order by x.idea_id, x.position"),
    variants: await q("select v.* from variants v join posts p on p.id = v.post_id where p.space_id = $1 order by v.post_id, v.n"),
  };
}

const at = (value: unknown): string => value === null || value === undefined ? "—" : new Date(Number(value)).toISOString().slice(0, 16).replace("T", " ");

/** The same export as Markdown for people. */
export function exportMarkdown(data: Record<string, unknown>): string {
  const rows = (key: string) => (data[key] ?? []) as Record<string, unknown>[];
  const space = data.space as Record<string, unknown>;
  const lines = [`# ${String(space.name)}`, "", `Kind: ${String(space.kind)} · exported ${String(data.exportedAt)}`, ""];
  for (const idea of rows("ideas")) {
    lines.push(`## ${String(idea.title)}`, "", `State: ${String(idea.state)} · author ${String(idea.author)} · ${at(idea.created_at)}`, "");
    const elephants = rows("ideaElephants").filter((row) => row.idea_id === idea.id)
      .map((row) => rows("elephants").find((elephant) => elephant.id === row.elephant_id)?.name).filter((name) => name !== undefined);
    if (elephants.length > 0) lines.push(`Elephants: ${elephants.map(String).join(", ")}`, "");
    if (String(idea.body) !== "") lines.push(String(idea.body), "");
    for (const item of rows("checklist").filter((row) => row.idea_id === idea.id)) {
      lines.push(`- [${item.done === true ? "x" : " "}] ${String(item.description)}${item.assignee === null ? "" : ` (${String(item.assignee)})`}`);
    }
    for (const post of rows("posts").filter((row) => row.idea_id === idea.id)) {
      const targets = rows("targets").filter((row) => row.post_id === post.id);
      lines.push("", `### ${String(post.title)} · ${String(post.col)}`, "",
        ...targets.map((target) => `- ${String(target.account)}${target.on === true ? "" : " (off)"}${target.state === null ? "" : ` · ${String(target.state)}`}${target.url === null ? "" : ` · ${String(target.url)}`}`));
      for (const version of rows("versions").filter((row) => row.post_id === post.id)) {
        lines.push("", `Version ${String(version.n)} by ${String(version.author)}, ${at(version.created_at)}:`);
        const texts = (typeof version.texts === "string" ? JSON.parse(version.texts) : version.texts) as Record<string, string>;
        for (const [account, text] of Object.entries(texts)) lines.push("", `${account}:`, "", "```text", text, "```");
      }
      for (const comment of rows("comments").filter((row) => row.post_id === post.id)) {
        lines.push(`> ${String(comment.author)}, ${at(comment.created_at)}: ${String(comment.text)}`);
      }
    }
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

export async function writeExport(db: Db, spaceId: string, folder: string): Promise<{ json: string; markdown: string }> {
  const data = await exportSpace(db, spaceId);
  await mkdir(folder, { recursive: true });
  const json = join(folder, "space.json");
  const markdown = join(folder, "space.md");
  await writeFile(json, `${JSON.stringify(data, null, 2)}\n`);
  await writeFile(markdown, exportMarkdown(data));
  return { json, markdown };
}
