import { randomUUID } from "node:crypto";
import type { Db } from "../db/db.js";
import { ContentError } from "../model/reasons.js";
import type { SocialOutcome } from "../social.js";
import {
  actorId, columnsOf, commentLimit, DEFAULT_COMMANDS, type Actor, type Approval, type Person, type ChecklistItem, type Column, type Comment, type Expects, type Idea,
  type Material, type MediaRef, type MemeRef, type Post, type PostTarget, type PostVersion, type PublishState, type Screen, type Space, type SpaceCommands, type SpaceKind,
  type CommentState, type TargetState, type Direction, type Elephant, type ElephantState, type Variant, type VariantState, type Voice, PALETTE,
} from "../model/types.js";
import { textProblem, VERTICAL, videoNetwork } from "../model/video.js";

export type Role = "owner" | "member" | "agent";

/** A person's board chat (spec 019); `session` is bumped by `/new`. */
export interface BoardChatRow { id: string; spaceId: string; person: string; session: number }
/** `author` is `person:<email>`, `agent:<id>` or `content` (a note of the board). */
export interface BoardMessage { id: string; author: string; text: string; createdAt: number; attachments: string[]; voice: string | null }

/** What happens around the board when its state changes; the module wires these to scheduling, `social` and chats. */
export interface BoardHooks {
  /** A post entered Scheduled (or was rescheduled). */
  scheduled(post: Post): Promise<void>;
  /** A post left Scheduled before it went out. */
  unscheduled(post: Post): void;
  /** Final say on whether a post can go out on its account (e.g. `social` limits); throws ContentError to refuse. */
  check(post: Post, version: PostVersion): Promise<void>;
  /** A person wrote to the space's agent in a post's chat (FR-012), with what was on their screen (FR-034). */
  commentForAgents(space: Space, post: Post, comment: Comment, author: Person, screen?: Screen): void;
  /** Notices to the owner were queued (spec 014); deliver them now. */
  noticed(): void;
}

export const id = (prefix: string): string => `${prefix}-${randomUUID().replace(/-/g, "").slice(0, 10)}`;
const num = (value: unknown): number => Number(value);
const numOrNull = (value: unknown): number | null => value === null || value === undefined ? null : Number(value);
const json = (value: unknown): string => JSON.stringify(value);
const parsed = <T>(value: unknown): T => (typeof value === "string" ? JSON.parse(value) : value) as T;

type Row = Record<string, unknown>;

/** A file's shown name (spec 021): trimmed, at most 200 characters. */
const safeLabel = (name: string): string => name.trim().slice(0, 200) || "file";
/** A file's source link (spec 021): an http(s) link, or "" for none. */
const cleanSource = (link: string): string => {
  const value = link.trim();
  if (value === "") return "";
  if (!/^https?:\/\//i.test(value) || value.length > 2_000) throw new ContentError("CONTENT_BAD_INPUT", "source");
  return value;
};

const toIdea = (row: Row): Idea => ({
  id: String(row.id), spaceId: String(row.space_id), title: String(row.title), body: String(row.body), source: String(row.source),
  author: String(row.author), state: row.state as Idea["state"], proposed: parsed(row.proposed),
  createdAt: num(row.created_at), updatedAt: num(row.updated_at), keepFiles: Boolean(row.keep_files),
});
const toDirection = (row: Row): Direction => ({
  id: String(row.id), spaceId: String(row.space_id), name: String(row.name), color: String(row.color), position: num(row.position),
  createdAt: num(row.created_at),
});
const toElephant = (row: Row): Elephant => ({
  id: String(row.id), spaceId: String(row.space_id), name: String(row.name), directionId: (row.direction_id ?? null) as string | null,
  archived: Boolean(row.archived), favourite: numOrNull(row.fav_position), createdAt: num(row.created_at), updatedAt: num(row.updated_at),
});
const toTarget = (row: Row): PostTarget => ({
  account: String(row.account), on: Boolean(row.on), position: num(row.position), state: (row.state ?? null) as TargetState | null,
  socialId: (row.social_id ?? null) as string | null, code: (row.code ?? null) as string | null, url: (row.url ?? null) as string | null,
  publishedAt: numOrNull(row.published_at), publishedBy: (row.published_by ?? null) as string | null,
  comment: (row.comment ?? null) as CommentState | null,
});
/** The most urgent state among a scheduled post's networks. */
const URGENT: readonly PublishState[] = ["failed", "missed", "due", "handed", "waiting"];
const summary = (column: Column, targets: readonly PostTarget[]): PublishState | null => {
  if (column !== "scheduled") return null;
  const states = new Set(targets.filter((target) => target.on).map((target) => target.state));
  return URGENT.find((state) => states.has(state)) ?? null;
};
const toPost = (row: Row, targets: PostTarget[]): Post => ({
  id: String(row.id), spaceId: String(row.space_id), ideaId: String(row.idea_id), title: String(row.title ?? ""), why: String(row.why ?? ""),
  format: String(row.format), column: row.col as Column, version: num(row.version), targets, at: numOrNull(row.at),
  publishState: summary(row.col as Column, targets),
  code: (row.code ?? null) as string | null ?? targets.find((target) => target.on && target.code !== null)?.code ?? null,
  publishedAt: numOrNull(row.published_at), createdAt: num(row.created_at), updatedAt: num(row.updated_at), doneAt: numOrNull(row.done_at),
  memes: parsed<MemeRef[] | null>(row.memes) ?? [],
  script: String(row.script ?? ""),
});
const toItem = (row: Row): ChecklistItem => ({
  id: String(row.id), ideaId: String(row.idea_id), postId: (row.post_id ?? null) as string | null, description: String(row.description),
  assignee: (row.assignee ?? null) as string | null, expects: (row.expects ?? null) as Expects | null, slot: numOrNull(row.slot),
  done: Boolean(row.done), materialId: (row.material_id ?? null) as string | null, position: num(row.position),
});
const toMaterial = (row: Row): Material => ({
  id: String(row.id), spaceId: String(row.space_id), ideaId: (row.idea_id ?? null) as string | null, name: String(row.name), mime: String(row.mime),
  kind: row.kind as Material["kind"], bytes: num(row.bytes), sha256: String(row.sha256), file: String(row.file),
  addedBy: String(row.added_by), createdAt: num(row.created_at),
  width: numOrNull(row.width), height: numOrNull(row.height), duration: numOrNull(row.duration),
  elephantId: (row.elephant_id ?? null) as string | null, library: Boolean(row.library), chatId: (row.chat_id ?? null) as string | null,
  source: String(row.source ?? ""), freedAt: numOrNull(row.freed_at), usedAt: numOrNull(row.used_at),
});
const toVariant = (row: Row): Variant => ({
  id: String(row.id), postId: String(row.post_id), n: num(row.n), state: row.state as VariantState,
  materialId: (row.material_id ?? null) as string | null, code: (row.code ?? null) as string | null, request: parsed(row.request),
  note: String(row.note ?? ""), author: String(row.author), createdAt: num(row.created_at), doneAt: numOrNull(row.done_at),
});
const toVersion = (row: Row): PostVersion => ({
  n: num(row.n), texts: parsed(row.texts) ?? {}, media: parsed(row.media), textOnly: parsed(row.text_only) ?? [],
  firstComments: parsed(row.first_comments) ?? {}, titles: parsed(row.titles) ?? {}, author: String(row.author), note: String(row.note),
  createdAt: num(row.created_at),
});

/** The title of one network in a version, or "" (spec 018). */
export const titleOf = (version: PostVersion, account: string): string => version.titles[account] ?? "";

/** Titles after a change: a blank title is none; kept sorted, so equal sets compare equal. */
const withTitles = (current: Readonly<Record<string, string>>, change: Readonly<Record<string, string>> | undefined): Record<string, string> => {
  const next: Record<string, string> = { ...current };
  for (const [account, text] of Object.entries(change ?? {})) {
    if (text.trim() === "") delete next[account];
    else next[account] = text.trim();
  }
  return Object.fromEntries(Object.entries(next).sort(([a], [b]) => a.localeCompare(b)));
};

/** The text of one network in a version. */
export const textOf = (version: PostVersion, account: string): string => version.texts[account] ?? "";

/** The media one network gets: none when it goes out as text only (FR-040). */
export const mediaOf = (version: PostVersion, account: string): MediaRef[] => version.textOnly.includes(account) ? [] : version.media;

/** The first comment of one network in a version, or "" (spec 014). */
export const firstCommentOf = (version: PostVersion, account: string): string => version.firstComments[account] ?? "";

/** First comments after a change: a blank comment is none (spec 014 FR-001); kept sorted, so equal sets compare equal. */
const withFirstComments = (current: Readonly<Record<string, string>>, change: Readonly<Record<string, string>> | undefined): Record<string, string> => {
  const next: Record<string, string> = { ...current };
  for (const [account, text] of Object.entries(change ?? {})) {
    if (text.trim() === "") delete next[account];
    else next[account] = text.trim();
  }
  return Object.fromEntries(Object.entries(next).sort(([a], [b]) => a.localeCompare(b)));
};

/** `textOnly` after switching some networks' media off (true) or on (false); sorted, so equal lists compare equal. */
/** A card's title from its text when nobody named it: the first line, at most 6 words and 60 characters. */
const titleFromText = (text: string): string => {
  const line = text.trim().split("\n")[0]!.replace(/\s+/g, " ").trim();
  const words = line.split(" ");
  let title = words.slice(0, 6).join(" ");
  if (title.length > 60) title = title.slice(0, 60).trimEnd();
  return title.length < line.length ? `${title}…` : title;
};

const withTextOnly = (current: readonly string[], change: Record<string, boolean> | undefined): string[] => {
  const accounts = new Set(current);
  for (const [account, off] of Object.entries(change ?? {})) {
    if (off) accounts.add(account);
    else accounts.delete(account);
  }
  return [...accounts].sort();
};
const toApproval = (row: Row): Approval => ({
  id: String(row.id), version: num(row.version), step: row.step as Approval["step"], by: String(row.by), via: (row.via ?? null) as string | null,
  at: num(row.at), clearedAt: numOrNull(row.cleared_at),
});
const toComment = (row: Row): Comment => ({
  id: String(row.id), postId: (row.post_id ?? null) as string | null, ideaId: (row.idea_id ?? null) as string | null, author: String(row.author),
  text: String(row.text), forAgent: Boolean(row.for_agent), seenAt: numOrNull(row.seen_at), createdAt: num(row.created_at),
  attachments: parsed<string[] | null>(row.attachments) ?? [], voice: (row.voice ?? null) as string | null,
});
const toVoice = (row: Row): Voice => ({
  id: String(row.id), spaceId: String(row.space_id), postId: (row.post_id ?? null) as string | null, chatId: (row.chat_id ?? null) as string | null,
  file: String(row.file), mime: String(row.mime), bytes: num(row.bytes), duration: num(row.duration), peaks: parsed<number[]>(row.peaks),
  state: row.state as Voice["state"], code: (row.code ?? null) as string | null, author: String(row.author), createdAt: num(row.created_at),
});

export interface ProposedPost { account: string; format: string }
export interface NewChecklistItem { description: string; assignee?: string | undefined; expects?: Expects | undefined; postId?: string | undefined; slot?: number | undefined }

export interface PostDetail {
  post: Post; idea: Idea; space: Space; current: PostVersion; versions: PostVersion[]; checklist: ChecklistItem[];
  materials: Material[]; approvals: Approval[]; comments: Comment[]; variants: Variant[];
}

/** Size and length of a video file, as `reels` probed it (spec 018). */
export interface VideoShape { width: number; height: number; duration: number }

/** Who a post waits on, as a short reason, or null. */
export type WaitReason = "material" | "approval" | "schedule" | "publish_by_hand" | "first_comment";

export class Board {
  private readonly db: Db;
  private readonly ownerEmail: string;
  private readonly hooks: BoardHooks;
  private readonly now: () => number;

  constructor(db: Db, ownerEmail: string, hooks: BoardHooks, now: () => number = Date.now) {
    this.db = db;
    this.ownerEmail = ownerEmail;
    this.hooks = hooks;
    this.now = now;
  }

  // ---- access ------------------------------------------------------------------------------------------------

  isOwner(actor: Actor): boolean {
    return actor.kind === "person" ? actor.email === this.ownerEmail : actor.agentId === "owner-local";
  }

  async role(spaceId: string, actor: Actor, db: Db = this.db): Promise<Role | null> {
    if (this.isOwner(actor)) return "owner";
    if (actor.kind === "person") {
      const rows = await db.query("select 1 from members where space_id = $1 and email = $2 and removed_at is null", [spaceId, actor.email]);
      return rows.length > 0 ? "member" : null;
    }
    const rows = await db.query("select 1 from space_agents where space_id = $1 and agent_id = $2", [spaceId, actor.agentId]);
    return rows.length > 0 ? "agent" : null;
  }

  private async need(spaceId: string, actor: Actor, db: Db = this.db): Promise<Role> {
    const role = await this.role(spaceId, actor, db);
    if (role === null) throw new ContentError("CONTENT_DENIED");
    return role;
  }

  /**
   * Whose word decides an approval or a schedule (FR-016): the actor itself, or for an agent in a post's chat the
   * person who wrote to it, with that person's own role. The agent must still be permitted in the space.
   */
  private async word(spaceId: string, actor: Actor, db: Db): Promise<{ who: Actor; role: Role }> {
    const role = await this.need(spaceId, actor, db);
    if (actor.kind !== "agent" || actor.speaker === undefined) return { who: actor, role };
    const spoken = await this.role(spaceId, actor.speaker, db);
    if (spoken === null) throw new ContentError("CONTENT_DENIED");
    return { who: actor.speaker, role: spoken };
  }

  /** The owner's say: the owner on the board, or an agent the owner wrote to. Recorded under the owner's name. */
  private ownerSay(actor: Actor, role: Role): boolean {
    return role === "owner" || (role === "agent" && actor.kind === "agent" && actor.ownerWord);
  }

  // ---- spaces ------------------------------------------------------------------------------------------------

  async spaces(actor: Actor): Promise<Space[]> {
    const all = await this.db.query("select * from spaces order by created_at");
    const result: Space[] = [];
    for (const row of all) {
      if (await this.role(String(row.id), actor) === null) continue;
      result.push(await this.space(String(row.id)));
    }
    return result;
  }

  async space(spaceId: string, db: Db = this.db): Promise<Space> {
    const [row] = await db.query("select * from spaces where id = $1", [spaceId]);
    if (row === undefined) throw new ContentError("CONTENT_SPACE_UNKNOWN");
    const members = await db.query<{ email: string; name: string; approver: boolean }>(
      "select email, name, approver from members where space_id = $1 and removed_at is null order by added_at", [spaceId]);
    const agents = await db.query<{ agent_id: string }>("select agent_id from space_agents where space_id = $1 order by agent_id", [spaceId]);
    const accounts = await db.query<{ account: string; label: string; network: string }>(
      "select account, label, network from space_accounts where space_id = $1 order by account", [spaceId]);
    return {
      id: String(row.id), name: String(row.name), kind: row.kind as SpaceKind, createdAt: num(row.created_at),
      members: members.map((m) => ({ email: m.email, name: m.name, approver: Boolean(m.approver) })), agents: agents.map((a) => a.agent_id), accounts,
      commands: (row.commands as SpaceCommands | null) ?? { all: [...DEFAULT_COMMANDS], networks: {} },
    };
  }

  async readSpace(spaceId: string, actor: Actor): Promise<{ space: Space; role: Role; columns: Column[] }> {
    const role = await this.need(spaceId, actor);
    const space = await this.space(spaceId);
    return { space, role, columns: columnsOf(space.kind) };
  }

  /**
   * The owner, or an agent on his word: in his own chat with it, or answering him in a post's chat. Spaces, members,
   * agents and accounts are set up this way, so an agent can prepare the board itself when the owner asks.
   */
  ownerWord(actor: Actor): boolean {
    if (this.isOwner(actor)) return true;
    return actor.kind === "agent" && (actor.speaker === undefined ? actor.ownerWord : this.isOwner(actor.speaker));
  }

  private ownerOnly(actor: Actor): void {
    if (!this.ownerWord(actor)) throw new ContentError(actor.kind === "agent" ? "CONTENT_OWNER_WORD_REQUIRED" : "CONTENT_ROLE_REQUIRED");
  }

  /** Every space, for setting the board up on the owner's word. */
  async allSpaces(actor: Actor): Promise<Space[]> {
    this.ownerOnly(actor);
    const rows = await this.db.query("select id from spaces order by created_at");
    return Promise.all(rows.map((row) => this.space(String(row.id))));
  }

  async createSpace(actor: Actor, input: { name: string; kind: SpaceKind }): Promise<Space> {
    this.ownerOnly(actor);
    const spaceId = id("s");
    await this.db.query("insert into spaces (id, name, kind, created_at) values ($1, $2, $3, $4)",
      [spaceId, input.name, input.kind, this.now()]);
    return this.space(spaceId);
  }

  async updateSpace(actor: Actor, spaceId: string, input: { name?: string | undefined }): Promise<Space> {
    this.ownerOnly(actor);
    await this.space(spaceId);
    if (input.name !== undefined) await this.db.query("update spaces set name = $2 where id = $1", [spaceId, input.name]);
    return this.space(spaceId);
  }

  /**
   * Replaces one set of a space's quick commands (FR-046, FR-047): the shared set, or the set of one network kind; an
   * empty network set is dropped. People of the space change them; an agent on the word of the person it answers, or
   * in its own chat on the owner's word.
   */
  async setCommands(actor: Actor, spaceId: string, input: { network?: string | undefined; commands: readonly string[] }): Promise<Space> {
    return this.db.tx(async (db) => {
      const { who, role } = await this.word(spaceId, actor, db);
      if (role === "agent" && !this.ownerSay(who, role)) throw new ContentError("CONTENT_OWNER_WORD_REQUIRED");
      const network = input.network?.trim().toLowerCase();
      if (network !== undefined && !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(network)) throw new ContentError("CONTENT_BAD_INPUT", "network");
      const list = [...new Set(input.commands.map((command) => command.trim()))];
      if (list.length > 12 || list.some((command) => command.length < 1 || command.length > 80)) throw new ContentError("CONTENT_BAD_INPUT", "commands");
      const { commands } = await this.space(spaceId, db);
      const next: SpaceCommands = { all: commands.all, networks: { ...commands.networks } };
      if (network === undefined) next.all = list;
      else if (list.length === 0) delete next.networks[network];
      else next.networks[network] = list;
      await db.query("update spaces set commands = $2::jsonb where id = $1", [spaceId, json(next)]);
      return this.space(spaceId, db);
    });
  }

  /**
   * Adds or renames a member (null removes; undefined keeps the name, or the email for a new one); `approver` marks or
   * unmarks them as an approver (FR-002a), unset keeps it.
   */
  async setMember(actor: Actor, spaceId: string, email: string, name: string | null | undefined, approver?: boolean): Promise<Space> {
    this.ownerOnly(actor);
    await this.space(spaceId);
    const address = email.trim().toLowerCase();
    if (name === null) {
      await this.db.query("update members set removed_at = $3 where space_id = $1 and email = $2 and removed_at is null", [spaceId, address, this.now()]);
    } else {
      const given = name?.trim() || null;
      await this.db.query(`insert into members (space_id, email, name, approver, added_at) values ($1, $2, coalesce($3, $2), coalesce($4, false), $5)
        on conflict (space_id, email) do update set name = coalesce($3, members.name), approver = coalesce($4, members.approver), removed_at = null`,
      [spaceId, address, given, approver ?? null, this.now()]);
    }
    return this.space(spaceId);
  }

  async setAgent(actor: Actor, spaceId: string, agentId: string, permitted: boolean): Promise<Space> {
    this.ownerOnly(actor);
    await this.space(spaceId);
    if (permitted) await this.db.query("insert into space_agents (space_id, agent_id) values ($1, $2) on conflict do nothing", [spaceId, agentId]);
    else await this.db.query("delete from space_agents where space_id = $1 and agent_id = $2", [spaceId, agentId]);
    return this.space(spaceId);
  }

  async setAccount(actor: Actor, spaceId: string, account: string, value: { label: string; network: string } | null): Promise<Space> {
    this.ownerOnly(actor);
    await this.space(spaceId);
    if (value === null) await this.db.query("delete from space_accounts where space_id = $1 and account = $2", [spaceId, account]);
    else {
      await this.db.query(`insert into space_accounts (space_id, account, label, network) values ($1, $2, $3, $4)
        on conflict (space_id, account) do update set label = excluded.label, network = excluded.network`, [spaceId, account, value.label, value.network]);
    }
    return this.space(spaceId);
  }

  // ---- ideas -------------------------------------------------------------------------------------------------

  async addIdea(actor: Actor, input: {
    spaceId: string; title: string; body?: string | undefined; source?: string | undefined;
    proposed?: ProposedPost[] | undefined; checklist?: NewChecklistItem[] | undefined;
    /** Elephant ids of the space, main first (spec 015). */
    elephants?: readonly string[] | undefined;
  }): Promise<Idea> {
    return this.db.tx(async (db) => this.addIdeaIn(db, actor, input));
  }

  private async addIdeaIn(db: Db, actor: Actor, input: Parameters<Board["addIdea"]>[1]): Promise<Idea> {
    await this.need(input.spaceId, actor, db);
    const space = await this.space(input.spaceId, db);
    for (const proposal of input.proposed ?? []) this.knownAccount(space, proposal.account);
    const ideaId = id("i");
    const at = this.now();
    await db.query(`insert into ideas (id, space_id, title, body, source, author, proposed, created_at, updated_at)
      values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $8)`,
    [ideaId, input.spaceId, input.title, input.body ?? "", input.source ?? "", actorId(actor), json(input.proposed ?? []), at]);
    for (const item of input.checklist ?? []) await this.insertItem(db, ideaId, item);
    if (input.elephants !== undefined && input.elephants.length > 0) await this.writeIdeaElephants(db, input.spaceId, ideaId, input.elephants);
    return this.ideaRow(ideaId, db);
  }

  async updateIdea(actor: Actor, ideaId: string, input: {
    title?: string | undefined; body?: string | undefined; proposed?: ProposedPost[] | undefined; state?: "open" | "set_aside" | undefined;
  }): Promise<Idea> {
    return this.db.tx(async (db) => {
      const idea = await this.ideaRow(ideaId, db);
      await this.need(idea.spaceId, actor, db);
      const space = await this.space(idea.spaceId, db);
      for (const proposal of input.proposed ?? []) this.knownAccount(space, proposal.account);
      await db.query(`update ideas set title = coalesce($2, title), body = coalesce($3, body), proposed = coalesce($4::jsonb, proposed),
        state = coalesce($5, state), updated_at = $6 where id = $1`,
      [ideaId, input.title ?? null, input.body ?? null, input.proposed === undefined ? null : json(input.proposed), input.state ?? null, this.now()]);
      return this.ideaRow(ideaId, db);
    });
  }

  /**
   * Deletes an idea with everything it holds: its posts, checklist, comments and materials. Only while none of its posts
   * went past In work, as with a post (approved, scheduled and published ones stay on record). Returns the material
   * files no longer needed, for the file store to remove.
   */
  async deleteIdea(actor: Actor, ideaId: string): Promise<string[]> {
    return this.db.tx(async (db) => {
      const idea = await this.ideaRow(ideaId, db);
      await this.need(idea.spaceId, actor, db);
      const [late] = await db.query<{ col: string }>("select col from posts where idea_id = $1 and col not in ('drafts', 'work') limit 1", [ideaId]);
      if (late !== undefined) throw new ContentError("CONTENT_WRONG_COLUMN", late.col);
      const files = (await db.query<{ file: string }>("select file from materials where idea_id = $1", [ideaId])).map((row) => row.file);
      await db.query("delete from ideas where id = $1", [ideaId]);
      return files;
    });
  }

  async idea(actor: Actor, ideaId: string): Promise<{ idea: Idea; checklist: ChecklistItem[]; materials: Material[]; posts: Post[]; comments: Comment[] }> {
    const idea = await this.ideaRow(ideaId);
    await this.need(idea.spaceId, actor);
    return {
      idea,
      checklist: (await this.db.query("select * from checklist where idea_id = $1 order by position", [ideaId])).map(toItem),
      materials: (await this.db.query("select * from materials where idea_id = $1 order by created_at", [ideaId])).map(toMaterial),
      posts: await this.withTargets(await this.db.query("select * from posts where idea_id = $1 order by created_at", [ideaId])),
      comments: (await this.db.query("select * from comments where idea_id = $1 and post_id is null order by created_at", [ideaId])).map(toComment),
    };
  }

  private async ideaRow(ideaId: string, db: Db = this.db): Promise<Idea> {
    const [row] = await db.query("select * from ideas where id = $1", [ideaId]);
    if (row === undefined) throw new ContentError("CONTENT_NOT_FOUND");
    return toIdea(row);
  }

  private knownAccount(space: Space, account: string): void {
    if (!space.accounts.some((item) => item.account === account)) throw new ContentError("CONTENT_ACCOUNT_UNKNOWN", account);
  }

  // ---- elephants and directions (spec 015) --------------------------------------------------------------------

  /** A space's directions in order and its elephants by name; no rights check (callers check). */
  async zoo(spaceId: string, db: Db = this.db): Promise<{ directions: Direction[]; elephants: Elephant[] }> {
    const directions = (await db.query("select * from directions where space_id = $1 order by position, created_at", [spaceId])).map(toDirection);
    const elephants = (await db.query("select * from elephants where space_id = $1 order by lower(name), created_at", [spaceId])).map(toElephant);
    return { directions, elephants };
  }

  async readZoo(actor: Actor, spaceId: string): Promise<{ directions: Direction[]; elephants: Elephant[] }> {
    await this.need(spaceId, actor);
    return this.zoo(spaceId);
  }

  /** The elephants of each idea, main first, in one query; ideas without any are absent. */
  async ideaElephants(ideaIds: readonly string[], db: Db = this.db): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>();
    if (ideaIds.length === 0) return result;
    const rows = await db.query<{ idea_id: string; elephant_id: string }>(
      "select idea_id, elephant_id from idea_elephants where idea_id = any($1) order by idea_id, position", [[...ideaIds]]);
    for (const row of rows) result.set(row.idea_id, [...(result.get(row.idea_id) ?? []), row.elephant_id]);
    return result;
  }

  private named(name: string): string {
    const trimmed = name.trim();
    if (trimmed === "") throw new ContentError("CONTENT_BAD_INPUT", "name");
    return trimmed;
  }

  private async directionRow(directionId: string, db: Db): Promise<Direction> {
    const [row] = await db.query("select * from directions where id = $1", [directionId]);
    if (row === undefined) throw new ContentError("CONTENT_ELEPHANT_UNKNOWN", directionId);
    return toDirection(row);
  }

  private async elephantRow(elephantId: string, db: Db): Promise<Elephant> {
    const [row] = await db.query("select * from elephants where id = $1", [elephantId]);
    if (row === undefined) throw new ContentError("CONTENT_ELEPHANT_UNKNOWN", elephantId);
    return toElephant(row);
  }

  /** A direction of this space, or null for none; a direction of another space is refused. */
  private async directionOf(spaceId: string, directionId: string | null, db: Db): Promise<string | null> {
    if (directionId === null) return null;
    const direction = await this.directionRow(directionId, db);
    if (direction.spaceId !== spaceId) throw new ContentError("CONTENT_ELEPHANT_UNKNOWN", directionId);
    return direction.id;
  }

  /** A new direction at the end, in the first palette colour no other direction of the space uses (FR-001, US1-1). */
  async addDirection(actor: Actor, spaceId: string, name: string): Promise<Direction> {
    return this.db.tx(async (db) => {
      await this.need(spaceId, actor, db);
      const given = this.named(name);
      const { directions } = await this.zoo(spaceId, db);
      const used = new Set(directions.map((direction) => direction.color.toUpperCase()));
      const color = PALETTE.find((value) => !used.has(value.toUpperCase())) ?? PALETTE[directions.length % PALETTE.length] as string;
      const position = directions.reduce((max, direction) => Math.max(max, direction.position + 1), 0);
      const directionId = id("d");
      await db.query("insert into directions (id, space_id, name, color, position, created_at) values ($1, $2, $3, $4, $5, $6)",
        [directionId, spaceId, given, color, position, this.now()]);
      return this.directionRow(directionId, db);
    });
  }

  /** Renames, recolours (a palette colour) or moves a direction to `position`, renumbering the others. */
  async updateDirection(actor: Actor, directionId: string, input: {
    name?: string | undefined; color?: string | undefined; position?: number | undefined;
  }): Promise<Direction> {
    return this.db.tx(async (db) => {
      const direction = await this.directionRow(directionId, db);
      await this.need(direction.spaceId, actor, db);
      if (input.name !== undefined) await db.query("update directions set name = $2 where id = $1", [direction.id, this.named(input.name)]);
      if (input.color !== undefined) {
        const color = PALETTE.find((value) => value.toUpperCase() === input.color?.trim().toUpperCase());
        if (color === undefined) throw new ContentError("CONTENT_BAD_INPUT", "color");
        await db.query("update directions set color = $2 where id = $1", [direction.id, color]);
      }
      if (input.position !== undefined) {
        if (!Number.isInteger(input.position) || input.position < 0) throw new ContentError("CONTENT_BAD_INPUT", "position");
        const others = (await this.zoo(direction.spaceId, db)).directions.filter((item) => item.id !== direction.id).map((item) => item.id);
        others.splice(Math.min(input.position, others.length), 0, direction.id);
        for (const [position, itemId] of others.entries()) await db.query("update directions set position = $2 where id = $1", [itemId, position]);
      }
      return this.directionRow(direction.id, db);
    });
  }

  async directionSpace(directionId: string): Promise<string> {
    return (await this.directionRow(directionId, this.db)).spaceId;
  }

  async elephantSpace(elephantId: string): Promise<string> {
    return (await this.elephantRow(elephantId, this.db)).spaceId;
  }

  /** Deletes a direction; its elephants stay, without a direction (FR-008). */
  async deleteDirection(actor: Actor, directionId: string): Promise<void> {
    await this.db.tx(async (db) => {
      const direction = await this.directionRow(directionId, db);
      await this.need(direction.spaceId, actor, db);
      await db.query("delete from directions where id = $1", [direction.id]);
    });
  }

  async addElephant(actor: Actor, spaceId: string, input: { name: string; directionId?: string | null | undefined }): Promise<Elephant> {
    return this.db.tx(async (db) => {
      await this.need(spaceId, actor, db);
      const name = this.named(input.name);
      const directionId = await this.directionOf(spaceId, input.directionId ?? null, db);
      const elephantId = id("e");
      const at = this.now();
      await db.query(`insert into elephants (id, space_id, name, direction_id, archived, fav_position, created_at, updated_at)
        values ($1, $2, $3, $4, false, null, $5, $5)`, [elephantId, spaceId, name, directionId, at]);
      return this.elephantRow(elephantId, db);
    });
  }

  /**
   * Renames an elephant, moves it to a direction (null: none), or sets its state: a new favourite goes last (FR-044),
   * archiving takes it out of favourites (FR-006), active is neither. `favourite` moves a favourite to that place.
   */
  async updateElephant(actor: Actor, elephantId: string, input: {
    name?: string | undefined; directionId?: string | null | undefined; state?: ElephantState | undefined; favourite?: number | undefined;
  }): Promise<Elephant> {
    return this.db.tx(async (db) => {
      const elephant = await this.elephantRow(elephantId, db);
      await this.need(elephant.spaceId, actor, db);
      const at = this.now();
      if (input.name !== undefined) await db.query("update elephants set name = $2 where id = $1", [elephant.id, this.named(input.name)]);
      if (input.directionId !== undefined) {
        await db.query("update elephants set direction_id = $2 where id = $1", [elephant.id, await this.directionOf(elephant.spaceId, input.directionId, db)]);
      }
      if (input.state === "archived" || input.state === "active") {
        await db.query("update elephants set archived = $2, fav_position = null where id = $1", [elephant.id, input.state === "archived"]);
      } else if (input.state === "favourite" && elephant.favourite === null) {
        const [max] = await db.query<{ m: number | null }>("select max(fav_position) as m from elephants where space_id = $1", [elephant.spaceId]);
        await db.query("update elephants set archived = false, fav_position = $2 where id = $1",
          [elephant.id, max?.m === null || max?.m === undefined ? 0 : Number(max.m) + 1]);
      }
      if (input.favourite !== undefined) {
        if (!Number.isInteger(input.favourite) || input.favourite < 0) throw new ContentError("CONTENT_BAD_INPUT", "favourite");
        if ((await this.elephantRow(elephant.id, db)).favourite === null) throw new ContentError("CONTENT_BAD_INPUT", "favourite");
        const others = (await db.query<{ id: string }>(
          "select id from elephants where space_id = $1 and fav_position is not null and id <> $2 order by fav_position, created_at",
          [elephant.spaceId, elephant.id])).map((row) => row.id);
        others.splice(Math.min(input.favourite, others.length), 0, elephant.id);
        for (const [position, itemId] of others.entries()) await db.query("update elephants set fav_position = $2 where id = $1", [itemId, position]);
      }
      await db.query("update elephants set updated_at = $2 where id = $1", [elephant.id, at]);
      return this.elephantRow(elephant.id, db);
    });
  }

  /**
   * Deletes an elephant: it leaves every idea, the ideas and posts stay (FR-007). Its files go with it (spec 021 FR-008);
   * returns their stored files for the store to remove when nothing else uses them.
   */
  async deleteElephant(actor: Actor, elephantId: string): Promise<string[]> {
    return this.db.tx(async (db) => {
      const elephant = await this.elephantRow(elephantId, db);
      await this.need(elephant.spaceId, actor, db);
      const files = (await db.query<{ file: string }>("select file from materials where elephant_id = $1", [elephant.id])).map((row) => row.file);
      await db.query("delete from elephants where id = $1", [elephant.id]);
      return files;
    });
  }

  /**
   * Replaces an idea's elephants with `elephantIds` in order (first = main; repeats dropped), in any column including
   * Published. Only the attachment changes: no version, approvals, column or `updated_at` (FR-005).
   */
  async setIdeaElephants(actor: Actor, ideaId: string, elephantIds: readonly string[]): Promise<string[]> {
    return this.db.tx(async (db) => {
      const idea = await this.ideaRow(ideaId, db);
      await this.need(idea.spaceId, actor, db);
      return this.writeIdeaElephants(db, idea.spaceId, idea.id, elephantIds);
    });
  }

  private async writeIdeaElephants(db: Db, spaceId: string, ideaId: string, elephantIds: readonly string[]): Promise<string[]> {
    const ids = [...new Set(elephantIds)];
    if (ids.length > 0) {
      const rows = await db.query<{ id: string }>("select id from elephants where space_id = $1 and id = any($2)", [spaceId, ids]);
      const known = new Set(rows.map((row) => row.id));
      const unknown = ids.find((item) => !known.has(item));
      if (unknown !== undefined) throw new ContentError("CONTENT_ELEPHANT_UNKNOWN", unknown);
    }
    await db.query("delete from idea_elephants where idea_id = $1", [ideaId]);
    for (const [position, elephantId] of ids.entries()) {
      await db.query("insert into idea_elephants (idea_id, elephant_id, position) values ($1, $2, $3)", [ideaId, elephantId, position]);
    }
    return ids;
  }

  // ---- checklist and materials -------------------------------------------------------------------------------

  private async insertItem(db: Db, ideaId: string, item: NewChecklistItem): Promise<ChecklistItem> {
    const [max] = await db.query<{ m: number | null }>("select max(position) as m from checklist where idea_id = $1", [ideaId]);
    const itemId = id("k");
    await db.query(`insert into checklist (id, idea_id, post_id, description, assignee, expects, slot, position, created_at)
      values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [itemId, ideaId, item.postId ?? null, item.description, item.assignee?.trim().toLowerCase() ?? null, item.expects ?? null,
      item.slot ?? null, (max?.m === null || max?.m === undefined ? 0 : Number(max.m) + 1), this.now()]);
    const [row] = await db.query("select * from checklist where id = $1", [itemId]);
    return toItem(row as Row);
  }

  async addChecklistItem(actor: Actor, ideaId: string, item: NewChecklistItem): Promise<ChecklistItem> {
    return this.db.tx(async (db) => {
      const idea = await this.ideaRow(ideaId, db);
      await this.need(idea.spaceId, actor, db);
      if (item.postId !== undefined) {
        const post = await this.postRow(item.postId, db);
        if (post.ideaId !== ideaId) throw new ContentError("CONTENT_BAD_INPUT");
      }
      await this.draftLocked(db, actor, ideaId, item.postId ?? null);
      return this.insertItem(db, ideaId, item);
    });
  }

  /**
   * Ticks, renames (FR-022) or removes a checklist item. Not a version: approvals and the column stay (FR-025). People
   * cannot change a vertical video's checklist while it is only a draft, as the rest of a draft.
   */
  async updateChecklistItem(actor: Actor, itemId: string, input: {
    done?: boolean | undefined; remove?: boolean | undefined; description?: string | undefined;
  }): Promise<void> {
    await this.db.tx(async (db) => {
      const [row] = await db.query("select * from checklist where id = $1", [itemId]);
      if (row === undefined) throw new ContentError("CONTENT_NOT_FOUND");
      const item = toItem(row);
      const idea = await this.ideaRow(item.ideaId, db);
      await this.need(idea.spaceId, actor, db);
      await this.draftLocked(db, actor, item.ideaId, item.postId);
      if (input.remove === true) { await db.query("delete from checklist where id = $1", [itemId]); return; }
      if (input.description !== undefined) {
        const description = input.description.trim();
        if (description === "" || description.length > 500) throw new ContentError("CONTENT_BAD_INPUT", "description");
        await db.query("update checklist set description = $2 where id = $1", [itemId, description]);
      }
      if (input.done !== undefined) await db.query("update checklist set done = $2 where id = $1", [itemId, input.done]);
    });
  }

  /**
   * A vertical video's checklist and materials are tools for working on it (spec 018 FR-022, FR-023): people change them
   * once it is In work, not while it is a draft. The idea's (or the item's) posts decide; other posts behave as before.
   */
  private async draftLocked(db: Db, actor: Actor, ideaId: string, postId: string | null): Promise<void> {
    if (actor.kind !== "person") return;
    const rows = await db.query<{ col: string; format: string }>("select col, format from posts where idea_id = $1 and ($2::text is null or id = $2)",
      [ideaId, postId]);
    if (rows.some((row) => row.format === VERTICAL) && rows.every((row) => row.col === "drafts")) throw new ContentError("CONTENT_WRONG_COLUMN", "drafts");
  }

  /** Records a stored file; with `itemId` it covers that checklist item, and a slot item puts the file into its post. */
  async addMaterial(actor: Actor, input: {
    ideaId: string; itemId?: string | undefined; name: string; mime: string; kind: Material["kind"]; bytes: number; sha256: string; file: string;
    shape?: VideoShape | undefined;
    /** Sent in the post's chat (spec 021 FR-045): allowed even while a vertical video is only a draft. */
    attachment?: boolean | undefined;
  }): Promise<Material> {
    return this.db.tx(async (db) => {
      const idea = await this.ideaRow(input.ideaId, db);
      await this.need(idea.spaceId, actor, db);
      if (input.attachment !== true) await this.draftLocked(db, actor, idea.id, null);
      let item: ChecklistItem | undefined;
      if (input.itemId !== undefined) {
        const [row] = await db.query("select * from checklist where id = $1 and idea_id = $2", [input.itemId, input.ideaId]);
        if (row === undefined) throw new ContentError("CONTENT_NOT_FOUND");
        item = toItem(row);
        if (item.expects !== null && item.expects !== "file" && item.expects !== input.kind) throw new ContentError("CONTENT_MEDIA_INVALID", `expects ${item.expects}`);
      }
      const materialId = id("m");
      await db.query(`insert into materials (id, space_id, idea_id, name, mime, kind, bytes, sha256, file, added_by, created_at, width, height, duration)
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [materialId, idea.spaceId, idea.id, input.name, input.mime, input.kind, input.bytes, input.sha256, input.file, actorId(actor), this.now(),
        input.shape?.width ?? null, input.shape?.height ?? null, input.shape?.duration ?? null]);
      if (item !== undefined) {
        await db.query("update checklist set done = true, material_id = $2 where id = $1", [item.id, materialId]);
        if (item.postId !== null && (input.kind === "photo" || input.kind === "video")) {
          const post = await this.postRow(item.postId, db);
          const current = await this.versionRow(post.id, post.version, db);
          const media = [...current.media];
          media.splice(Math.min(item.slot ?? media.length, media.length), 0, { materialId });
          if (post.format === VERTICAL && (input.kind !== "video" || media.length > 1)) throw new ContentError("CONTENT_MEDIA_INVALID", "one video");
          await this.writeVersionIn(db, actor, post, { texts: current.texts, media, textOnly: current.textOnly, firstComments: current.firstComments,
            titles: current.titles, note: `material: ${item.description}` });
        }
      }
      const [row] = await db.query("select * from materials where id = $1", [materialId]);
      return toMaterial(row as Row);
    });
  }

  /**
   * Removes a material of an idea (spec 018 FR-023): not while it is the media of any version of a post or an agent's
   * variant (`CONTENT_MATERIAL_IN_USE`), and for people not while a vertical video is only a draft. A meme suggestion of
   * it goes too. The file stays on disk, so exports and backups stay complete.
   */
  async removeMaterial(actor: Actor, materialId: string): Promise<void> {
    await this.db.tx(async (db) => {
      const [row] = await db.query("select * from materials where id = $1", [materialId]);
      if (row === undefined) throw new ContentError("CONTENT_NOT_FOUND");
      const material = toMaterial(row);
      if (material.ideaId === null) throw new ContentError("CONTENT_NOT_FOUND");
      await this.need(material.spaceId, actor, db);
      await this.draftLocked(db, actor, material.ideaId, null);
      const [inVersion] = await db.query(`select 1 from post_versions v join posts p on p.id = v.post_id
        where p.idea_id = $1 and v.media @> $2::jsonb limit 1`, [material.ideaId, json([{ materialId }])]);
      const [inVariant] = await db.query("select 1 from variants where material_id = $1 limit 1", [materialId]);
      if (inVersion !== undefined || inVariant !== undefined) throw new ContentError("CONTENT_MATERIAL_IN_USE");
      for (const post of await db.query<{ id: string; memes: unknown }>("select id, memes from posts where idea_id = $1", [material.ideaId])) {
        const memes = parsed<MemeRef[] | null>(post.memes) ?? [];
        if (memes.some((ref) => ref.materialId === materialId)) {
          await db.query("update posts set memes = $2::jsonb where id = $1", [post.id, json(memes.filter((ref) => ref.materialId !== materialId))]);
        }
      }
      await db.query("update checklist set material_id = null where material_id = $1", [materialId]);
      await db.query("delete from materials where id = $1", [materialId]);
    });
  }

  /** A file anyone of its space may see; a board chat's attachment only its person and the space's agents (spec 021 FR-044). */
  async material(actor: Actor, materialId: string, db: Db = this.db): Promise<Material> {
    const [row] = await db.query("select * from materials where id = $1", [materialId]);
    if (row === undefined) throw new ContentError("CONTENT_NOT_FOUND");
    const material = toMaterial(row);
    await this.need(material.spaceId, actor, db);
    if (material.chatId !== null && actor.kind === "person") {
      const [chat] = await db.query<{ person: string }>("select person from board_chats where id = $1", [material.chatId]);
      if (chat?.person !== actor.email) throw new ContentError("CONTENT_NOT_FOUND");
    }
    return material;
  }

  // ---- files of elephants, the space's shelf and board chats (spec 021) -------------------------------------

  /**
   * Records a stored file of an elephant, of the space's shelf (`library`) or of a person's board chat (`chatId`). The
   * same content twice in one elephant or on the shelf is kept once: the existing file comes back with `existing`.
   */
  async addFile(actor: Actor, input: {
    spaceId: string; elephantId?: string | undefined; library?: boolean | undefined; chatId?: string | undefined;
    name: string; mime: string; kind: Material["kind"]; bytes: number; sha256: string; file: string;
    shape?: VideoShape | undefined; source?: string | undefined;
  }): Promise<{ material: Material; existing: boolean }> {
    return this.db.tx(async (db) => {
      await this.need(input.spaceId, actor, db);
      const owners = [input.elephantId !== undefined, input.library === true, input.chatId !== undefined].filter(Boolean).length;
      if (owners !== 1) throw new ContentError("CONTENT_BAD_INPUT", "elephant, library or chat");
      if (input.elephantId !== undefined && (await this.elephantRow(input.elephantId, db)).spaceId !== input.spaceId) {
        throw new ContentError("CONTENT_ELEPHANT_UNKNOWN");
      }
      if (input.chatId !== undefined) {
        const [chat] = await db.query<{ space_id: string }>("select space_id from board_chats where id = $1", [input.chatId]);
        if (chat?.space_id !== input.spaceId) throw new ContentError("CONTENT_NOT_FOUND");
      }
      if (input.chatId === undefined) {
        const [same] = await db.query(`select * from materials where space_id = $1 and sha256 = $2 and freed_at is null
          and (($3::text is not null and elephant_id = $3) or ($3::text is null and library)) limit 1`,
        [input.spaceId, input.sha256, input.elephantId ?? null]);
        if (same !== undefined) return { material: toMaterial(same), existing: true };
      }
      const materialId = id("m");
      await db.query(`insert into materials (id, space_id, idea_id, elephant_id, library, chat_id, source, name, mime, kind, bytes, sha256, file,
        added_by, created_at, width, height, duration) values ($1, $2, null, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
      [materialId, input.spaceId, input.elephantId ?? null, input.library === true, input.chatId ?? null, cleanSource(input.source ?? ""),
        safeLabel(input.name), input.mime, input.kind, input.bytes, input.sha256, input.file, actorId(actor), this.now(),
        input.shape?.width ?? null, input.shape?.height ?? null, input.shape?.duration ?? null]);
      const [row] = await db.query("select * from materials where id = $1", [materialId]);
      return { material: toMaterial(row as Row), existing: false };
    });
  }

  /** Files of an elephant or of the space's shelf, newest first; freed ones included. */
  async filesOf(actor: Actor, spaceId: string, owner: { elephantId: string } | { library: true }): Promise<Material[]> {
    await this.need(spaceId, actor);
    const rows = "elephantId" in owner
      ? await this.db.query("select * from materials where space_id = $1 and elephant_id = $2 order by created_at desc", [spaceId, owner.elephantId])
      : await this.db.query("select * from materials where space_id = $1 and library order by created_at desc", [spaceId]);
    return rows.map(toMaterial);
  }

  /** Every file of a space's elephants and shelf, for agents (FR-020). */
  async spaceFiles(spaceId: string): Promise<Material[]> {
    return (await this.db.query("select * from materials where space_id = $1 and (elephant_id is not null or library) order by created_at desc",
      [spaceId])).map(toMaterial);
  }

  /** An elephant's or the shelf's file, for changing it; never an idea's material or a chat attachment. */
  private async ownFile(actor: Actor, materialId: string, db: Db): Promise<Material> {
    const [row] = await db.query("select * from materials where id = $1", [materialId]);
    if (row === undefined) throw new ContentError("CONTENT_NOT_FOUND");
    const material = toMaterial(row);
    if (material.elephantId === null && !material.library) throw new ContentError("CONTENT_NOT_FOUND");
    await this.need(material.spaceId, actor, db);
    return material;
  }

  /** Renames a file or sets, changes or clears its source (FR-005); "" clears the source. */
  async updateFile(actor: Actor, materialId: string, input: { name?: string | undefined; source?: string | undefined }): Promise<Material> {
    return this.db.tx(async (db) => {
      const material = await this.ownFile(actor, materialId, db);
      if (input.name !== undefined && input.name.trim() !== "") {
        await db.query("update materials set name = $2 where id = $1", [material.id, safeLabel(input.name)]);
      }
      if (input.source !== undefined) await db.query("update materials set source = $2 where id = $1", [material.id, cleanSource(input.source)]);
      const [row] = await db.query("select * from materials where id = $1", [material.id]);
      return toMaterial(row as Row);
    });
  }

  /** Deletes an elephant's or the shelf's file; returns its stored file for the store to remove when nothing else uses it. */
  async deleteFile(actor: Actor, materialId: string): Promise<string> {
    return this.db.tx(async (db) => {
      const material = await this.ownFile(actor, materialId, db);
      await db.query("delete from materials where id = $1", [material.id]);
      return material.file;
    });
  }

  /**
   * Puts a file of an elephant, of the shelf or of a chat into an idea as its material (FR-021, FR-060), sharing the stored
   * file: no copy on disk. The idea's own material with the same content is reused.
   */
  async useFile(actor: Actor, materialId: string, ideaId: string): Promise<Material> {
    return this.db.tx(async (db) => {
      const from = await this.material(actor, materialId, db);
      if (from.freedAt !== null) throw new ContentError("CONTENT_FILE_FREED");
      const idea = await this.ideaRow(ideaId, db);
      if (idea.spaceId !== from.spaceId) throw new ContentError("CONTENT_NOT_FOUND");
      await this.need(idea.spaceId, actor, db);
      if (from.ideaId === idea.id) return from;
      const [same] = await db.query("select * from materials where idea_id = $1 and sha256 = $2 and freed_at is null limit 1", [idea.id, from.sha256]);
      if (same !== undefined) return toMaterial(same);
      const added = id("m");
      await db.query(`insert into materials (id, space_id, idea_id, source, name, mime, kind, bytes, sha256, file, added_by, created_at, width, height, duration)
        select $1, space_id, $2, source, name, mime, kind, bytes, sha256, file, $3, $4, width, height, duration from materials where id = $5`,
      [added, idea.id, actorId(actor), this.now(), from.id]);
      const [row] = await db.query("select * from materials where id = $1", [added]);
      return toMaterial(row as Row);
    });
  }

  /** Keeps (or stops keeping) an idea's files after its posts are done (User Story 6, «Залишити файли»). */
  async keepFiles(actor: Actor, ideaId: string, keep: boolean): Promise<Idea> {
    return this.db.tx(async (db) => {
      const idea = await this.ideaRow(ideaId, db);
      await this.need(idea.spaceId, actor, db);
      await db.query("update ideas set keep_files = $2 where id = $1", [idea.id, keep]);
      return this.ideaRow(idea.id, db);
    });
  }

  /** Of `files`, those no file record uses any more (freed records do not count): the store may remove them. */
  async unusedFiles(files: readonly string[]): Promise<string[]> {
    if (files.length === 0) return [];
    const used = new Set((await this.db.query<{ file: string }>("select distinct file from materials where file = any($1) and freed_at is null",
      [[...new Set(files)]])).map((row) => row.file));
    return [...new Set(files)].filter((file) => !used.has(file));
  }

  /** A stored file of the space with this content, to keep one copy on disk (FR-061); undefined when there is none. */
  async storedWith(spaceId: string, sha256: string): Promise<string | undefined> {
    const [row] = await this.db.query<{ file: string }>("select file from materials where space_id = $1 and sha256 = $2 and freed_at is null limit 1",
      [spaceId, sha256]);
    return row?.file;
  }

  /** Marks a file used now, for freeing the least recently used first (FR-084). */
  async touchFile(materialId: string): Promise<void> {
    await this.db.query("update materials set used_at = $2 where id = $1", [materialId, this.now()]);
  }

  /** Frees a file with a source (FR-083): its content may leave the disk; the record, name and source stay. Returns its stored file. */
  async freeFile(actor: Actor | null, materialId: string): Promise<string> {
    return this.db.tx(async (db) => {
      const material = actor === null ? await this.fileRow(materialId, db) : await this.ownFile(actor, materialId, db);
      if (material.elephantId === null || material.source === "") throw new ContentError("CONTENT_FILE_NO_SOURCE");
      if (material.freedAt === null) await db.query("update materials set freed_at = $2 where id = $1", [material.id, this.now()]);
      return material.file;
    });
  }

  /** A freed file downloaded again from its source (FR-085). */
  async fileBack(materialId: string, stored: { file: string; bytes: number; sha256: string; mime: string }): Promise<Material> {
    await this.db.query("update materials set file = $2, bytes = $3, sha256 = $4, mime = $5, freed_at = null, used_at = $6 where id = $1",
      [materialId, stored.file, stored.bytes, stored.sha256, stored.mime, this.now()]);
    return this.fileRow(materialId);
  }

  async fileRow(materialId: string, db: Db = this.db): Promise<Material> {
    const [row] = await db.query("select * from materials where id = $1", [materialId]);
    if (row === undefined) throw new ContentError("CONTENT_NOT_FOUND");
    return toMaterial(row);
  }

  /**
   * Ideas whose files are due to go (FR-080): every post is Published and was done before `cutoff`, nobody pressed
   * «Залишити файли», the idea is not set aside, and some of its files are still on disk.
   */
  async doneIdeas(cutoff: number, spaceId?: string): Promise<{ id: string; spaceId: string; doneAt: number }[]> {
    const rows = await this.db.query<{ id: string; space_id: string; done: number }>(`select i.id, i.space_id, max(p.done_at) as done from ideas i
      join posts p on p.idea_id = i.id where not i.keep_files and i.state <> 'set_aside' and ($2::text is null or i.space_id = $2)
        and exists (select 1 from materials m where m.idea_id = i.id and m.freed_at is null)
      group by i.id, i.space_id having bool_and(p.col = 'published' and p.done_at is not null) and max(p.done_at) <= $1`, [cutoff, spaceId ?? null]);
    return rows.map((row) => ({ id: row.id, spaceId: row.space_id, doneAt: num(row.done) }));
  }

  /** Frees every file of an idea (a done post's files, FR-080); returns the stored files for the store to remove if unused. */
  async clearIdeaFiles(ideaId: string): Promise<string[]> {
    const rows = await this.db.query<{ file: string }>("update materials set freed_at = $2 where idea_id = $1 and freed_at is null returning file",
      [ideaId, this.now()]);
    return rows.map((row) => row.file);
  }

  /**
   * Board chat attachments nobody kept (FR-043, User Story 6 scenario 5): of an earlier session than the chat's current
   * one, or older than `cutoff`. They are deleted; returns their stored files.
   */
  async staleChatFiles(cutoff: number): Promise<string[]> {
    const rows = await this.db.query<{ file: string }>(`delete from materials m using board_chats c where m.chat_id = c.id and (m.created_at < $1
      or not exists (select 1 from board_messages b where b.chat_id = c.id and b.session = c.session and b.attachments @> to_jsonb(array[m.id]))
        and m.created_at < $2) returning m.file`, [cutoff, this.now() - 3_600_000]);
    return rows.map((row) => row.file);
  }

  /** Elephant files with a source still on disk, least recently used first: what may be freed when the disk is low (FR-084). */
  async freeable(): Promise<Material[]> {
    return (await this.db.query(`select * from materials where elephant_id is not null and source <> '' and freed_at is null
      order by coalesce(used_at, created_at)`)).map(toMaterial);
  }

  /** Every file record of a space still on disk, with what it belongs to, for «Сховище» (FR-083). */
  async storedFiles(spaceId: string): Promise<(Material & { ideaTitle: string | null; elephantName: string | null; ideaDone: number | null; keep: boolean })[]> {
    const rows = await this.db.query(`select m.*, i.title as idea_title, e.name as elephant_name, i.keep_files as keep,
        (select max(p.done_at) from posts p where p.idea_id = m.idea_id having bool_and(p.col = 'published' and p.done_at is not null)) as idea_done
      from materials m left join ideas i on i.id = m.idea_id left join elephants e on e.id = m.elephant_id
      where m.space_id = $1 order by m.bytes desc`, [spaceId]);
    return rows.map((row) => ({ ...toMaterial(row), ideaTitle: (row.idea_title ?? null) as string | null, elephantName: (row.elephant_name ?? null) as string | null,
      ideaDone: numOrNull(row.idea_done), keep: Boolean(row.keep) }));
  }

  // ---- posts -------------------------------------------------------------------------------------------------

  private async postRow(postId: string, db: Db = this.db): Promise<Post> {
    const [post] = await this.withTargets(await db.query("select * from posts where id = $1", [postId]), db);
    if (post === undefined) throw new ContentError("CONTENT_NOT_FOUND");
    return post;
  }

  private async withTargets(rows: Row[], db: Db = this.db): Promise<Post[]> {
    if (rows.length === 0) return [];
    const targets = await db.query("select * from post_targets where post_id = any($1) order by position, account", [rows.map((row) => String(row.id))]);
    const byPost = new Map<string, PostTarget[]>();
    for (const row of targets) byPost.set(String(row.post_id), [...(byPost.get(String(row.post_id)) ?? []), toTarget(row)]);
    return rows.map((row) => toPost(row, byPost.get(String(row.id)) ?? []));
  }

  /** Adds missing networks to a post and switches networks on or off; a network is one of the space's accounts. */
  private async setTargets(db: Db, post: Post, accounts: readonly string[], on: Readonly<Record<string, boolean>> = {}): Promise<void> {
    const space = await this.space(post.spaceId, db);
    let position = post.targets.reduce((max, target) => Math.max(max, target.position + 1), 0);
    for (const account of [...accounts, ...Object.keys(on)]) {
      if (post.targets.some((target) => target.account === account)) continue;
      this.knownAccount(space, account);
      await db.query(`insert into post_targets (post_id, account, position, "on") values ($1, $2, $3, true) on conflict do nothing`, [post.id, account, position]);
      position += 1;
    }
    for (const [account, value] of Object.entries(on)) {
      await db.query(`update post_targets set "on" = $3 where post_id = $1 and account = $2`, [post.id, account, value]);
    }
    const [left] = await db.query<{ n: number }>(`select count(*) as n from post_targets where post_id = $1 and "on"`, [post.id]);
    if (Number(left?.n ?? 0) === 0) throw new ContentError("CONTENT_BAD_INPUT", "at least one network stays on");
  }

  private async versionRow(postId: string, n: number, db: Db = this.db): Promise<PostVersion> {
    const [row] = await db.query("select * from post_versions where post_id = $1 and n = $2", [postId, n]);
    if (row === undefined) throw new ContentError("CONTENT_NOT_FOUND");
    return toVersion(row);
  }

  private async checkMedia(db: Db, ideaId: string, media: readonly MediaRef[]): Promise<void> {
    for (const ref of media) {
      const [row] = await db.query<{ kind: string }>("select kind from materials where id = $1 and idea_id = $2", [ref.materialId, ideaId]);
      if (row === undefined) throw new ContentError("CONTENT_NOT_FOUND", ref.materialId);
      if (row.kind !== "photo" && row.kind !== "video") throw new ContentError("CONTENT_MEDIA_INVALID", ref.materialId);
    }
  }

  /** First comments belong to networks of the post and fit their network's comment limit, never cut (spec 014 FR-003). */
  private checkFirstComments(space: Space, accounts: readonly string[], firstComments: Readonly<Record<string, string>>): void {
    for (const [account, text] of Object.entries(firstComments)) {
      if (!accounts.includes(account)) throw new ContentError("CONTENT_BAD_INPUT", "firstComments");
      const network = space.accounts.find((item) => item.account === account)?.network ?? "manual";
      const limit = commentLimit(network);
      if ([...text].length > limit) throw new ContentError("CONTENT_COMMENT_TOO_LONG", `${account}: ${[...text].length}/${limit}`);
    }
  }

  /**
   * A vertical video (spec 018) goes only to the space's video networks (FR-002), with at most one video as its media
   * and every network with the video (no text-only networks); titles only for networks that have one.
   */
  private async checkVertical(db: Db, space: Space, ideaId: string, accounts: readonly string[], media: readonly MediaRef[],
    textOnly: readonly string[], titles: Readonly<Record<string, string>>): Promise<void> {
    const network = (account: string) => space.accounts.find((item) => item.account === account)?.network ?? "manual";
    const other = accounts.find((account) => videoNetwork(network(account)) === undefined);
    if (other !== undefined) throw new ContentError("CONTENT_NETWORK_NOT_VIDEO", other);
    if (textOnly.length > 0) throw new ContentError("CONTENT_BAD_INPUT", "textOnly");
    if (media.length > 1) throw new ContentError("CONTENT_MEDIA_INVALID", "one video");
    for (const ref of media) {
      const [row] = await db.query<{ kind: string }>("select kind from materials where id = $1 and idea_id = $2", [ref.materialId, ideaId]);
      if (row?.kind !== "video") throw new ContentError("CONTENT_MEDIA_INVALID", ref.materialId);
    }
    this.checkTitles(space, accounts, titles);
  }

  /** Titles belong to networks of the post that have one (YouTube Shorts) and fit their limit (FR-012). */
  private checkTitles(space: Space, accounts: readonly string[], titles: Readonly<Record<string, string>>): void {
    for (const [account, title] of Object.entries(titles)) {
      const network = space.accounts.find((item) => item.account === account)?.network ?? "manual";
      const limit = videoNetwork(network)?.title ?? null;
      if (!accounts.includes(account) || limit === null) throw new ContentError("CONTENT_BAD_INPUT", "titles");
      if ([...title].length > limit) throw new ContentError("CONTENT_TEXT_TOO_LONG", `${account}: title ${[...title].length}/${limit}`);
    }
  }

  /**
   * What a vertical video needs before it leaves In work or is scheduled (FR-009, FR-012): its video, never skipped by
   * `force`, and each network that is on within its limits, with a title where one is required.
   */
  private async checkVideoReady(db: Db, post: Post, version: PostVersion): Promise<void> {
    if (post.format !== VERTICAL) return;
    const [video] = version.media.length === 1
      ? await db.query("select 1 from materials where id = $1 and kind = 'video'", [version.media[0]!.materialId]) : [];
    if (video === undefined) throw new ContentError("CONTENT_VIDEO_MISSING");
    const space = await this.space(post.spaceId, db);
    for (const target of post.targets.filter((item) => item.on)) {
      const network = space.accounts.find((item) => item.account === target.account)?.network;
      if (network === undefined || videoNetwork(network) === undefined) throw new ContentError("CONTENT_NETWORK_NOT_VIDEO", target.account);
      const problem = textProblem(network, titleOf(version, target.account), textOf(version, target.account));
      if (problem !== null) throw new ContentError(problem.code, problem.detail);
    }
  }

  /** An agent's draft of an idea (FR-011): one post with a text per network, in Drafts; `vertical` is a vertical video (spec 018). */
  async createDraft(actor: Actor, input: {
    ideaId: string; title?: string | undefined; why?: string | undefined; format?: string | undefined;
    texts: Record<string, string>; media?: MediaRef[] | undefined; textOnly?: Record<string, boolean> | undefined;
    firstComments?: Record<string, string> | undefined; titles?: Record<string, string> | undefined; script?: string | undefined;
    note?: string | undefined;
  }): Promise<Post> {
    return this.db.tx(async (db) => this.createDraftIn(db, actor, input));
  }

  private async createDraftIn(db: Db, actor: Actor, input: Parameters<Board["createDraft"]>[1]): Promise<Post> {
    const idea = await this.ideaRow(input.ideaId, db);
    await this.need(idea.spaceId, actor, db);
    const space = await this.space(idea.spaceId, db);
    const accounts = Object.keys(input.texts);
    if (accounts.length === 0) throw new ContentError("CONTENT_BAD_INPUT", "texts");
    for (const account of accounts) this.knownAccount(space, account);
    const textOnly = withTextOnly([], input.textOnly);
    if (textOnly.some((account) => !accounts.includes(account))) throw new ContentError("CONTENT_BAD_INPUT", "textOnly");
    const firstComments = withFirstComments({}, input.firstComments);
    this.checkFirstComments(space, accounts, firstComments);
    await this.checkMedia(db, idea.id, input.media ?? []);
    const format = input.format ?? "post";
    const titles = withTitles({}, input.titles);
    if (format === VERTICAL) await this.checkVertical(db, space, idea.id, accounts, input.media ?? [], textOnly, titles);
    else if (Object.keys(titles).length > 0 || (input.script ?? "") !== "") throw new ContentError("CONTENT_BAD_INPUT", "titles and script are for vertical videos");
    const postId = id("p");
    const at = this.now();
    const title = input.title?.trim() || idea.title;
    await db.query(`insert into posts (id, space_id, idea_id, title, why, format, col, version, script, created_at, updated_at)
      values ($1, $2, $3, $4, $5, $6, 'drafts', 1, $7, $8, $8)`, [postId, idea.spaceId, idea.id, title, input.why ?? "", format, input.script ?? "", at]);
    for (const [position, account] of accounts.entries()) {
      await db.query(`insert into post_targets (post_id, account, position, "on") values ($1, $2, $3, true)`, [postId, account, position]);
    }
    await db.query(`insert into post_versions (post_id, n, texts, media, text_only, first_comments, titles, author, note, created_at)
      values ($1, 1, $2::jsonb, $3::jsonb, $4::jsonb, $5::jsonb, $6::jsonb, $7, $8, $9)`,
    [postId, json(input.texts), json(input.media ?? []), json(textOnly), json(firstComments), json(titles), actorId(actor), input.note ?? "", at]);
    if (idea.state === "set_aside") await db.query("update ideas set state = 'open', updated_at = $2 where id = $1", [idea.id, at]);
    return this.postRow(postId, db);
  }

  /**
   * A post a person starts by hand, without an agent's draft: empty texts for the chosen networks, from an idea or from
   * just a title (then a new idea of that title holds it), in Drafts or straight In work to write it now. With neither
   * idea nor title the post and its new idea stay untitled until the first text names them (see writeVersion).
   */
  async startPost(actor: Actor, input: {
    ideaId?: string | undefined; spaceId?: string | undefined; title?: string | undefined; accounts: readonly string[]; column: "drafts" | "work";
    format?: string | undefined;
  }): Promise<Post> {
    return this.db.tx(async (db) => {
      const title = input.title?.trim() || undefined;
      let ideaId = input.ideaId;
      if (ideaId === undefined) {
        if (input.spaceId === undefined) throw new ContentError("CONTENT_BAD_INPUT", "idea or space");
        ideaId = (await this.addIdeaIn(db, actor, { spaceId: input.spaceId, title: title ?? "", source: "board" })).id;
      }
      const texts = Object.fromEntries([...new Set(input.accounts)].map((account) => [account, ""]));
      const post = await this.createDraftIn(db, actor, { ideaId, title, texts, format: input.format, note: "Почато вручну" });
      return input.column === "work" ? this.move(db, post, "work") : post;
    });
  }

  /**
   * A new version of text and media, or of which networks go out without media (FR-013, FR-041). People edit only In work (and must name the version they saw);
   * an agent may also revise a draft (it stays in Drafts) or a post waiting for approval or scheduling, which then
   * returns to In work with approvals cleared (FR-015).
   */
  async writeVersion(actor: Actor, postId: string, input: {
    texts?: Record<string, string> | undefined; media?: MediaRef[] | undefined; on?: Record<string, boolean> | undefined;
    textOnly?: Record<string, boolean> | undefined; firstComments?: Record<string, string> | undefined;
    titles?: Record<string, string> | undefined;
    title?: string | undefined; why?: string | undefined; expectedVersion?: number | undefined; note?: string | undefined;
  }): Promise<Post> {
    return this.db.tx(async (db) => {
      let post = await this.postRow(postId, db);
      await this.need(post.spaceId, actor, db);
      if (actor.kind === "person" && post.column !== "work") throw new ContentError("CONTENT_WRONG_COLUMN", post.column);
      if (actor.kind === "person" && input.expectedVersion === undefined) throw new ContentError("CONTENT_BAD_INPUT", "expectedVersion");
      if (input.expectedVersion !== undefined && input.expectedVersion !== post.version) throw new ContentError("CONTENT_CONFLICT", String(post.version));
      if (post.column === "scheduled" || post.column === "comment" || post.column === "published") throw new ContentError("CONTENT_WRONG_COLUMN", post.column);
      const current = await this.versionRow(post.id, post.version, db);
      const texts = { ...current.texts, ...(input.texts ?? {}) };
      if (input.texts !== undefined || input.on !== undefined) {
        await this.setTargets(db, post, Object.keys(input.texts ?? {}), input.on ?? {});
        post = await this.postRow(postId, db);
      }
      if (input.title !== undefined || input.why !== undefined) {
        await db.query("update posts set title = coalesce($2, title), why = coalesce($3, why) where id = $1",
          [post.id, input.title?.trim() || null, input.why ?? null]);
      }
      if (!input.title?.trim() && post.title === "") {
        const first = post.targets.map((target) => texts[target.account] ?? "").find((text) => text.trim() !== "");
        if (first !== undefined) {
          const title = titleFromText(first);
          await db.query("update posts set title = $2 where id = $1", [post.id, title]);
          await db.query("update ideas set title = $2 where id = $1 and title = ''", [post.ideaId, title]);
        }
      }
      const textChanged = Object.entries(input.texts ?? {}).some(([account, text]) => current.texts[account] !== text);
      const mediaChanged = input.media !== undefined && json(input.media) !== json(current.media);
      const textOnly = withTextOnly(current.textOnly, input.textOnly);
      if (textOnly.some((account) => !post.targets.some((target) => target.account === account))) throw new ContentError("CONTENT_BAD_INPUT", "textOnly");
      const textOnlyChanged = json(textOnly) !== json(current.textOnly);
      const firstComments = withFirstComments(current.firstComments, input.firstComments);
      const commentsChanged = json(firstComments) !== json(withFirstComments(current.firstComments, {}));
      const titles = withTitles(current.titles, input.titles);
      const titlesChanged = json(titles) !== json(withTitles(current.titles, {}));
      if (!textChanged && !mediaChanged && !textOnlyChanged && !commentsChanged && !titlesChanged && input.on === undefined) return this.postRow(post.id, db);
      const space = await this.space(post.spaceId, db);
      const accounts = post.targets.map((target) => target.account);
      this.checkFirstComments(space, accounts, firstComments);
      await this.checkMedia(db, post.ideaId, input.media ?? current.media);
      if (post.format === VERTICAL) await this.checkVertical(db, space, post.ideaId, accounts, input.media ?? current.media, textOnly, titles);
      else if (Object.keys(titles).length > 0) throw new ContentError("CONTENT_BAD_INPUT", "titles are for vertical videos");
      return this.writeVersionIn(db, actor, post, { texts, media: input.media ?? current.media, textOnly, firstComments, titles, note: input.note ?? "" });
    });
  }

  /**
   * Removes a network from a post in Drafts or In work (Oleh, 2026-12-25: «не просто … виключити, а прям видалити»): unlike
   * switching it off, it leaves the post's tabs, and its text, title and first comment go too, in a new version. The
   * post keeps its column, and at least one network that is on must stay.
   */
  async removeTarget(actor: Actor, postId: string, account: string, expectedVersion?: number): Promise<Post> {
    return this.db.tx(async (db) => {
      const post = await this.postRow(postId, db);
      await this.need(post.spaceId, actor, db);
      if (post.column !== "drafts" && post.column !== "work") throw new ContentError("CONTENT_WRONG_COLUMN", post.column);
      if (actor.kind === "person" && expectedVersion === undefined) throw new ContentError("CONTENT_BAD_INPUT", "expectedVersion");
      if (expectedVersion !== undefined && expectedVersion !== post.version) throw new ContentError("CONTENT_CONFLICT", String(post.version));
      if (!post.targets.some((target) => target.account === account)) throw new ContentError("CONTENT_BAD_INPUT", `network ${account}`);
      if (!post.targets.some((target) => target.account !== account && target.on)) throw new ContentError("CONTENT_BAD_INPUT", "at least one network stays on");
      const current = await this.versionRow(post.id, post.version, db);
      await db.query("delete from post_targets where post_id = $1 and account = $2", [post.id, account]);
      const without = (record: Record<string, string>) => Object.fromEntries(Object.entries(record).filter(([key]) => key !== account));
      return this.writeVersionIn(db, actor, { ...post, targets: post.targets.filter((target) => target.account !== account) }, {
        texts: without(current.texts), media: current.media, textOnly: current.textOnly.filter((item) => item !== account),
        firstComments: without(current.firstComments), titles: without(current.titles), note: "",
      });
    });
  }

  private async writeVersionIn(db: Db, actor: Actor, post: Post, input: {
    texts: Record<string, string>; media: MediaRef[]; textOnly: string[]; firstComments: Record<string, string>; titles: Record<string, string>;
    note: string;
  }): Promise<Post> {
    if (post.column === "scheduled" || post.column === "comment" || post.column === "published") throw new ContentError("CONTENT_WRONG_COLUMN", post.column);
    const n = post.version + 1;
    const at = this.now();
    await db.query(`insert into post_versions (post_id, n, texts, media, text_only, first_comments, titles, author, note, created_at)
      values ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb, $8, $9, $10)`,
    [post.id, n, json(input.texts), json(input.media), json(input.textOnly), json(input.firstComments), json(input.titles), actorId(actor), input.note, at]);
    const column: Column = post.column === "drafts" ? "drafts" : "work";
    await db.query("update posts set version = $2, col = $3, code = null, updated_at = $4 where id = $1", [post.id, n, column, at]);
    await db.query("update approvals set cleared_at = $2 where post_id = $1 and cleared_at is null", [post.id, at]);
    return this.postRow(post.id, db);
  }

  /**
   * Replaces the memes suggested for a post (FR-031): photos of its idea, each with an optional template link. They are
   * not a version, so approvals and the column stay as they are; a published post keeps what it had.
   */
  async setMemes(actor: Actor, postId: string, memes: readonly MemeRef[]): Promise<Post> {
    return this.db.tx(async (db) => {
      const post = await this.postRow(postId, db);
      await this.need(post.spaceId, actor, db);
      if (post.column === "published" || post.column === "comment") throw new ContentError("CONTENT_WRONG_COLUMN", post.column);
      for (const ref of memes) {
        const [row] = await db.query<{ kind: string }>("select kind from materials where id = $1 and idea_id = $2", [ref.materialId, post.ideaId]);
        if (row === undefined) throw new ContentError("CONTENT_NOT_FOUND", ref.materialId);
        if (row.kind !== "photo") throw new ContentError("CONTENT_MEDIA_INVALID", ref.materialId);
      }
      const unique = [...new Map(memes.map((ref) => [ref.materialId, ref])).values()];
      await db.query("update posts set memes = $2::jsonb where id = $1", [post.id, json(unique)]);
      return this.postRow(post.id, db);
    });
  }

  /**
   * Renames a post's card. The title is the board's label, never published, so it is not a version: the column,
   * approvals and place on the board stay as they are, and any column but Published may be renamed, by people as by agents.
   */
  async renamePost(actor: Actor, postId: string, title: string): Promise<Post> {
    return this.db.tx(async (db) => {
      const post = await this.postRow(postId, db);
      await this.need(post.spaceId, actor, db);
      if (post.column === "published") throw new ContentError("CONTENT_WRONG_COLUMN", post.column);
      const name = title.trim();
      if (name === "") throw new ContentError("CONTENT_BAD_INPUT", "title");
      await db.query("update posts set title = $2 where id = $1", [post.id, name]);
      return this.postRow(post.id, db);
    });
  }

  /**
   * A vertical video's script (spec 018 FR-003): never published and not a version, so approvals and the column stay
   * (SC-005). People change it In work (as texts), agents in any column before Scheduled.
   */
  async setScript(actor: Actor, postId: string, text: string): Promise<Post> {
    return this.db.tx(async (db) => {
      const post = await this.postRow(postId, db);
      await this.need(post.spaceId, actor, db);
      if (post.format !== VERTICAL) throw new ContentError("CONTENT_BAD_INPUT", "script is for vertical videos");
      if (text.length > 20_000) throw new ContentError("CONTENT_BAD_INPUT", "script");
      const open: readonly Column[] = actor.kind === "person" ? ["work"] : ["drafts", "work", "ready", "approved"];
      if (!open.includes(post.column)) throw new ContentError("CONTENT_WRONG_COLUMN", post.column);
      await db.query("update posts set script = $2 where id = $1", [post.id, text]);
      return this.postRow(post.id, db);
    });
  }

  async post(actor: Actor, postId: string): Promise<PostDetail> {
    const post = await this.postRow(postId);
    await this.need(post.spaceId, actor);
    const versions = (await this.db.query("select * from post_versions where post_id = $1 order by n", [postId])).map(toVersion);
    const current = versions.find((v) => v.n === post.version) as PostVersion;
    return {
      post, idea: await this.ideaRow(post.ideaId), space: await this.space(post.spaceId), current, versions,
      checklist: (await this.db.query("select * from checklist where idea_id = $1 and (post_id is null or post_id = $2) order by position",
        [post.ideaId, postId])).map(toItem),
      materials: (await this.db.query("select * from materials where idea_id = $1 order by created_at", [post.ideaId])).map(toMaterial),
      approvals: (await this.db.query("select * from approvals where post_id = $1 order by at", [postId])).map(toApproval),
      comments: (await this.db.query("select * from comments where post_id = $1 order by created_at", [postId])).map(toComment),
      variants: await this.variantsOf(postId),
    };
  }

  private async openItems(db: Db, post: Post): Promise<ChecklistItem[]> {
    return (await db.query("select * from checklist where idea_id = $1 and (post_id is null or post_id = $2) and not done order by position",
      [post.ideaId, post.id])).map(toItem);
  }

  /** Moves a post; `targets` sets the state of its networks that are on (off ones are cleared). */
  private async move(db: Db, post: Post, column: Column, extra: { at?: number | null; targets?: TargetState | null; code?: string | null } = {}): Promise<Post> {
    await db.query(`update posts set col = $2, at = $3, code = $4, updated_at = $5 where id = $1`,
      [post.id, column, extra.at === undefined ? post.at : extra.at, extra.code === undefined ? null : extra.code, this.now()]);
    if (extra.targets !== undefined) {
      await db.query(`update post_targets set state = case when "on" then $2 else null end, code = null, social_id = null, comment = null where post_id = $1`,
        [post.id, extra.targets]);
    }
    return this.postRow(post.id, db);
  }

  private async comment(db: Db, actor: Actor, post: Post, text: string, forAgent = false, attachments: readonly string[] = []): Promise<Comment> {
    const commentId = id("c");
    await db.query("insert into comments (id, post_id, idea_id, author, text, for_agent, created_at, attachments) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)",
      [commentId, post.id, post.ideaId, actorId(actor), text, forAgent, this.now(), json(attachments)]);
    const [row] = await db.query("select * from comments where id = $1", [commentId]);
    return toComment(row as Row);
  }

  async takeIntoWork(actor: Actor, postId: string): Promise<Post> {
    return this.db.tx(async (db) => {
      const post = await this.postRow(postId, db);
      await this.need(post.spaceId, actor, db);
      if (post.column !== "drafts") throw new ContentError("CONTENT_WRONG_COLUMN", post.column);
      return this.move(db, post, "work");
    });
  }

  async backToDrafts(actor: Actor, postId: string): Promise<Post> {
    return this.db.tx(async (db) => {
      const post = await this.postRow(postId, db);
      await this.need(post.spaceId, actor, db);
      if (post.column !== "work") throw new ContentError("CONTENT_WRONG_COLUMN", post.column);
      return this.move(db, post, "drafts");
    });
  }

  /**
   * In work → Ready of a team space, or straight into the Planning queue of a simple space (US2-5, US4). Open checklist
   * items refuse unless `force`. In a simple space it is the owner's say, recorded as his approval of the version.
   */
  async submit(actor: Actor, postId: string, force = false): Promise<Post> {
    return this.db.tx(async (db) => {
      const post = await this.postRow(postId, db);
      await this.need(post.spaceId, actor, db);
      const space = await this.space(post.spaceId, db);
      if (post.column !== "work") throw new ContentError("CONTENT_WRONG_COLUMN", post.column);
      const { who, role } = space.kind === "simple" ? await this.word(post.spaceId, actor, db) : { who: actor, role: "member" as Role };
      if (space.kind === "simple" && !this.ownerSay(who, role)) {
        throw new ContentError(role === "agent" ? "CONTENT_OWNER_WORD_REQUIRED" : "CONTENT_ROLE_REQUIRED");
      }
      const current = await this.versionRow(post.id, post.version, db);
      await this.checkVideoReady(db, post, current);
      const empty = post.targets.filter((target) => target.on && textOf(current, target.account).trim() === "" && mediaOf(current, target.account).length === 0);
      if (empty.length > 0) throw new ContentError("CONTENT_EMPTY_POST", empty.map((target) => target.account).join(", "));
      const open = await this.openItems(db, post);
      if (open.length > 0 && !force) throw new ContentError("CONTENT_MISSING_MATERIALS", open.map((item) => item.description).join("; "));
      if (space.kind === "team") return this.move(db, post, "ready");
      await this.recordApproval(db, actor, who, post, "owner");
      return this.move(db, post, "approved");
    });
  }

  /** Who may approve a post in Ready of a team space: an approver of the space or the owner (FR-002a, FR-014). */
  private canApprove(space: Space, post: Post, actor: Actor, role: Role): boolean {
    if (space.kind !== "team" || post.column !== "ready") return false;
    if (this.ownerSay(actor, role)) return true;
    return role === "member" && actor.kind === "person" && space.members.some((member) => member.email === actor.email && member.approver);
  }

  private async recordApproval(db: Db, actor: Actor, who: Actor, post: Post, step: Approval["step"]): Promise<void> {
    const by = who.kind === "person" ? actorId(who) : `person:${this.ownerEmail}`;
    const via = actor.kind === "agent" ? actorId(actor) : null;
    await db.query("insert into approvals (id, post_id, version, step, by, via, at) values ($1, $2, $3, $4, $5, $6, $7)",
      [id("a"), post.id, post.version, step, by, via, this.now()]);
  }

  /** Approves the version the person saw (FR-015, FR-016). */
  async approve(actor: Actor, postId: string, version: number): Promise<Post> {
    return this.db.tx(async (db) => {
      const post = await this.postRow(postId, db);
      const { who, role } = await this.word(post.spaceId, actor, db);
      const space = await this.space(post.spaceId, db);
      if (post.column !== "ready") throw new ContentError("CONTENT_WRONG_COLUMN", post.column);
      if (!this.canApprove(space, post, who, role)) {
        throw new ContentError(role === "agent" ? "CONTENT_OWNER_WORD_REQUIRED" : "CONTENT_ROLE_REQUIRED");
      }
      if (version !== post.version) throw new ContentError("CONTENT_CONFLICT", String(post.version));
      await this.recordApproval(db, actor, who, post, this.ownerSay(who, role) ? "owner" : "team");
      return this.move(db, post, "approved");
    });
  }

  /** Ready → In work with the comment (US3-4). */
  async sendBack(actor: Actor, postId: string, text: string): Promise<Post> {
    return this.db.tx(async (db) => {
      const post = await this.postRow(postId, db);
      const { who, role } = await this.word(post.spaceId, actor, db);
      const space = await this.space(post.spaceId, db);
      if (post.column !== "ready") throw new ContentError("CONTENT_WRONG_COLUMN", post.column);
      if (!this.canApprove(space, post, who, role)) throw new ContentError(role === "agent" ? "CONTENT_OWNER_WORD_REQUIRED" : "CONTENT_ROLE_REQUIRED");
      const comment = await this.comment(db, actor, post, text, true);
      const moved = await this.move(db, post, "work");
      if (actor.kind === "person") this.hooks.commentForAgents(space, moved, comment, actor);
      return moved;
    });
  }

  /**
   * Back to In work without a comment (mockup "На доопрацювання" / "Повернути в роботу"): from review by whoever may
   * approve there, from the Planning queue or Scheduled (before any network went out) by whoever may schedule.
   */
  async returnToWork(actor: Actor, postId: string): Promise<Post> {
    const post = await this.db.tx(async (db) => {
      const current = await this.postRow(postId, db);
      const { who, role } = await this.word(current.spaceId, actor, db);
      const space = await this.space(current.spaceId, db);
      const review = current.column === "ready";
      const planned = current.column === "approved" || (current.column === "scheduled" &&
        !current.targets.some((target) => target.state === "handed" || target.state === "published"));
      if (!review && !planned) throw new ContentError("CONTENT_WRONG_COLUMN", current.column);
      if (review ? !this.canApprove(space, current, who, role) : !this.canSchedule(space, who, role)) {
        throw new ContentError(role === "agent" ? "CONTENT_OWNER_WORD_REQUIRED" : "CONTENT_ROLE_REQUIRED");
      }
      await db.query("update approvals set cleared_at = $2 where post_id = $1 and cleared_at is null", [current.id, this.now()]);
      return this.move(db, current, "work", { at: null, targets: null });
    });
    this.hooks.unscheduled(post);
    return post;
  }

  private canSchedule(space: Space, actor: Actor, role: Role): boolean {
    return space.kind === "simple" ? this.ownerSay(actor, role) : role === "member" || this.ownerSay(actor, role);
  }

  /** Planning queue → Scheduled, or a new time for a scheduled post not yet handed to `social` (FR-018, FR-019). */
  async schedule(actor: Actor, postId: string, at: number): Promise<Post> {
    const guard = async (db: Db): Promise<Post> => {
      const post = await this.postRow(postId, db);
      const { who, role } = await this.word(post.spaceId, actor, db);
      const space = await this.space(post.spaceId, db);
      const reschedule = post.column === "scheduled" && !post.targets.some((target) => target.state === "handed" || target.state === "published");
      if (post.column !== "approved" && !reschedule) throw new ContentError("CONTENT_WRONG_COLUMN", post.column);
      if (!this.canSchedule(space, who, role)) throw new ContentError(role === "agent" ? "CONTENT_OWNER_WORD_REQUIRED" : "CONTENT_ROLE_REQUIRED");
      if (!Number.isFinite(at) || at <= this.now()) throw new ContentError("CONTENT_TIME_INVALID");
      return post;
    };
    // The check may ask `social` and read the board, so it runs outside the transaction; the version is re-checked inside.
    const checked = await guard(this.db);
    const version = await this.versionRow(checked.id, checked.version);
    await this.checkVideoReady(this.db, checked, version);
    this.checkFirstComments(await this.space(checked.spaceId), checked.targets.map((target) => target.account),
      Object.fromEntries(Object.entries(version.firstComments).filter(([account]) => checked.targets.some((target) => target.on && target.account === account))));
    await this.hooks.check(checked, version);
    const scheduled = await this.db.tx(async (db) => {
      const post = await guard(db);
      if (post.version !== checked.version) throw new ContentError("CONTENT_CONFLICT", String(post.version));
      return this.move(db, post, "scheduled", { at, targets: "waiting" });
    });
    await this.hooks.scheduled(scheduled);
    return scheduled;
  }

  async unschedule(actor: Actor, postId: string): Promise<Post> {
    const post = await this.db.tx(async (db) => {
      const current = await this.postRow(postId, db);
      const { who, role } = await this.word(current.spaceId, actor, db);
      const space = await this.space(current.spaceId, db);
      if (current.column !== "scheduled" || current.targets.some((target) => target.state === "handed" || target.state === "published")) {
        throw new ContentError("CONTENT_WRONG_COLUMN", current.column);
      }
      if (!this.canSchedule(space, who, role)) throw new ContentError(role === "agent" ? "CONTENT_OWNER_WORD_REQUIRED" : "CONTENT_ROLE_REQUIRED");
      return this.move(db, current, "approved", { at: null, targets: null });
    });
    this.hooks.unscheduled(post);
    return post;
  }

  /**
   * Marks a scheduled post's network published by hand (FR-021), optionally with its link; without `account`, every
   * network that has not gone out yet. The post is published when all its networks are.
   */
  async markPublished(actor: Actor, postId: string, account?: string, url?: string): Promise<Post> {
    const post = await this.db.tx(async (db) => {
      const current = await this.postRow(postId, db);
      const { who, role } = await this.word(current.spaceId, actor, db);
      const space = await this.space(current.spaceId, db);
      if (current.column !== "scheduled") throw new ContentError("CONTENT_WRONG_COLUMN", current.column);
      if (!this.canSchedule(space, who, role)) throw new ContentError(role === "agent" ? "CONTENT_OWNER_WORD_REQUIRED" : "CONTENT_ROLE_REQUIRED");
      const open = current.targets.filter((target) => target.on && target.state !== "published" && target.state !== "handed");
      const chosen = account === undefined ? open : open.filter((target) => target.account === account);
      if (chosen.length === 0) throw new ContentError("CONTENT_WRONG_COLUMN", account ?? current.column);
      for (const target of chosen) await this.publishedTarget(db, current.id, target.account, account === undefined ? null : url ?? null, actorId(actor));
      return this.settle(db, current.id);
    });
    if (post.column !== "scheduled") this.hooks.unscheduled(post);
    this.hooks.noticed();
    return post;
  }

  /**
   * A network is out. With a first comment in the version, the comment is owed and the owner gets two messages from the
   * space's agent: the post with its link, then the comment alone to copy (spec 014 FR-004). A comment `social` added
   * itself is added, with no messages; one it could not add is owed, and the first message says why (spec 017 FR-014).
   */
  private async publishedTarget(db: Db, postId: string, account: string, url: string | null, by: string,
    auto: SocialOutcome["comment"] = null): Promise<void> {
    const post = await this.postRow(postId, db);
    const comment = firstCommentOf(await this.versionRow(post.id, post.version, db), account);
    const state = comment === "" ? null : auto?.state === "added" ? "added" : "owed";
    await db.query(`update post_targets set state = 'published', code = null, url = coalesce($3, url), published_at = $4, published_by = $5,
      comment = $6 where post_id = $1 and account = $2`, [postId, account, url, this.now(), by, state]);
    if (state !== "owed") return;
    const space = await this.space(post.spaceId, db);
    const label = space.accounts.find((item) => item.account === account)?.label ?? account;
    const link = (await this.postRow(postId, db)).targets.find((target) => target.account === account)?.url ?? null;
    const key = `comment:${postId}:${account}`;
    const ask = auto === null ? "Додайте перший коментар — він наступним повідомленням."
      : `Перший коментар не вдалося додати автоматично (${auto.code ?? "SOCIAL_OUTCOME_UNKNOWN"}). Додайте його — він наступним повідомленням.`;
    await this.queueNotice(db, space, `${key}:head`, `«${post.title}» вийшов у ${label}: ${link ?? "посилання невідоме"}. ${ask}`);
    await this.queueNotice(db, space, `${key}:text`, comment);
  }

  /** Queues a notice to the owner from the space's agent (its first, as on the board); sent once, in key order (spec 014). */
  private async queueNotice(db: Db, space: Space, key: string, text: string): Promise<void> {
    await db.query("insert into notices (key, agent, text, created_at) values ($1, $2, $3, $4) on conflict (key) do nothing",
      [key, space.agents[0] ?? null, text, this.now()]);
  }

  /** A notice about a post of a space, e.g. a failure (spec 014 FR-009, FR-010); `key` makes it once only. */
  async notice(spaceId: string, key: string, text: string): Promise<void> {
    await this.queueNotice(this.db, await this.space(spaceId), key, text);
    this.hooks.noticed();
  }

  /**
   * A scheduled post whose networks have all gone out waits for its first comments (spec 014 FR-005), else it is
   * published; its idea is done when all its posts are published (FR-021).
   */
  private async settle(db: Db, postId: string): Promise<Post> {
    const post = await this.postRow(postId, db);
    const on = post.targets.filter((target) => target.on);
    if (post.column === "scheduled") {
      if (on.some((target) => target.state !== "published")) return post;
    } else if (post.column !== "comment") return post;
    const at = this.now();
    if (on.some((target) => target.comment === "owed")) {
      if (post.column === "scheduled") {
        await db.query("update posts set col = 'comment', code = null, published_at = $2, updated_at = $2 where id = $1", [post.id, at]);
      }
      return this.postRow(post.id, db);
    }
    await db.query("update posts set col = 'published', code = null, published_at = coalesce(published_at, $2), updated_at = $2, done_at = $2 where id = $1",
      [post.id, at]);
    const [left] = await db.query<{ n: number }>("select count(*) as n from posts where idea_id = $1 and col <> 'published'", [post.ideaId]);
    if (Number(left?.n ?? 0) === 0) await db.query("update ideas set state = 'done', updated_at = $2 where id = $1", [post.ideaId, at]);
    return this.postRow(post.id, db);
  }

  /**
   * Marks a network's first comment added under the post, or undoes that while the post still waits for comments
   * (spec 014 FR-006, FR-007): a person of the space, or an agent on the word of the owner or a member. When no comment
   * is owed any more, the post is published.
   */
  async markComment(actor: Actor, postId: string, account: string, added = true): Promise<Post> {
    return this.db.tx(async (db) => {
      const post = await this.postRow(postId, db);
      const { who, role } = await this.word(post.spaceId, actor, db);
      if (role === "agent" && !this.ownerSay(who, role)) throw new ContentError("CONTENT_OWNER_WORD_REQUIRED");
      if (post.column !== "scheduled" && post.column !== "comment") throw new ContentError("CONTENT_WRONG_COLUMN", post.column);
      const target = post.targets.find((item) => item.account === account && item.on);
      if (target === undefined) throw new ContentError("CONTENT_ACCOUNT_UNKNOWN", account);
      if (target.comment !== (added ? "owed" : "added")) throw new ContentError("CONTENT_COMMENT_NOT_OWED", account);
      await db.query("update post_targets set comment = $3 where post_id = $1 and account = $2", [post.id, account, added ? "added" : "owed"]);
      return this.settle(db, post.id);
    });
  }

  // ---- variants of a vertical video (spec 018 FR-026–FR-028) ------------------------------------------------

  async variantsOf(postId: string, db: Db = this.db): Promise<Variant[]> {
    return (await db.query("select * from variants where post_id = $1 order by n", [postId])).map(toVariant);
  }

  async variant(variantId: string, db: Db = this.db): Promise<Variant> {
    const [row] = await db.query("select * from variants where id = $1", [variantId]);
    if (row === undefined) throw new ContentError("CONTENT_NOT_FOUND");
    return toVariant(row);
  }

  /** A new variant being rendered, numbered after the post's others; the editor has checked the request. */
  async addVariant(actor: Actor, postId: string, request: unknown, note: string): Promise<Variant> {
    return this.db.tx(async (db) => {
      const post = await this.postRow(postId, db);
      await this.need(post.spaceId, actor, db);
      const [max] = await db.query<{ m: number | null }>("select max(n) as m from variants where post_id = $1", [post.id]);
      const variantId = id("v");
      await db.query(`insert into variants (id, post_id, n, state, request, note, author, created_at) values ($1, $2, $3, 'rendering', $4::jsonb, $5, $6, $7)`,
        [variantId, post.id, max?.m === null || max?.m === undefined ? 1 : Number(max.m) + 1, json(request), note, actorId(actor), this.now()]);
      return this.variant(variantId, db);
    });
  }

  /** A request `reels` refused before rendering leaves no variant behind, so numbers stay in order. */
  async dropVariant(variantId: string): Promise<void> {
    await this.db.query("delete from variants where id = $1 and state = 'rendering'", [variantId]);
  }

  /** A rendered variant: its file is a video material of the post's idea now. */
  async variantReady(variantId: string, materialId: string): Promise<void> {
    await this.db.query("update variants set state = 'ready', material_id = $2, code = null, done_at = $3 where id = $1 and state = 'rendering'",
      [variantId, materialId, this.now()]);
  }

  async variantFailed(variantId: string, code: string): Promise<void> {
    await this.db.query("update variants set state = 'failed', code = $2, done_at = $3 where id = $1 and state = 'rendering'", [variantId, code, this.now()]);
  }

  /** At start: variants still rendering were cut off by a restart (spec 018 Edge Cases), never silently gone. */
  async interruptVariants(): Promise<Variant[]> {
    const rows = await this.db.query(`update variants set state = 'failed', code = 'CONTENT_EDIT_INTERRUPTED', done_at = $1
      where state = 'rendering' returning *`, [this.now()]);
    return rows.map(toVariant);
  }

  /**
   * Makes a ready variant the post's video, exactly as an upload into the slot (FR-028): a new version with the variant
   * as its only media, recorded under the person who chose it (pressing ✓, or saying so to the agent), approvals cleared.
   * Only In work; a post an agent changes in review or the queue returns to In work, as with any change of media.
   */
  async chooseVariant(actor: Actor, postId: string, variantId: string): Promise<Post> {
    return this.db.tx(async (db) => {
      const post = await this.postRow(postId, db);
      const { who, role } = await this.word(post.spaceId, actor, db);
      if (role === "agent" && who.kind === "agent" && !who.ownerWord) throw new ContentError("CONTENT_PERSON_WORD_REQUIRED");
      const open: readonly Column[] = actor.kind === "person" ? ["work"] : ["work", "ready", "approved"];
      if (!open.includes(post.column)) throw new ContentError("CONTENT_WRONG_COLUMN", post.column);
      const variant = await this.variant(variantId, db);
      if (variant.postId !== post.id) throw new ContentError("CONTENT_NOT_FOUND");
      if (variant.state !== "ready" || variant.materialId === null) throw new ContentError("CONTENT_WRONG_COLUMN", variant.state);
      const current = await this.versionRow(post.id, post.version, db);
      if (current.media.length === 1 && current.media[0]!.materialId === variant.materialId) return post;
      // Recorded under the person: the one who pressed ✓ or told the agent, or the owner in his own chat with it.
      const by: Actor = who.kind === "person" ? who : this.ownerWord(actor) ? { kind: "person", email: this.ownerEmail, name: "" } : actor;
      return this.writeVersionIn(db, by, post, { texts: current.texts, media: [{ materialId: variant.materialId }], textOnly: current.textOnly,
        firstComments: current.firstComments, titles: current.titles, note: `variant ${variant.n}` });
    });
  }

  /** Posts are deleted, not set aside (mockup decision), and only before review. */
  async deletePost(actor: Actor, postId: string): Promise<void> {
    await this.db.tx(async (db) => {
      const post = await this.postRow(postId, db);
      await this.need(post.spaceId, actor, db);
      if (post.column !== "drafts" && post.column !== "work") throw new ContentError("CONTENT_WRONG_COLUMN", post.column);
      await db.query("delete from posts where id = $1", [postId]);
    });
  }

  /** `attachments` (spec 021 FR-045): materials of the post's idea sent with the message. */
  async addComment(actor: Actor, postId: string, text: string, forAgent: boolean, screen?: Screen, attachments: readonly string[] = []): Promise<Comment> {
    return this.db.tx(async (db) => {
      const post = await this.postRow(postId, db);
      await this.need(post.spaceId, actor, db);
      if (attachments.length > 0) {
        const rows = await db.query<{ id: string }>("select id from materials where idea_id = $1 and id = any($2)", [post.ideaId, [...attachments]]);
        if (rows.length !== new Set(attachments).size) throw new ContentError("CONTENT_NOT_FOUND", "attachment");
      }
      const comment = await this.comment(db, actor, post, text, forAgent && actor.kind === "person", [...new Set(attachments)]);
      if (comment.forAgent && actor.kind === "person") this.hooks.commentForAgents(await this.space(post.spaceId, db), post, comment, actor, screen);
      return comment;
    });
  }

  /** The agent's answer, or a note about it, in a post's chat; nothing when the post is gone (FR-012). */
  /** `attachments`: materials of the post's idea shown with the note (e.g. reels cut for the post). */
  async chatNote(postId: string, agentId: string | null, text: string, attachments: readonly string[] = []): Promise<void> {
    const post = await this.postById(postId);
    if (post === undefined) return;
    await this.db.query(`insert into comments (id, post_id, idea_id, author, text, for_agent, created_at, attachments)
      values ($1, $2, $3, $4, $5, false, $6, $7::jsonb)`,
    [id("c"), post.id, post.ideaId, agentId === null ? "content" : `agent:${agentId}`, text.slice(0, 20_000), this.now(), json([...attachments])]);
  }

  /** The agent's answer about an idea, kept with the idea. */
  async ideaNote(ideaId: string, agentId: string | null, text: string): Promise<void> {
    const [row] = await this.db.query("select id from ideas where id = $1", [ideaId]);
    if (row === undefined) return;
    await this.db.query("insert into comments (id, post_id, idea_id, author, text, for_agent, created_at) values ($1, null, $2, $3, $4, false, $5)",
      [id("c"), ideaId, agentId === null ? "content" : `agent:${agentId}`, text.slice(0, 20_000), this.now()]);
  }

  async markSeen(commentId: string): Promise<void> {
    await this.db.query("update comments set seen_at = $2 where id = $1 and seen_at is null", [commentId, this.now()]);
  }

  /** How many messages people wrote to the agent in a post's chat. */
  /** A post's chat, oldest first: what its agent is reminded of when its engine did not keep the conversation. */
  async postChat(postId: string): Promise<Comment[]> {
    return (await this.db.query("select * from comments where post_id = $1 order by created_at, id", [postId])).map(toComment);
  }

  async messagesToAgent(postId: string): Promise<number> {
    const [row] = await this.db.query<{ n: number }>("select count(*) as n from comments where post_id = $1 and for_agent", [postId]);
    return Number(row?.n ?? 0);
  }

  async commentCount(postId: string): Promise<number> {
    const [row] = await this.db.query<{ n: number }>("select count(*) as n from comments where post_id = $1", [postId]);
    return Number(row?.n ?? 0);
  }

  async versionsOf(postId: string): Promise<PostVersion[]> {
    return (await this.db.query("select * from post_versions where post_id = $1 order by n", [postId])).map(toVersion);
  }

  /** Comments for agents not yet read by any agent, in the spaces the agent is permitted for; marks them read. */
  async inbox(actor: Actor): Promise<(Comment & { spaceId: string })[]> {
    const spaces = (await this.spaces(actor)).map((space) => space.id);
    if (spaces.length === 0) return [];
    return this.db.tx(async (db) => {
      const rows = await db.query(`select c.*, p.space_id from comments c join posts p on p.id = c.post_id
        where c.for_agent and c.seen_at is null and c.text <> '' and p.space_id = any($1) order by c.created_at`, [spaces]);
      if (rows.length > 0) await db.query("update comments set seen_at = $2 where id = any($1)", [rows.map((row) => row.id), this.now()]);
      return rows.map((row) => ({ ...toComment(row), spaceId: String(row.space_id) }));
    });
  }

  // ---- the board chat (spec 019) -----------------------------------------------------------------------------

  /**
   * A person's chat with the space's agent about its board (FR-005): created on first use, one per person per space,
   * with the messages of its current session, oldest first.
   */
  async boardChat(actor: Person, spaceId: string): Promise<{ chat: BoardChatRow; messages: BoardMessage[] }> {
    await this.need(spaceId, actor);
    const find = () => this.db.query("select * from board_chats where space_id = $1 and person = $2", [spaceId, actor.email]);
    let [row] = await find();
    if (row === undefined) {
      await this.db.query(`insert into board_chats (id, space_id, person, session, created_at) values ($1, $2, $3, 1, $4)
        on conflict (space_id, person) do nothing`, [id("bc"), spaceId, actor.email, this.now()]);
      [row] = await find();
    }
    const chat = { id: String(row!.id), spaceId, person: actor.email, session: num(row!.session) };
    const messages = await this.db.query("select * from board_messages where chat_id = $1 and session = $2 order by created_at, id",
      [chat.id, chat.session]);
    return { chat, messages: messages.map((m) => ({ id: String(m.id), author: String(m.author), text: String(m.text), createdAt: num(m.created_at),
      attachments: parsed<string[] | null>(m.attachments) ?? [], voice: (m.voice ?? null) as string | null })) };
  }

  /** One message of a board chat's session; nothing when the chat is gone with its space. */
  /** `attachments` (spec 021 FR-040): the chat's own files sent with the message. */
  async boardMessage(chatId: string, session: number, author: string, text: string, attachments: readonly string[] = [],
    voice: string | null = null, db: Db = this.db): Promise<void> {
    const [row] = await db.query("select 1 from board_chats where id = $1", [chatId]);
    if (row === undefined) return;
    if (attachments.length > 0) {
      const rows = await db.query<{ id: string }>("select id from materials where chat_id = $1 and id = any($2)", [chatId, [...attachments]]);
      if (rows.length !== new Set(attachments).size) throw new ContentError("CONTENT_NOT_FOUND", "attachment");
    }
    // Strictly after the chat's last message, so an answer in the same millisecond never sorts before its question.
    await db.query(`insert into board_messages (id, chat_id, session, author, text, created_at, attachments, voice)
      select $1, $2, $3, $4, $5, greatest($6::bigint, coalesce(max(created_at) + 1, 0)), $7::jsonb, $8::text from board_messages where chat_id = $2`,
      [id("bm"), chatId, session, author, text.slice(0, 20_000), this.now(), json([...new Set(attachments)]), voice]);
  }

  // ---- voice messages ----------------------------------------------------------------------------------------

  /** Keeps a voice message and its place in the chat, without text yet: a post's chat, or the person's board chat. */
  async addVoice(actor: Person, input: { spaceId: string; postId?: string; chat?: BoardChatRow; file: string; mime: string; bytes: number;
    duration: number; peaks: number[] }): Promise<Voice> {
    return this.db.tx(async (db) => {
      await this.need(input.spaceId, actor, db);
      const voiceId = id("v");
      const [row] = await db.query(`insert into voices (id, space_id, post_id, chat_id, file, mime, bytes, duration, peaks, state, author, created_at)
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, 'recognising', $10, $11) returning *`,
      [voiceId, input.spaceId, input.postId ?? null, input.chat?.id ?? null, input.file, input.mime, input.bytes, input.duration, json(input.peaks),
        actorId(actor), this.now()]);
      if (input.postId !== undefined) {
        const comment = await this.comment(db, actor, await this.postRow(input.postId, db), "", true);
        await db.query("update comments set voice = $2 where id = $1", [comment.id, voiceId]);
      } else if (input.chat !== undefined) {
        await this.boardMessage(input.chat.id, input.chat.session, actorId(actor), "", [], voiceId, db);
      }
      return toVoice(row as Row);
    });
  }

  /** A voice message for someone who sees its chat: a board chat is only its person's. */
  async voice(actor: Actor, voiceId: string, db: Db = this.db): Promise<Voice> {
    const [row] = await db.query("select v.*, c.person from voices v left join board_chats c on c.id = v.chat_id where v.id = $1", [voiceId]);
    if (row === undefined) throw new ContentError("CONTENT_NOT_FOUND");
    const voice = toVoice(row);
    await this.need(voice.spaceId, actor, db);
    if (voice.chatId !== null && !(actor.kind === "person" && row.person === actor.email)) throw new ContentError("CONTENT_NOT_FOUND");
    return voice;
  }

  async voicesOf(ids: readonly (string | null)[]): Promise<Map<string, Voice>> {
    const wanted = ids.filter((item) => item !== null);
    if (wanted.length === 0) return new Map();
    return new Map((await this.db.query("select * from voices where id = any($1)", [wanted])).map(toVoice).map((voice) => [voice.id, voice]));
  }

  /** The message of a post's chat that is this voice message. */
  async voiceComment(voiceId: string): Promise<Comment | undefined> {
    const [row] = await this.db.query("select * from comments where voice = $1", [voiceId]);
    return row === undefined ? undefined : toComment(row);
  }

  /** The recognised text becomes the message's text. */
  async voiceHeard(voiceId: string, text: string): Promise<void> {
    await this.db.tx(async (db) => {
      await db.query("update voices set state = 'ready', code = null where id = $1", [voiceId]);
      for (const table of ["comments", "board_messages"]) await db.query(`update ${table} set text = $2 where voice = $1`, [voiceId, text.slice(0, 20_000)]);
    });
  }

  async voiceFailed(voiceId: string, code: string): Promise<void> {
    await this.db.query("update voices set state = 'failed', code = $2 where id = $1", [voiceId, code]);
  }

  /** Takes a failed voice message for another try: only its author's, and only one try at a time. */
  async retryVoice(actor: Person, voiceId: string): Promise<Voice> {
    const voice = await this.voice(actor, voiceId);
    if (voice.author !== actorId(actor)) throw new ContentError("CONTENT_ROLE_REQUIRED");
    const [row] = await this.db.query("update voices set state = 'recognising', code = null where id = $1 and state = 'failed' returning *", [voiceId]);
    if (row === undefined) throw new ContentError("CONTENT_CONFLICT");
    return toVoice(row);
  }

  /** Voice messages the last run left unrecognised (a restart): failed, so a person can try again. */
  async interruptVoices(): Promise<void> {
    await this.db.query("update voices set state = 'failed', code = 'CONTENT_VOICE_INTERRUPTED' where state = 'recognising'");
  }

  /** Deletes voices older than `cutoff` or whose message is gone; their text stays in the chat. Returns their stored files. */
  async staleVoices(cutoff: number): Promise<string[]> {
    const rows = await this.db.query<{ file: string }>(`delete from voices v where v.state <> 'recognising' and (v.created_at < $1
      or not exists (select 1 from comments c where c.voice = v.id) and not exists (select 1 from board_messages m where m.voice = v.id))
      returning v.file`, [cutoff]);
    return rows.map((row) => row.file);
  }

  /** A board chat by id with its current session; undefined when it is gone with its space. */
  async boardChatById(chatId: string): Promise<BoardChatRow | undefined> {
    const [row] = await this.db.query("select * from board_chats where id = $1", [chatId]);
    return row === undefined ? undefined : { id: String(row.id), spaceId: String(row.space_id), person: String(row.person), session: num(row.session) };
  }

  /** An idea by id, for deliveries to its conversation; undefined when it is gone. */
  async ideaById(ideaId: string): Promise<Idea | undefined> {
    try { return await this.ideaRow(ideaId); } catch { return undefined; }
  }

  /** The chat's current session; undefined when the chat is gone with its space. */
  async boardSession(chatId: string): Promise<number | undefined> {
    const [row] = await this.db.query<{ session: number }>("select session from board_chats where id = $1", [chatId]);
    return row === undefined ? undefined : num(row.session);
  }

  /** `/new` (FR-007): the chat's next session; earlier messages stay stored but are never shown again. */
  async newBoardSession(chatId: string): Promise<number> {
    const [row] = await this.db.query<{ session: number }>("update board_chats set session = session + 1 where id = $1 returning session", [chatId]);
    if (row === undefined) throw new ContentError("CONTENT_SPACE_UNKNOWN");
    return num(row.session);
  }

  // ---- board views -------------------------------------------------------------------------------------------

  async listPosts(spaceId: string, filter: { column?: Column | undefined; ideaId?: string | undefined } = {}): Promise<Post[]> {
    const rows = await this.db.query(`select * from posts where space_id = $1 and ($2::text is null or col = $2) and ($3::text is null or idea_id = $3)
      order by coalesce(at, updated_at)`, [spaceId, filter.column ?? null, filter.ideaId ?? null]);
    return this.withTargets(rows);
  }

  async listIdeas(spaceId: string, state: Idea["state"] | null = "open"): Promise<Idea[]> {
    const rows = await this.db.query("select * from ideas where space_id = $1 and ($2::text is null or state = $2) order by created_at desc", [spaceId, state]);
    return rows.map(toIdea);
  }

  async currentVersion(post: Post): Promise<PostVersion> {
    return this.versionRow(post.id, post.version);
  }

  async openItemsOf(post: Post): Promise<ChecklistItem[]> {
    return this.openItems(this.db, post);
  }

  async itemsOfIdea(ideaId: string): Promise<ChecklistItem[]> {
    return (await this.db.query("select * from checklist where idea_id = $1 order by position", [ideaId])).map(toItem);
  }

  async currentApprovals(post: Post): Promise<Approval[]> {
    return (await this.db.query("select * from approvals where post_id = $1 and cleared_at is null order by at", [post.id])).map(toApproval);
  }

  /** What a post waits on from this person (FR-010; mockup: drafts never wait on anyone). */
  async waitsOn(post: Post, actor: Actor, space: Space, role: Role): Promise<{ reason: WaitReason; detail?: string } | null> {
    if (actor.kind !== "person") return null;
    switch (post.column) {
      case "work": {
        const mine = (await this.openItems(this.db, post)).find((item) => item.assignee === actor.email);
        if (mine !== undefined) return { reason: "material", detail: mine.description };
        // A vertical video In work waits on its people for the video itself (spec 018).
        if (post.format === VERTICAL && (await this.currentVersion(post)).media.length === 0) return { reason: "material", detail: "немає відео" };
        return null;
      }
      case "ready":
        return this.canApprove(space, post, actor, role) ? { reason: "approval" } : null;
      case "approved":
        return this.canSchedule(space, actor, role) ? { reason: "schedule" } : null;
      case "scheduled":
        return post.publishState !== "waiting" && post.publishState !== "handed" && this.canSchedule(space, actor, role) ? { reason: "publish_by_hand" } : null;
      case "comment":
        return { reason: "first_comment" };
      default:
        return null;
    }
  }

  /** Everything waiting on this person across their spaces. */
  async waiting(actor: Actor): Promise<{ post: Post; space: Space; reason: WaitReason; detail?: string }[]> {
    const result: { post: Post; space: Space; reason: WaitReason; detail?: string }[] = [];
    for (const space of await this.spaces(actor)) {
      const role = await this.role(space.id, actor);
      if (role === null) continue;
      for (const post of await this.listPosts(space.id)) {
        const wait = await this.waitsOn(post, actor, space, role);
        if (wait !== null) result.push({ post, space, ...wait });
      }
    }
    return result;
  }

  // ---- publishing state (called by the publisher, not by people) ---------------------------------------------

  async postById(postId: string): Promise<Post | undefined> {
    const [post] = await this.withTargets(await this.db.query("select * from posts where id = $1", [postId]));
    return post;
  }

  async setTargetState(postId: string, account: string, state: TargetState, fields: { socialId?: string; code?: string | null } = {}): Promise<void> {
    await this.db.query(`update post_targets t set state = $3, social_id = coalesce($4, t.social_id), code = $5
      from posts p where p.id = t.post_id and p.col = 'scheduled' and t.post_id = $1 and t.account = $2`,
    [postId, account, state, fields.socialId ?? null, fields.code ?? null]);
  }

  /** A network `social` published, with the outcome of the first comment it was given, or null when it got none (spec 017). */
  async publishedBySocial(postId: string, account: string, url: string | null, comment: SocialOutcome["comment"] = null): Promise<void> {
    await this.db.tx(async (db) => {
      const post = await this.postRow(postId, db);
      if (post.column !== "scheduled") return;
      await this.publishedTarget(db, postId, account, url, "social", comment);
      await this.settle(db, postId);
    });
    this.hooks.noticed();
  }

  /** Notices not sent yet, oldest first; a notice's two parts keep their order by key (spec 014). */
  async unsentNotices(): Promise<{ key: string; agent: string | null; text: string }[]> {
    const rows = await this.db.query("select key, agent, text from notices where sent_at is null order by created_at, key");
    return rows.map((row) => ({ key: String(row.key), agent: (row.agent ?? null) as string | null, text: String(row.text) }));
  }

  async noticeSent(key: string): Promise<void> {
    await this.db.query("update notices set sent_at = $2 where key = $1 and sent_at is null", [key, this.now()]);
  }

  /** Networks handed to `social` and not settled yet. */
  async handedTargets(): Promise<{ postId: string; account: string; socialId: string }[]> {
    const rows = await this.db.query(`select t.post_id, t.account, t.social_id from post_targets t join posts p on p.id = t.post_id
      where p.col = 'scheduled' and t.state = 'handed' and t.social_id is not null`);
    return rows.map((row) => ({ postId: String(row.post_id), account: String(row.account), socialId: String(row.social_id) }));
  }

  async waitingPosts(): Promise<Post[]> {
    return this.withTargets(await this.db.query(`select * from posts p where col = 'scheduled'
      and exists (select 1 from post_targets t where t.post_id = p.id and t.state = 'waiting')`));
  }

  async materialsOf(ids: readonly string[]): Promise<Material[]> {
    if (ids.length === 0) return [];
    return (await this.db.query("select * from materials where id = any($1)", [[...ids]])).map(toMaterial);
  }
}
