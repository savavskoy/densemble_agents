import { join } from "node:path";
import { z } from "zod";
import type { Board, VideoShape } from "./core/board.js";
import type { Editor } from "./core/editor.js";
import { writeExport } from "./core/export.js";
import type { FileStore, StoredFile } from "./core/files.js";
import type { Storage } from "./core/storage.js";
import type { Views } from "./core/views.js";
import type { Db } from "./db/db.js";
import { ContentError, describe } from "./model/reasons.js";
import { COLUMNS, type Actor, type Column, type Direction, type Elephant, type Material, type Person } from "./model/types.js";
import { withActivity, type AbilityCall, type AbilityResult, type AbilitySpec, type Json } from "../core-api.js";

const ref = z.string().trim().min(1).max(40);
const at = z.string().trim().min(10).max(40);
const expects = z.enum(["video", "photo", "audio", "file"]);
const item = z.object({
  description: z.string().trim().min(1).max(500), assignee: z.string().email().optional(), expects: expects.optional(),
  postId: ref.optional(), slot: z.number().int().min(0).max(20).optional(),
}).strict();
const proposed = z.array(z.object({ account: z.string().trim().min(1).max(32), format: z.string().trim().min(1).max(32).default("post") }).strict()).max(20);
const media = z.array(z.object({ materialId: ref, alt: z.string().max(1_000).optional() }).strict()).max(20);

const accountRef = z.string().trim().min(1).max(32);
/** Seconds, or `HH:MM:SS`, `MM:SS`, `SS` with an optional fraction (`.` or `,`), as `reels` writes them. */
const time = z.union([z.number().nonnegative(), z.string().trim().min(1).max(16)]);
const elephantRefs = z.array(z.string().trim().min(1).max(80)).max(50);
const schemas = {
  content_spaces: z.object({}).strict(),
  content_space_setup: z.object({
    space: ref.optional(), name: z.string().trim().min(1).max(100).optional(), kind: z.enum(["simple", "team"]).optional(),
    accounts: z.array(z.union([accountRef, z.object({ account: accountRef, label: z.string().trim().min(1).max(100),
      network: z.string().trim().min(1).max(32) }).strict()])).max(30).optional(),
    agents: z.array(z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)).max(20).optional(),
    members: z.array(z.object({ email: z.string().trim().email().max(200), name: z.string().trim().min(1).max(100),
      approver: z.boolean().optional() }).strict()).max(50).optional(),
  }).strict(),
  content_space_commands: z.object({ space: ref, network: z.string().trim().min(1).max(32).optional(),
    commands: z.array(z.string().trim().min(1).max(80)).max(12) }).strict(),
  content_list: z.object({ space: ref, column: z.enum(["ideas", "set_aside", ...COLUMNS] as [string, ...string[]]).optional(), idea: ref.optional(),
    elephant: z.string().trim().min(1).max(80).optional(), direction: z.string().trim().min(1).max(80).optional() }).strict(),
  content_get: z.object({ id: ref }).strict(),
  content_idea_add: z.object({ space: ref, title: z.string().trim().min(1).max(300), body: z.string().max(20_000).optional(),
    source: z.string().max(500).optional(), proposed: proposed.optional(), checklist: z.array(item).max(30).optional(), elephants: elephantRefs.optional() }).strict(),
  content_idea_update: z.object({ id: ref, title: z.string().trim().min(1).max(300).optional(), body: z.string().max(20_000).optional(),
    proposed: proposed.optional(), state: z.enum(["open", "set_aside"]).optional(),
    checklistAdd: z.array(item).max(30).optional(), checklistDone: z.array(ref).max(50).optional(), checklistRemove: z.array(ref).max(50).optional(),
    elephants: elephantRefs.optional() }).strict(),
  content_elephants: z.object({ space: ref }).strict(),
  content_elephant_manage: z.object({ space: ref,
    action: z.enum(["direction_add", "direction_update", "direction_delete", "elephant_add", "elephant_update", "elephant_delete"]),
    id: z.string().trim().min(1).max(80).optional(), name: z.string().trim().min(1).max(80).optional(),
    direction: z.string().trim().min(1).max(80).nullable().optional(), color: z.string().trim().min(1).max(20).optional(),
    state: z.enum(["favourite", "active", "archived"]).optional() }).strict(),
  content_material_attach: z.object({ idea: ref, path: z.string().trim().min(1).max(2_000).optional(), from: ref.optional(), item: ref.optional() }).strict(),
  content_files: z.object({ space: ref, elephant: z.string().trim().min(1).max(80).optional(), library: z.boolean().optional(),
    source: z.string().trim().min(1).max(2_000).optional() }).strict(),
  content_file_add: z.object({ space: ref, elephant: z.string().trim().min(1).max(80).optional(), library: z.boolean().optional(),
    path: z.string().trim().min(1).max(2_000).optional(), from: ref.optional(), name: z.string().trim().min(1).max(200).optional(),
    source: z.string().trim().max(2_000).optional() }).strict(),
  content_file_update: z.object({ id: ref, name: z.string().trim().min(1).max(200).optional(), source: z.string().trim().max(2_000).optional(),
    delete: z.literal(true).optional(), free: z.literal(true).optional() }).strict(),
  content_material_fetch: z.object({ id: ref }).strict(),
  content_post_write: z.object({ idea: ref.optional(), post: ref.optional(),
    title: z.string().trim().min(1).max(200).optional(), why: z.string().max(1_000).optional(), format: z.string().trim().min(1).max(32).optional(),
    texts: z.record(accountRef, z.string().max(100_000)).optional(), on: z.record(accountRef, z.boolean()).optional(), media: media.optional(),
    textOnly: z.record(accountRef, z.boolean()).optional(), firstComments: z.record(accountRef, z.string().max(10_000)).optional(),
    titles: z.record(accountRef, z.string().max(1_000)).optional(), script: z.string().max(20_000).optional(),
    remove: z.array(accountRef).min(1).max(20).optional(),
    basedOn: z.number().int().min(1).optional(), note: z.string().max(500).optional() }).strict(),
  content_checklist: z.object({ post: ref.optional(), idea: ref.optional(), add: z.array(z.string().trim().min(1).max(500)).max(30).optional(),
    rename: z.record(ref, z.string().trim().min(1).max(500)).optional(), remove: z.array(ref).max(50).optional(),
    done: z.record(ref, z.boolean()).optional() }).strict(),
  content_video_edit: z.object({ post: ref, segments: z.array(z.object({ material: ref, from: time, to: time,
    text: z.string().max(200).optional() }).strict()).min(1).max(40), subtitles: z.boolean().optional(), title: z.string().max(120).optional(),
  note: z.string().max(500).optional() }).strict(),
  content_video_choose: z.object({ post: ref, variant: z.union([ref, z.number().int().min(1)]) }).strict(),
  content_post_memes: z.object({ post: ref, memes: z.array(z.object({ materialId: ref,
    template: z.string().trim().url().max(2_000).refine((value) => /^https?:\/\//.test(value)).optional() }).strict()).max(12) }).strict(),
  content_post_move: z.object({ id: ref, to: z.enum(["work", "drafts", "ready"]), force: z.boolean().optional() }).strict(),
  content_approve: z.object({ id: ref, version: z.number().int().min(1) }).strict(),
  content_send_back: z.object({ id: ref, comment: z.string().trim().min(1).max(5_000) }).strict(),
  content_schedule: z.object({ id: ref, at }).strict(),
  content_unschedule: z.object({ id: ref }).strict(),
  content_mark_published: z.object({ id: ref, account: accountRef.optional(), url: z.string().url().max(2_000).optional() }).strict(),
  content_comment: z.object({ id: ref, text: z.string().trim().min(1).max(5_000) }).strict(),
  content_comment_added: z.object({ id: ref, account: accountRef, added: z.boolean().optional() }).strict(),
  content_inbox: z.object({}).strict(),
  content_board_link: z.object({}).strict(),
  content_export: z.object({ space: ref }).strict(),
} as const;

/** What people see while the agent calls each ability (core `AbilitySpec.activity`). */
const LABELS: Readonly<Record<string, AbilitySpec["activity"]>> = {
  content_spaces: "Дивлюся простори", content_space_setup: "Налаштовую простір", content_space_commands: "Налаштовую кнопки простору",
  content_list: "Переглядаю дошку", content_get: "Читаю картку", content_idea_add: (i) => `Додаю ідею${typeof i.title === "string" ? ` «${short(i.title)}»` : ""}`,
  content_idea_update: "Оновлюю ідею", content_elephants: "Дивлюся слонів", content_elephant_manage: "Змінюю слонів",
  content_material_attach: "Додаю матеріал до ідеї", content_files: "Дивлюся файли слонів", content_file_add: "Зберігаю файл у слона",
  content_file_update: "Змінюю файл слона", content_material_fetch: "Беру матеріал з дошки", content_post_write: "Пишу пост",
  content_checklist: "Оновлюю чекліст", content_video_edit: "Запускаю монтаж відео", content_video_choose: "Вибираю варіант відео",
  content_post_memes: "Пропоную меми", content_post_move: "Переношу пост", content_approve: "Погоджую пост",
  content_send_back: "Повертаю пост у роботу", content_schedule: "Планую публікацію", content_unschedule: "Знімаю з розкладу",
  content_mark_published: "Позначаю опублікованим", content_comment: "Пишу коментар", content_comment_added: "Читаю коментар",
  content_inbox: "Перевіряю нові повідомлення", content_board_link: "Беру посилання на дошку", content_export: "Експортую простір",
};
const short = (value: string): string => value.length > 40 ? `${value.slice(0, 39)}…` : value;

export const abilities: readonly AbilitySpec[] = withActivity([
  { name: "content_spaces", readOnly: true, input: schemas.content_spaces,
    description: "List the content board spaces you are permitted for (on the owner's word: every space, with `permitted`): kind, columns, members, target accounts, counts per column, plus the social accounts available to add." },
  { name: "content_space_setup", input: schemas.content_space_setup,
    description: "On the owner's word, create a space (or update one by id or name) and add to it: you and other agents, target accounts (social account ids, or {account,label,network:\"manual\"}), team members (approver: true lets a member of a team space approve posts in Ready; false takes it away). Adds only; removing is on the board." },
  { name: "content_space_commands", input: schemas.content_space_commands,
    description: "Replace a space's quick commands, the buttons above a post's chat that send their text to the agent in one click: the shared set shown on every network, or with network (a network kind such as \"linkedin\") the set shown only on that network's tabs, after the shared one. Up to 12 commands of 1–80 characters, in order; [] clears that set. On the word of the owner or a member of the space. content_spaces shows the current sets." },
  { name: "content_list", readOnly: true, input: schemas.content_list,
    description: "List a space's ideas and posts, optionally one column (ideas, set_aside, drafts, work, ready, approved, scheduled, comment, published; approved is the Planning queue, ready exists only in a team space) or one idea's posts. Column comment holds published posts still waiting for their first comments (commentsOwed). Filter by elephant (id, exact name, or \"none\" for ideas with no elephant) and/or direction (id or name). Ideas and posts show their elephants [{id,name}], main first." },
  { name: "content_get", readOnly: true, input: schemas.content_get,
    description: "Read one idea (i-…) or post (p-…) in full: text of the current version, version history, checklist, materials, approvals and comments." },
  { name: "content_idea_add", input: schemas.content_idea_add,
    description: "Add an idea to a space's Ideas, with its source, proposed posts (target account, format), a checklist of materials only people can provide, and elephants (existing ids or names, first = main)." },
  { name: "content_idea_update", input: schemas.content_idea_update,
    description: "Change an idea: title, body, proposed posts, checklist items (add, tick, remove), set it aside / restore it, or replace its elephants (existing ids or names, first = main; [] detaches all; works in any column without touching versions or approvals)." },
  { name: "content_elephants", readOnly: true, input: schemas.content_elephants,
    description: "A space's elephants (big themes) and directions (groups of elephants): each elephant's direction, state (favourite, active, archived), favourite order, number of cards (open ideas without posts plus posts) and when one last happened." },
  { name: "content_elephant_manage", input: schemas.content_elephant_manage,
    description: "Only on a person's word for this exact change: add, rename, recolour (color) or delete a direction, or add, rename, move to a direction (direction: id, name or null), set state (favourite, active, archived) or delete an elephant. id is the id or name of the direction/elephant changed. You may offer to add a missing elephant for a big source or occasion (see the instructions) and add it after a yes; never change directions or other elephants on your own." },
  { name: "content_material_attach", input: schemas.content_material_attach,
    description: "Attach a file to an idea as a material: path (a file in your workspace) or from (an elephant's or the space's shelf file, or a chat attachment, m-…; no copy on disk), optionally covering a checklist item (a slot item also puts the file into its post)." },
  { name: "content_files", readOnly: true, input: schemas.content_files,
    description: "Files kept in a space's elephants and on its shelf of permanent files (logo, fonts, intro): id, name, kind, bytes, duration, source (the link it came from, e.g. a YouTube video), freed (content removed from disk, fetched back on first use), elephant. Filter by elephant (id or name), library: true (the shelf), or source (a link: the file that is that video). Check here before downloading anything." },
  { name: "content_file_add", input: schemas.content_file_add,
    description: "Keep a file in an elephant (id or name) or on the space's shelf (library: true), on a person's request: path (a file in your workspace) or from (a chat attachment or another file, m-…), optional name and source (the link it came from). The same content twice is kept once." },
  { name: "content_file_update", input: schemas.content_file_update,
    description: "Change an elephant's or the shelf's file, only on a person's explicit word for this exact change: name, source (\"\" clears it), delete: true, or free: true (remove its content from disk; it needs a source and is fetched back on first use)." },
  { name: "content_material_fetch", input: schemas.content_material_fetch,
    description: "Copy a material (m-…) into your workspace under content-materials/ and return its path, to watch, cut or reuse it." },
  { name: "content_post_write", input: schemas.content_post_write,
    description: "Write a post: with idea + texts (one text per target account, e.g. {\"tg-main\": …, \"threads-main\": …}) one new draft for all those networks; with post a new version (texts of some networks, media, networks on/off, title). A vertical video (format \"vertical\", only for the space's youtube, instagram and tiktok accounts): texts are the YouTube description and the Instagram/TikTok captions, titles {account: title} the YouTube Shorts title (required, ≤100), script the plain-text brief for people (never published; changing it alone is no version, keeps approvals and column), media at most one video. Media is shared by all networks; textOnly {account: true} sends that network without any media, false gives it the media back. firstComments {account: text} sets a network's first comment, added under the post after it is out (\"\" clears it); it is part of the version. remove [account] takes networks out of a post in Drafts or In work altogether (its tab, text, title and first comment; a new version), unlike on: false, which keeps them; only on a person's word. A new version of a post waiting for approval or in the Planning queue returns it to In work and clears approvals. With post + title only it just renames the card (any column but Published): no new version, column and approvals stay." },
  { name: "content_checklist", input: schemas.content_checklist,
    description: "Change the checklist of what people must provide for a post (or an idea): add items (text), rename {id: text}, remove [id], tick done {id: true|false}. Not a version: approvals and the column stay. Only on a person's word or as part of your draft." },
  { name: "content_video_edit", input: schemas.content_video_edit,
    description: "Edit a vertical video In work into a variant, on a person's request in the post's chat: segments in order [{material (a video material of the post, m-…), from, to (seconds or HH:MM:SS / MM:SS), text? (on screen for that segment)}], 3–180 s in total, subtitles (default true; from transcripts of materials you prepared with reels_prepare), title (shown first seconds). Only the post's materials: no generated footage, voices or music. Returns at once with the variant number; it renders on the instance in the background and appears in the chat by itself with a ✓ button. Never choose it yourself." },
  { name: "content_video_choose", input: schemas.content_video_choose,
    description: "Make a ready variant (id or number) the post's video, only on a person's explicit word in the post's chat (\"бери другий\"): a new version recorded under that person, approvals cleared, as an upload into the slot." },
  { name: "content_post_memes", input: schemas.content_post_memes,
    description: "Whenever you make memes for a post (asked to, or your skills say the post gets one), suggest them here: photo materials of its idea (attach them first), each with an optional link to its template on a meme site. Replaces the post's suggestions ([] clears them). Suggestions are not part of the post: no version, never published; people drag the one they like into Media. Put your best meme into the post's media yourself." },
  { name: "content_post_move", input: schemas.content_post_move,
    description: "Move a post: Drafts → In work (work), In work → Drafts (drafts), In work → next step (ready; refused while checklist items are open unless force). In a team space ready goes to Ready, to wait for an approver. In a simple space there is no approval step: ready puts the post straight into the Planning queue, only on the owner's explicit word, recorded as his approval of the current version." },
  { name: "content_approve", input: schemas.content_approve,
    description: "Approve a post in Ready of a team space (it moves to the Planning queue), only on the explicit word of the owner or of an approver of the space in this chat, for the version they saw; it is recorded under their name. A simple space has no approval: use content_post_move with ready." },
  { name: "content_send_back", input: schemas.content_send_back,
    description: "Return a post from Ready of a team space to In work with a comment, on the word of the owner or an approver of the space." },
  { name: "content_schedule", input: schemas.content_schedule,
    description: "Give a post in the Planning queue a date and time (ISO 8601 with time zone, in the future), or a new time for a scheduled post. On the word of whoever may schedule in that space." },
  { name: "content_unschedule", input: schemas.content_unschedule,
    description: "Take a scheduled post back to the Planning queue before it goes out." },
  { name: "content_mark_published", input: schemas.content_mark_published,
    description: "Mark a scheduled post published by hand: one network (account, optional url) or all networks not out yet." },
  { name: "content_comment", input: schemas.content_comment,
    description: "Leave a comment on a post (your answer in the post's chat with people)." },
  { name: "content_comment_added", input: schemas.content_comment_added,
    description: "Mark a published network's first comment added under the post (added: false undoes it while the post waits in the comment column), on the word of the owner or a member of the space. When none is owed, the post moves to Published." },
  { name: "content_inbox", readOnly: true, input: schemas.content_inbox,
    description: "Comments people left for agents on posts in your spaces that no agent has read yet; reading marks them read." },
  { name: "content_board_link", readOnly: true, input: schemas.content_board_link,
    description: "The link that opens the board: on the owner's computer a keyed link for the owner alone; on a team board with Google sign-in its address, where each person signs in and sees only their spaces." },
  { name: "content_export", input: schemas.content_export,
    description: "Write a space's ideas, posts, versions, approvals and comments as JSON and Markdown under content-exports/ in your workspace." },
], LABELS);

const json = <T>(value: T): Json => JSON.parse(JSON.stringify(value)) as Json;

export interface AbilityDeps {
  db: Db; board: Board; views: Views; files: FileStore; link(): string;
  /** Spec 021: one stored copy per content, freeing and fetching back. */
  storage?: Storage | undefined;
  /** Spec 018: edits vertical videos through `reels`. */
  editor?: Editor | undefined;
  /** Spec 018: size and length of a stored video, when `reels` can tell. */
  probe?(file: string): Promise<VideoShape | undefined>;
  /** Accounts of `social` when it runs, for setting up spaces. */
  socialAccounts?(): { id: string; network: string; displayName: string; permittedAgents: readonly string[] }[] | undefined;
  /** The person the agent answers in a post's chat or a board chat (`call.conversation`). */
  speakerOf?(conversation: string): Person | undefined;
}

/**
 * In a post's chat the agent acts on the word of the person who wrote there; a call from a stale conversation has no
 * one's word. Elsewhere the core runs abilities only in the owner's own chat, so that is the owner's word.
 */
function actorOf(deps: AbilityDeps, call: AbilityCall): Actor {
  if (call.conversation === undefined) return { kind: "agent", agentId: call.agentId, ownerWord: call.owner };
  const speaker = deps.speakerOf?.(call.conversation);
  return { kind: "agent", agentId: call.agentId, ownerWord: false, ...(speaker === undefined ? {} : { speaker }) };
}

/** Seconds from a number or a `HH:MM:SS`, `MM:SS` or `SS` timecode with an optional fraction. */
export function seconds(value: number | string): number {
  if (typeof value === "number") return value;
  const match = /^(?:(\d+):)?(?:(\d{1,2}):)?(\d{1,2}(?:[.,]\d+)?|\d+(?:[.,]\d+)?)$/.exec(value.trim());
  if (match === null) throw new ContentError("CONTENT_BAD_INPUT", `time ${value}`);
  const [hours, minutes] = match[2] === undefined ? [0, Number(match[1] ?? 0)] : [Number(match[1]), Number(match[2])];
  return hours * 3600 + minutes * 60 + Number(match[3]!.replace(",", "."));
}

function parseTime(text: string): number {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(text)) throw new ContentError("CONTENT_TIME_INVALID");
  const value = Date.parse(text);
  if (!Number.isFinite(value)) throw new ContentError("CONTENT_TIME_INVALID");
  return value;
}

export async function invokeAbility(deps: AbilityDeps, name: string, args: unknown, call: AbilityCall): Promise<AbilityResult> {
  const schema = (schemas as Record<string, z.ZodType>)[name];
  if (schema === undefined) return { ok: false, code: "CONTENT_BAD_INPUT", message: describe("CONTENT_BAD_INPUT") };
  const parsed = schema.safeParse(args);
  if (!parsed.success) {
    return { ok: false, code: "CONTENT_BAD_INPUT", message: `${describe("CONTENT_BAD_INPUT")} ${parsed.error.issues.map((issue) => issue.path.join(".")).join(", ")}` };
  }
  const actor = actorOf(deps, call);
  try {
    return await run(deps, name, parsed.data, actor, call);
  } catch (caught) {
    if (caught instanceof ContentError) {
      return { ok: false, code: caught.code, message: `${describe(caught.code)}${caught.detail === undefined ? "" : ` (${caught.detail})`}` };
    }
    return { ok: false, code: "CONTENT_STORAGE_FAILED", message: describe("CONTENT_STORAGE_FAILED") };
  }
}

async function postSummary(deps: AbilityDeps, postId: string, actor: Actor) {
  const detail = await deps.board.post(actor, postId);
  const role = (await deps.board.role(detail.space.id, actor)) ?? "agent";
  const card = await deps.views.card(detail.post, detail.space, actor, role, detail.idea.title);
  return { id: card.id, idea: card.ideaId, title: card.title,
    nets: card.nets.map((net) => ({ account: net.account, on: net.on, state: net.state, url: net.url, comment: net.comment })),
    column: card.column, version: card.version, at: card.at === null ? null : new Date(card.at).toISOString(), publishState: card.publishState, cause: card.cause };
}

type Zoo = { directions: Direction[]; elephants: Elephant[] };

/** An elephant by id or case-insensitive exact name; a name shared by several prefers the not archived one. */
function elephantOf(zoo: Zoo, value: string): Elephant {
  const byId = zoo.elephants.find((elephant) => elephant.id === value);
  if (byId !== undefined) return byId;
  const named = zoo.elephants.filter((elephant) => elephant.name.toLowerCase() === value.trim().toLowerCase());
  const live = named.length > 1 ? named.filter((elephant) => !elephant.archived) : named;
  if (live.length === 0 && named.length === 0) throw new ContentError("CONTENT_ELEPHANT_UNKNOWN", value);
  if (live.length !== 1) throw new ContentError("CONTENT_ELEPHANT_AMBIGUOUS", value);
  return live[0]!;
}

function directionOf(zoo: Zoo, value: string): Direction {
  const found = zoo.directions.filter((direction) => direction.id === value || direction.name.toLowerCase() === value.trim().toLowerCase());
  const byId = found.find((direction) => direction.id === value);
  if (byId !== undefined) return byId;
  if (found.length === 0) throw new ContentError("CONTENT_ELEPHANT_UNKNOWN", value);
  if (found.length > 1) throw new ContentError("CONTENT_ELEPHANT_AMBIGUOUS", value);
  return found[0]!;
}

const elephantNames = (zoo: Zoo, ids: readonly string[]) =>
  ids.flatMap((id) => { const found = zoo.elephants.find((elephant) => elephant.id === id); return found === undefined ? [] : [{ id, name: found.name }]; });

async function zooSummary(deps: AbilityDeps, spaceId: string, zoo: Zoo) {
  const { board } = deps;
  const ideas = await board.listIdeas(spaceId, null);
  const posts = await board.listPosts(spaceId);
  const attached = await board.ideaElephants(ideas.map((idea) => idea.id));
  const withPosts = new Set(posts.map((post) => post.ideaId));
  const stats = new Map<string, { cards: number; lastAt: number | null }>();
  const count = (ideaId: string, at: number) => {
    for (const elephantId of attached.get(ideaId) ?? []) {
      const entry = stats.get(elephantId) ?? { cards: 0, lastAt: null };
      stats.set(elephantId, { cards: entry.cards + 1, lastAt: entry.lastAt === null || at > entry.lastAt ? at : entry.lastAt });
    }
  };
  for (const idea of ideas) if (idea.state === "open" && !withPosts.has(idea.id)) count(idea.id, idea.updatedAt);
  for (const post of posts) count(post.ideaId, post.publishedAt ?? post.at ?? post.updatedAt);
  const names = new Map(zoo.directions.map((direction) => [direction.id, direction.name]));
  const files = new Map<string, number>();
  for (const material of await board.spaceFiles(spaceId)) {
    if (material.elephantId !== null) files.set(material.elephantId, (files.get(material.elephantId) ?? 0) + 1);
  }
  return {
    directions: zoo.directions.map((direction) => ({ id: direction.id, name: direction.name, color: direction.color })),
    elephants: zoo.elephants.map((elephant) => {
      const entry = stats.get(elephant.id);
      return { id: elephant.id, name: elephant.name, direction: elephant.directionId === null ? null : { id: elephant.directionId, name: names.get(elephant.directionId) ?? "" },
        state: elephant.archived ? "archived" : elephant.favourite !== null ? "favourite" : "active", favourite: elephant.favourite,
        cards: entry?.cards ?? 0, files: files.get(elephant.id) ?? 0, lastAt: entry?.lastAt === null || entry?.lastAt === undefined ? null : new Date(entry.lastAt).toISOString() };
    }),
  };
}

/** A link without its scheme, `www.` and trailing slash, and a YouTube video by its id, to match a file's source. */
function sameLink(link: string): string {
  const value = link.trim();
  const youtube = /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|live\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/.exec(value);
  if (youtube !== null) return `youtube:${youtube[1]}`;
  return value.replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/+$/, "").toLowerCase();
}

function fileSummary(zoo: Zoo, material: Material) {
  return { id: material.id, name: material.name, kind: material.kind, bytes: material.bytes, duration: material.duration, source: material.source || null,
    freed: material.freedAt !== null, library: material.library,
    elephant: material.elephantId === null ? null : elephantNames(zoo, [material.elephantId])[0] ?? null };
}

const keepOne = async (deps: AbilityDeps, spaceId: string, stored: StoredFile): Promise<StoredFile> =>
  deps.storage === undefined ? stored : deps.storage.keepOne(spaceId, stored);

async function release(deps: AbilityDeps, files: readonly string[]): Promise<void> {
  if (deps.storage !== undefined) { await deps.storage.release(files); return; }
  for (const file of await deps.board.unusedFiles(files)) await deps.files.remove(file).catch(() => undefined);
}

async function elephantIds(deps: AbilityDeps, actor: Actor, spaceId: string, values: readonly string[]): Promise<string[]> {
  const { space } = await deps.board.readSpace(spaceId, actor);
  const zoo = await deps.board.zoo(space.id);
  return values.map((value) => elephantOf(zoo, value).id);
}

async function run(deps: AbilityDeps, name: string, input: any, actor: Actor, call: AbilityCall): Promise<AbilityResult> {
  const { board, views } = deps;
  switch (name) {
    case "content_spaces": {
      const setup = board.ownerWord(actor);
      const permitted = new Set((await board.spaces(actor)).map((space) => space.id));
      const spaces = [];
      for (const space of setup ? await board.allSpaces(actor) : await board.spaces(actor)) {
        const posts = await board.listPosts(space.id);
        const counts: Record<string, number> = { ideas: (await board.listIdeas(space.id, "open")).length };
        for (const post of posts) counts[post.column] = (counts[post.column] ?? 0) + 1;
        spaces.push({ ...views.space(space, "agent"), permitted: permitted.has(space.id), counts });
      }
      const social = (deps.socialAccounts?.() ?? []).map((account) => ({ id: account.id, network: account.network,
        displayName: account.displayName, yours: actor.kind === "agent" && account.permittedAgents.includes(actor.agentId) }));
      return { ok: true, spaces: json(spaces), socialAccounts: json(social),
        ...(spaces.length === 0 ? { message: "No spaces yet. Set one up yourself with content_space_setup on the owner's word." } : {}) };
    }
    case "content_space_setup": {
      const known = new Map((deps.socialAccounts?.() ?? []).map((account) => [account.id, account]));
      const accounts = (input.accounts ?? []).map((entry: string | { account: string; label: string; network: string }) => {
        if (typeof entry !== "string") return entry;
        const found = known.get(entry);
        if (found === undefined) throw new ContentError("CONTENT_ACCOUNT_UNKNOWN", entry);
        return { account: found.id, label: found.displayName, network: found.network };
      });
      const all = await board.allSpaces(actor);
      let space = input.space !== undefined ? all.find((item) => item.id === input.space)
        : all.find((item) => input.name !== undefined && item.name.toLowerCase() === input.name.toLowerCase());
      if (input.space !== undefined && space === undefined) throw new ContentError("CONTENT_SPACE_UNKNOWN");
      const created = space === undefined;
      if (space === undefined) {
        if (input.name === undefined) throw new ContentError("CONTENT_BAD_INPUT", "name");
        space = await board.createSpace(actor, { name: input.name, kind: input.kind ?? "simple" });
      } else if (input.name !== undefined && input.space !== undefined) {
        space = await board.updateSpace(actor, space.id, { name: input.name });
      }
      const agents = new Set<string>(input.agents ?? []);
      if (actor.kind === "agent" && actor.agentId !== "owner-local") agents.add(actor.agentId);
      for (const agentId of agents) await board.setAgent(actor, space.id, agentId, true);
      for (const account of accounts) await board.setAccount(actor, space.id, account.account, { label: account.label, network: account.network });
      for (const member of input.members ?? []) await board.setMember(actor, space.id, member.email, member.name, member.approver);
      const result = await board.space(space.id);
      return { ok: true, created, space: json(views.space(result, "agent")),
        message: `${created ? "Created" : "Updated"} space "${result.name}".` };
    }
    case "content_space_commands": {
      const space = await board.setCommands(actor, input.space, { network: input.network, commands: input.commands });
      return { ok: true, commands: json(space.commands), message: `Quick commands of "${space.name}" updated.` };
    }
    case "content_list": {
      const { space } = await board.readSpace(input.space, actor);
      const zoo = await board.zoo(space.id);
      const column = input.column as Column | "ideas" | "set_aside" | undefined;
      const ideas = column === undefined || column === "ideas" || column === "set_aside"
        ? await board.listIdeas(space.id, column === "set_aside" ? "set_aside" : "open") : [];
      const posts = column === "ideas" || column === "set_aside" ? [] : await board.listPosts(space.id, { column, ideaId: input.idea });
      const attached = await board.ideaElephants([...new Set([...ideas.map((idea) => idea.id), ...posts.map((post) => post.ideaId)])]);
      const none = input.elephant !== undefined && input.elephant.trim().toLowerCase() === "none";
      const elephant = input.elephant === undefined || none ? undefined : elephantOf(zoo, input.elephant).id;
      const direction = input.direction === undefined ? undefined : directionOf(zoo, input.direction).id;
      const inDirection = new Set(zoo.elephants.filter((item) => item.directionId === direction).map((item) => item.id));
      const matches = (ideaId: string) => {
        const ids = attached.get(ideaId) ?? [];
        if (none && ids.length > 0) return false;
        if (elephant !== undefined && !ids.includes(elephant)) return false;
        return direction === undefined || ids.some((id) => inDirection.has(id));
      };
      return {
        ok: true,
        ideas: json(await Promise.all(ideas.filter((idea) => (input.idea === undefined || idea.id === input.idea) && matches(idea.id)).map(async (idea) => {
          const ids = attached.get(idea.id) ?? [];
          return { ...(await views.idea(idea, space, ids)), elephants: elephantNames(zoo, ids) };
        }))),
        posts: json(await Promise.all(posts.filter((post) => matches(post.ideaId)).map(async (post) => {
          const ids = attached.get(post.ideaId) ?? [];
          const card = await views.card(post, space, actor, "agent", undefined, ids);
          return { ...card, at: card.at === null ? null : new Date(card.at).toISOString(), waits: undefined, elephants: elephantNames(zoo, ids) };
        }))),
      };
    }
    case "content_get": {
      if (String(input.id).startsWith("p-")) {
        const view = await views.post(input.id, actor);
        const zoo = await board.zoo(view.space.id);
        return { ok: true, post: json({ ...view, post: { ...view.post, elephants: elephantNames(zoo, view.post.elephants) },
          idea: { ...view.idea, elephants: elephantNames(zoo, view.idea.elephants) } }) };
      }
      const found = await board.idea(actor, input.id);
      const space = await board.space(found.idea.spaceId);
      const ideaView = await views.idea(found.idea, space);
      const zoo = await board.zoo(space.id);
      return { ok: true, idea: json({ ...ideaView, elephants: elephantNames(zoo, ideaView.elephants), checklist: found.checklist,
        materials: found.materials.map((material) => views.material(material, space)), posts: found.posts.map((post) => ({ id: post.id, title: post.title, accounts: post.targets.map((target) => target.account), column: post.column })),
        comments: found.comments }) };
    }
    case "content_idea_add": {
      const elephants = input.elephants === undefined || input.elephants.length === 0 ? undefined
        : await elephantIds(deps, actor, input.space, input.elephants);
      const idea = await board.addIdea(actor, { spaceId: input.space, title: input.title, body: input.body, source: input.source,
        proposed: input.proposed, checklist: input.checklist, elephants });
      return { ok: true, id: idea.id, message: `Idea ${idea.id} added to Ideas.` };
    }
    case "content_idea_update": {
      const onlyElephants = input.elephants !== undefined && input.title === undefined && input.body === undefined && input.proposed === undefined
        && input.state === undefined;
      if (!onlyElephants) await board.updateIdea(actor, input.id, { title: input.title, body: input.body, proposed: input.proposed, state: input.state });
      if (input.elephants !== undefined) {
        const { idea } = await board.idea(actor, input.id);
        await board.setIdeaElephants(actor, idea.id, await elephantIds(deps, actor, idea.spaceId, input.elephants));
      }
      for (const added of input.checklistAdd ?? []) await board.addChecklistItem(actor, input.id, added);
      for (const done of input.checklistDone ?? []) await board.updateChecklistItem(actor, done, { done: true });
      for (const removed of input.checklistRemove ?? []) await board.updateChecklistItem(actor, removed, { remove: true });
      const found = await board.idea(actor, input.id);
      return { ok: true, id: input.id, state: found.idea.state, checklist: json(found.checklist) };
    }
    case "content_elephants": {
      const zoo = await board.readZoo(actor, input.space);
      const { space } = await board.readSpace(input.space, actor);
      const summary = await zooSummary(deps, space.id, zoo);
      return { ok: true, directions: json(summary.directions), elephants: json(summary.elephants) };
    }
    case "content_elephant_manage": {
      const { space } = await board.readSpace(input.space, actor);
      const zoo = await board.zoo(space.id);
      const need = (field: string, value: unknown) => { if (value === undefined) throw new ContentError("CONTENT_BAD_INPUT", field); };
      const directionArg = input.direction === undefined ? undefined
        : input.direction === null || String(input.direction).toLowerCase() === "none" ? null : directionOf(zoo, input.direction).id;
      let message: string;
      switch (input.action) {
        case "direction_add":
          need("name", input.name);
          message = `Direction "${(await board.addDirection(actor, space.id, input.name)).name}" added.`;
          break;
        case "direction_update":
          need("id", input.id);
          message = `Direction "${(await board.updateDirection(actor, directionOf(zoo, input.id).id, { name: input.name, color: input.color })).name}" updated.`;
          break;
        case "direction_delete": {
          need("id", input.id);
          const direction = directionOf(zoo, input.id);
          await board.deleteDirection(actor, direction.id);
          message = `Direction "${direction.name}" deleted; its elephants have no direction now.`;
          break;
        }
        case "elephant_add":
          need("name", input.name);
          message = `Elephant "${(await board.addElephant(actor, space.id, { name: input.name, directionId: directionArg ?? null })).name}" added.`;
          break;
        case "elephant_update":
          need("id", input.id);
          message = `Elephant "${(await board.updateElephant(actor, elephantOf(zoo, input.id).id,
            { name: input.name, directionId: directionArg, state: input.state })).name}" updated.`;
          break;
        default: {
          need("id", input.id);
          const elephant = elephantOf(zoo, input.id);
          await release(deps, await board.deleteElephant(actor, elephant.id));
          message = `Elephant "${elephant.name}" deleted; its ideas and posts stay.`;
        }
      }
      const summary = await zooSummary(deps, space.id, await board.zoo(space.id));
      return { ok: true, message, directions: json(summary.directions), elephants: json(summary.elephants) };
    }
    case "content_material_attach": {
      if ((input.path === undefined) === (input.from === undefined)) throw new ContentError("CONTENT_BAD_INPUT", "path or from");
      const found = await board.idea(actor, input.idea);
      if (input.from !== undefined) {
        const used = await board.useFile(actor, input.from, found.idea.id);
        return { ok: true, id: used.id, kind: used.kind, bytes: used.bytes };
      }
      const stored = await keepOne(deps, found.idea.spaceId, await deps.files.copyFromWorkspace(found.idea.spaceId, call.workspace, input.path));
      const shape = stored.kind === "video" ? await deps.probe?.(stored.file) : undefined;
      const material = await board.addMaterial(actor, { ideaId: input.idea, itemId: input.item, ...stored, ...(shape === undefined ? {} : { shape }) });
      return { ok: true, id: material.id, kind: material.kind, bytes: material.bytes };
    }
    case "content_material_fetch": {
      const material = await board.material(actor, input.id);
      if (material.freedAt !== null) {
        if (material.elephantId === null || material.source === "" || deps.storage === undefined) throw new ContentError("CONTENT_FILE_GONE");
        await deps.storage.fetchBack(actor, material.id);
        throw new ContentError("CONTENT_FILE_FREED", "downloading it back from its source now");
      }
      const path = await deps.files.copyToWorkspace(material.file, material.name, call.workspace);
      await board.touchFile(material.id);
      return { ok: true, path, kind: material.kind, mime: material.mime };
    }
    case "content_files": {
      const { space } = await board.readSpace(input.space, actor);
      const zoo = await board.zoo(space.id);
      const elephant = input.elephant === undefined ? undefined : elephantOf(zoo, input.elephant).id;
      const wanted = input.source === undefined ? undefined : sameLink(input.source);
      const list = (await board.spaceFiles(space.id)).filter((material) => (elephant === undefined || material.elephantId === elephant)
        && (input.library !== true || material.library) && (wanted === undefined || sameLink(material.source) === wanted));
      return { ok: true, files: json(list.map((material) => fileSummary(zoo, material))) };
    }
    case "content_file_add": {
      if ((input.path === undefined) === (input.from === undefined)) throw new ContentError("CONTENT_BAD_INPUT", "path or from");
      if ((input.elephant === undefined) === (input.library !== true)) throw new ContentError("CONTENT_BAD_INPUT", "elephant or library");
      const { space } = await board.readSpace(input.space, actor);
      const zoo = await board.zoo(space.id);
      const owner = input.elephant === undefined ? { library: true } : { elephantId: elephantOf(zoo, input.elephant).id };
      let stored;
      let shape;
      if (input.from !== undefined) {
        const from = await board.material(actor, input.from);
        if (from.spaceId !== space.id) throw new ContentError("CONTENT_NOT_FOUND", input.from);
        if (from.freedAt !== null) throw new ContentError("CONTENT_FILE_GONE");
        stored = { file: from.file, name: from.name, mime: from.mime, kind: from.kind, bytes: from.bytes, sha256: from.sha256 };
        shape = from.width === null || from.height === null || from.duration === null ? undefined
          : { width: from.width, height: from.height, duration: from.duration };
      } else {
        stored = await keepOne(deps, space.id, await deps.files.copyFromWorkspace(space.id, call.workspace, input.path));
        shape = stored.kind === "video" ? await deps.probe?.(stored.file) : undefined;
      }
      const { material, existing } = await board.addFile(actor, { spaceId: space.id, ...owner, ...stored, name: input.name ?? stored.name,
        source: input.source, ...(shape === undefined ? {} : { shape }) });
      if (existing && input.from === undefined) await release(deps, [stored.file]);
      return { ok: true, file: json(fileSummary(zoo, material)), ...(existing ? { message: "This file is there already." } : {}) };
    }
    case "content_file_update": {
      const material = await board.material(actor, input.id);
      if (input.delete === true) {
        await release(deps, [await board.deleteFile(actor, material.id)]);
        return { ok: true, deleted: true };
      }
      if (input.name !== undefined || input.source !== undefined) await board.updateFile(actor, material.id, { name: input.name, source: input.source });
      if (input.free === true) {
        if (deps.storage === undefined) throw new ContentError("CONTENT_FETCH_UNAVAILABLE");
        await deps.storage.free(actor, material.id);
      }
      return { ok: true, file: json(fileSummary(await board.zoo(material.spaceId), await board.material(actor, material.id))) };
    }
    case "content_post_write": {
      if (input.post !== undefined) {
        // Removals go first, each checked against the version the agent saw; then nothing may name a removed network.
        let basedOn = input.basedOn;
        const removed = new Set((input.remove ?? []) as string[]);
        const named = [input.texts, input.on, input.textOnly, input.firstComments, input.titles].flatMap((record) => Object.keys(record ?? {}));
        if (named.some((account) => removed.has(account))) throw new ContentError("CONTENT_BAD_INPUT", "a removed network is named");
        for (const account of removed) basedOn = (await board.removeTarget(actor, input.post, account, basedOn)).version;
        // The script is not a version (spec 018 FR-003), saved once the version is; a new title alone is a rename.
        const versioned = ["texts", "on", "media", "textOnly", "firstComments", "titles", "why"].some((key) => input[key] !== undefined);
        if (versioned) {
          await board.writeVersion(actor, input.post, { texts: input.texts, on: input.on, media: input.media, textOnly: input.textOnly,
            firstComments: input.firstComments, titles: input.titles, title: input.title, why: input.why,
            expectedVersion: basedOn, note: input.note });
        } else if (input.title !== undefined) await board.renamePost(actor, input.post, input.title as string);
        else if (input.script === undefined && input.remove === undefined) throw new ContentError("CONTENT_BAD_INPUT", "nothing to write");
        if (input.script !== undefined) await board.setScript(actor, input.post, input.script);
        return { ok: true, ...(await postSummary(deps, input.post, actor)) };
      }
      if (input.idea === undefined || input.texts === undefined) throw new ContentError("CONTENT_BAD_INPUT", "idea and texts, or post");
      const post = await board.createDraft(actor, { ideaId: input.idea, title: input.title, why: input.why, format: input.format, texts: input.texts,
        media: input.media, textOnly: input.textOnly, firstComments: input.firstComments, titles: input.titles, script: input.script, note: input.note });
      return { ok: true, ...(await postSummary(deps, post.id, actor)) };
    }
    case "content_checklist": {
      if ((input.post === undefined) === (input.idea === undefined)) throw new ContentError("CONTENT_BAD_INPUT", "post or idea");
      const ideaId = input.idea ?? (await board.post(actor, input.post)).post.ideaId;
      const known = new Set((await board.idea(actor, ideaId)).checklist.map((entry) => entry.id));
      const mine = (itemId: string) => { if (!known.has(itemId)) throw new ContentError("CONTENT_NOT_FOUND", itemId); return itemId; };
      for (const [itemId, description] of Object.entries(input.rename ?? {}) as [string, string][]) {
        await board.updateChecklistItem(actor, mine(itemId), { description });
      }
      for (const [itemId, done] of Object.entries(input.done ?? {}) as [string, boolean][]) await board.updateChecklistItem(actor, mine(itemId), { done });
      for (const itemId of input.remove ?? []) await board.updateChecklistItem(actor, mine(itemId), { remove: true });
      for (const description of input.add ?? []) await board.addChecklistItem(actor, ideaId, { description, postId: input.post });
      const found = await board.idea(actor, ideaId);
      return { ok: true, checklist: json(found.checklist.filter((entry) => entry.postId === null || entry.postId === input.post)
        .map((entry) => ({ id: entry.id, description: entry.description, done: entry.done }))) };
    }
    case "content_video_edit": {
      if (deps.editor === undefined) throw new ContentError("CONTENT_REELS_UNAVAILABLE");
      const variant = await deps.editor.edit(actor, input.post, { subtitles: input.subtitles, title: input.title, note: input.note,
        segments: input.segments.map((segment: { material: string; from: number | string; to: number | string; text?: string }) =>
          ({ material: segment.material, from: seconds(segment.from), to: seconds(segment.to), text: segment.text })) });
      return { ok: true, variant: variant.id, n: variant.n,
        message: `Variant ${variant.n} is rendering on the instance; it appears in the post's chat with a ✓ button when ready. Tell the person it is coming.` };
    }
    case "content_video_choose": {
      const variants = (await board.post(actor, input.post)).variants;
      const variant = typeof input.variant === "number" ? variants.find((item) => item.n === input.variant)
        : variants.find((item) => item.id === input.variant);
      if (variant === undefined) throw new ContentError("CONTENT_NOT_FOUND", String(input.variant));
      await board.chooseVariant(actor, input.post, variant.id);
      return { ok: true, ...(await postSummary(deps, input.post, actor)) };
    }
    case "content_post_memes": {
      const post = await board.setMemes(actor, input.post, input.memes);
      return { ok: true, id: post.id, memes: post.memes.length };
    }
    case "content_post_move": {
      if (input.to === "work") await board.takeIntoWork(actor, input.id);
      else if (input.to === "drafts") await board.backToDrafts(actor, input.id);
      else await board.submit(actor, input.id, input.force ?? false);
      return { ok: true, ...(await postSummary(deps, input.id, actor)) };
    }
    case "content_approve":
      await board.approve(actor, input.id, input.version);
      return { ok: true, ...(await postSummary(deps, input.id, actor)) };
    case "content_send_back":
      await board.sendBack(actor, input.id, input.comment);
      return { ok: true, ...(await postSummary(deps, input.id, actor)) };
    case "content_schedule":
      await board.schedule(actor, input.id, parseTime(input.at));
      return { ok: true, ...(await postSummary(deps, input.id, actor)) };
    case "content_unschedule":
      await board.unschedule(actor, input.id);
      return { ok: true, ...(await postSummary(deps, input.id, actor)) };
    case "content_mark_published":
      await board.markPublished(actor, input.id, input.account, input.url);
      return { ok: true, ...(await postSummary(deps, input.id, actor)) };
    case "content_comment_added":
      await board.markComment(actor, input.id, input.account, input.added ?? true);
      return { ok: true, ...(await postSummary(deps, input.id, actor)) };
    case "content_comment": {
      const comment = await board.addComment(actor, input.id, input.text, false);
      return { ok: true, id: comment.id };
    }
    case "content_inbox": {
      const comments = await board.inbox(actor);
      return { ok: true, comments: json(comments.map((comment) => ({ ...comment, authorName: views.nameOf(comment.author) }))) };
    }
    case "content_board_link":
      if (!call.owner && call.agentId !== "owner-local") throw new ContentError("CONTENT_OWNER_WORD_REQUIRED");
      return { ok: true, url: deps.link() };
    case "content_export": {
      const { space } = await board.readSpace(input.space, actor);
      const folder = join(call.workspace, "content-exports", `${space.id}-${new Date().toISOString().slice(0, 10)}`);
      const written = await writeExport(deps.db, space.id, folder);
      return { ok: true, ...written };
    }
    default:
      throw new ContentError("CONTENT_BAD_INPUT");
  }
}
