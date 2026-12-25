import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import type { Scope } from "../../core-api.js";
import type { Capability, CapabilityHealth, CommentState, HealthState, Post, PostState } from "../model/types.js";

export interface PostRecord {
  id: string;
  idem: string;
  account: string;
  network: string;
  state: PostState;
  dueAt: number;
  createdAt: number;
  updatedAt: number;
  /** Agent id, `owner-local`, or `module:<id>`. */
  scheduledBy: string;
  scope: Scope | null;
  post: Post;
  remoteId: string | null;
  url: string | null;
  /** Fixed code of the failure / unknown outcome / missed state. */
  code: string | null;
  attempts: number;
  /** Bumped on every change of the planned time; part of notice dedup keys. */
  revision: number;
  /** Original caller content, before tracked-link rewriting, used for reschedule deduplication. */
  originalPost?: Post;
  /** The first comment once the post is out (spec 017); null while none was attempted. */
  comment: { state: CommentState; id: string | null; code: string | null } | null;
}

export interface NoticeRow {
  key: string;
  text: string;
  scope: Scope | null;
  sentOwner: boolean;
  sentChat: boolean;
  createdAt: number;
}

export interface HealthRow extends CapabilityHealth {
  account: string;
  capability: Capability;
  updatedAt: number;
  /** Code already announced to the owner; null when nothing is pending or the problem was resolved. */
  notifiedCode: string | null;
  expiresAt: number | null;
}

interface PostRow {
  id: string; idem: string; account: string; network: string; state: PostState; due_at: number; created_at: number;
  updated_at: number; scheduled_by: string; scope_json: string | null; post_json: string; remote_id: string | null;
  url: string | null; code: string | null; attempts: number; revision: number; original_post_json: string | null;
  comment_state: CommentState | null; comment_id: string | null; comment_code: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS posts (
  id TEXT PRIMARY KEY,
  idem TEXT NOT NULL,
  account TEXT NOT NULL,
  network TEXT NOT NULL,
  state TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  scheduled_by TEXT NOT NULL,
  scope_json TEXT,
  post_json TEXT NOT NULL,
  remote_id TEXT,
  url TEXT,
  code TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS posts_idem_live ON posts(idem) WHERE state <> 'cancelled';
CREATE INDEX IF NOT EXISTS posts_account ON posts(account, due_at);
CREATE TABLE IF NOT EXISTS notices (
  key TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  scope_json TEXT,
  sent_owner INTEGER NOT NULL DEFAULT 0,
  sent_chat INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS health (
  account TEXT NOT NULL,
  capability TEXT NOT NULL,
  state TEXT NOT NULL,
  code TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  notified_code TEXT,
  expires_at INTEGER,
  PRIMARY KEY (account, capability)
);
CREATE TABLE IF NOT EXISTS archive (
  account TEXT NOT NULL,
  remote_id TEXT NOT NULL,
  published_at INTEGER NOT NULL,
  text TEXT NOT NULL,
  url TEXT,
  media_json TEXT NOT NULL,
  source TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (account, remote_id)
);
CREATE INDEX IF NOT EXISTS archive_time ON archive(account, published_at);
CREATE TABLE IF NOT EXISTS archive_coverage (
  account TEXT NOT NULL,
  from_ms INTEGER NOT NULL,
  to_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS archive_coverage_account ON archive_coverage(account);
CREATE TABLE IF NOT EXISTS metrics_snapshots (
  post_id TEXT NOT NULL,
  slot TEXT NOT NULL,
  taken_at INTEGER NOT NULL,
  metrics_json TEXT,
  code TEXT,
  PRIMARY KEY (post_id, slot)
);
CREATE TABLE IF NOT EXISTS renewals (
  account TEXT PRIMARY KEY,
  code TEXT,
  updated_at INTEGER NOT NULL,
  notified_code TEXT
);
`;

export interface ArchiveRow {
  remoteId: string;
  publishedAt: number;
  text: string;
  url: string | null;
  media: { kind: string; durationSeconds?: number; bytes?: number }[];
  source: string;
  fetchedAt: number;
}
export type SnapshotSlot = "1h" | "1d" | "7d";
export const SNAPSHOT_SLOTS: readonly { slot: SnapshotSlot; offsetMs: number }[] = [
  { slot: "1h", offsetMs: 3_600_000 }, { slot: "1d", offsetMs: 86_400_000 }, { slot: "7d", offsetMs: 7 * 86_400_000 },
];

export interface SnapshotRow { postId: string; slot: SnapshotSlot; takenAt: number; metrics: Record<string, number> | null; code: string | null }
export interface RenewalRow { account: string; code: string | null; updatedAt: number; notifiedCode: string | null }

/** SQLite store of posts and health under the module's data path. Media paths are kept relative to it. */
export class SocialStore {
  private readonly db: Database.Database;
  private readonly dataPath: string;

  constructor(dataPath: string) {
    this.dataPath = dataPath;
    mkdirSync(dataPath, { recursive: true, mode: 0o700 });
    this.db = new Database(join(dataPath, "social.sqlite"));
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = FULL");
    this.db.exec(SCHEMA);
    const columns = this.db.prepare("PRAGMA table_info(posts)").all() as { name: string }[];
    if (!columns.some((column) => column.name === "revision")) this.db.exec("ALTER TABLE posts ADD COLUMN revision INTEGER NOT NULL DEFAULT 0");
    if (!columns.some((column) => column.name === "original_post_json")) this.db.exec("ALTER TABLE posts ADD COLUMN original_post_json TEXT");
    for (const column of ["comment_state", "comment_id", "comment_code"]) {
      if (!columns.some((existing) => existing.name === column)) this.db.exec(`ALTER TABLE posts ADD COLUMN ${column} TEXT`);
    }
  }

  close(): void { this.db.close(); }

  private toRelative(post: Post): Post {
    return { ...post, media: post.media.map((item) => isAbsolute(item.path) && item.path.startsWith(this.dataPath)
      ? { ...item, path: relative(this.dataPath, item.path) } : item) };
  }

  private toAbsolute(post: Post): Post {
    return { ...post, media: post.media.map((item) => isAbsolute(item.path) ? item : { ...item, path: join(this.dataPath, item.path) }) };
  }

  private record(row: PostRow): PostRecord {
    return {
      id: row.id, idem: row.idem, account: row.account, network: row.network, state: row.state, dueAt: row.due_at,
      createdAt: row.created_at, updatedAt: row.updated_at, scheduledBy: row.scheduled_by,
      scope: row.scope_json === null ? null : JSON.parse(row.scope_json) as Scope,
      post: this.toAbsolute(JSON.parse(row.post_json) as Post), remoteId: row.remote_id, url: row.url, code: row.code,
      attempts: row.attempts, revision: row.revision,
      ...(row.original_post_json === null ? {} : { originalPost: JSON.parse(row.original_post_json) as Post }),
      comment: row.comment_state === null ? null : { state: row.comment_state, id: row.comment_id, code: row.comment_code },
    };
  }

  /** Inserts a scheduled post; throws on a live duplicate idempotency key. */
  insert(record: PostRecord): void {
    this.db.prepare(`INSERT INTO posts (id, idem, account, network, state, due_at, created_at, updated_at, scheduled_by,
      scope_json, post_json, remote_id, url, code, attempts, revision, original_post_json) VALUES (@id, @idem, @account, @network, @state, @dueAt,
      @createdAt, @updatedAt, @scheduledBy, @scope, @post, @remoteId, @url, @code, @attempts, @revision, @originalPost)`).run({
      ...record, scope: record.scope === null ? null : JSON.stringify(record.scope), post: JSON.stringify(this.toRelative(record.post)),
      originalPost: record.originalPost === undefined ? null : JSON.stringify(record.originalPost),
    });
  }

  get(id: string): PostRecord | undefined {
    const row = this.db.prepare("SELECT * FROM posts WHERE id = ?").get(id) as PostRow | undefined;
    return row === undefined ? undefined : this.record(row);
  }

  findLiveByIdem(idem: string): PostRecord | undefined {
    const row = this.db.prepare("SELECT * FROM posts WHERE idem = ? AND state <> 'cancelled'").get(idem) as PostRow | undefined;
    return row === undefined ? undefined : this.record(row);
  }

  list(filter: { accounts?: readonly string[]; state?: PostState; limit: number }): PostRecord[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.accounts !== undefined) {
      if (filter.accounts.length === 0) return [];
      where.push(`account IN (${filter.accounts.map(() => "?").join(",")})`);
      params.push(...filter.accounts);
    }
    if (filter.state !== undefined) { where.push("state = ?"); params.push(filter.state); }
    const sql = `SELECT * FROM posts ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY due_at DESC, id LIMIT ?`;
    return (this.db.prepare(sql).all(...params, filter.limit) as PostRow[]).map((row) => this.record(row));
  }

  byState(state: PostState): PostRecord[] {
    return (this.db.prepare("SELECT * FROM posts WHERE state = ? ORDER BY due_at").all(state) as PostRow[]).map((row) => this.record(row));
  }

  /**
   * Atomic transition: applies only when the row is currently in one of `from`; returns whether it did.
   * This is the single guard against double handling (a second caller sees `false`).
   */
  transition(id: string, from: readonly PostState[], to: PostState, now: number,
    fields: { code?: string | null; remoteId?: string | null; url?: string | null; dueAt?: number; idem?: string; attempt?: boolean;
      /** Applies only while the row still has this planned time (a reschedule in between wins). */
      expectDueAt?: number; bumpRevision?: boolean } = {}): boolean {
    const sets = ["state = @to", "updated_at = @now"];
    const params: Record<string, unknown> = { id, to, now };
    if (fields.code !== undefined) { sets.push("code = @code"); params["code"] = fields.code; }
    if (fields.remoteId !== undefined) { sets.push("remote_id = @remoteId"); params["remoteId"] = fields.remoteId; }
    if (fields.url !== undefined) { sets.push("url = @url"); params["url"] = fields.url; }
    if (fields.dueAt !== undefined) { sets.push("due_at = @dueAt"); params["dueAt"] = fields.dueAt; }
    if (fields.idem !== undefined) { sets.push("idem = @idem"); params["idem"] = fields.idem; }
    if (fields.attempt === true) sets.push("attempts = attempts + 1");
    if (fields.bumpRevision === true) sets.push("revision = revision + 1");
    let guard = "";
    if (fields.expectDueAt !== undefined) { guard = " AND due_at = @expectDueAt"; params["expectDueAt"] = fields.expectDueAt; }
    const placeholders = from.map((_, index) => `@from${index}`).join(",");
    from.forEach((state, index) => { params[`from${index}`] = state; });
    return this.db.prepare(`UPDATE posts SET ${sets.join(", ")} WHERE id = @id AND state IN (${placeholders})${guard}`).run(params).changes === 1;
  }

  /**
   * Moves a published post's first comment from `from` (null: not attempted) to `to`; returns whether it did. Like
   * `transition`, the single guard against sending a comment twice.
   */
  commentTransition(id: string, from: CommentState | null, to: CommentState, now: number, fields: { id?: string; code?: string | null } = {}): boolean {
    const guard = from === null ? "comment_state IS NULL" : "comment_state = @from";
    return this.db.prepare(`UPDATE posts SET comment_state = @to, comment_id = coalesce(@commentId, comment_id), comment_code = @code,
      updated_at = @now WHERE id = @id AND state = 'published' AND ${guard}`)
      .run({ id, from, to, now, commentId: fields.id ?? null, code: fields.code ?? null }).changes === 1;
  }

  /** Published posts with a first comment that was never attempted (a stop between the post and its comment). */
  unattemptedComments(): PostRecord[] {
    return (this.db.prepare("SELECT * FROM posts WHERE state = 'published' AND comment_state IS NULL AND json_extract(post_json, '$.firstComment') IS NOT NULL")
      .all() as PostRow[]).map((row) => this.record(row));
  }

  byCommentState(state: CommentState): PostRecord[] {
    return (this.db.prepare("SELECT * FROM posts WHERE comment_state = ? ORDER BY due_at").all(state) as PostRow[]).map((row) => this.record(row));
  }

  /** Inserts a notice once (the key is the identity); returns false when it already exists. */
  addNotice(notice: { key: string; text: string; scope: Scope | null; createdAt: number }): boolean {
    return this.db.prepare(`INSERT OR IGNORE INTO notices (key, text, scope_json, sent_owner, sent_chat, created_at)
      VALUES (?, ?, ?, 0, ?, ?)`).run(notice.key, notice.text, notice.scope === null ? null : JSON.stringify(notice.scope),
      notice.scope === null ? 1 : 0, notice.createdAt).changes === 1;
  }

  pendingNotices(): NoticeRow[] {
    return (this.db.prepare("SELECT * FROM notices WHERE sent_owner = 0 OR sent_chat = 0 ORDER BY created_at, key").all() as {
      key: string; text: string; scope_json: string | null; sent_owner: number; sent_chat: number; created_at: number }[])
      .map((row) => ({ key: row.key, text: row.text, scope: row.scope_json === null ? null : JSON.parse(row.scope_json) as Scope,
        sentOwner: row.sent_owner === 1, sentChat: row.sent_chat === 1, createdAt: row.created_at }));
  }

  getNotice(key: string): NoticeRow | undefined { return this.pendingNotices().find((notice) => notice.key === key); }

  markNotice(key: string, part: "owner" | "chat"): void {
    this.db.prepare(`UPDATE notices SET ${part === "owner" ? "sent_owner" : "sent_chat"} = 1 WHERE key = ?`).run(key);
  }

  pruneNotices(before: number): void {
    this.db.prepare("DELETE FROM notices WHERE sent_owner = 1 AND sent_chat = 1 AND created_at < ?").run(before);
  }

  healthRows(account?: string): HealthRow[] {
    const rows = (account === undefined
      ? this.db.prepare("SELECT * FROM health ORDER BY account, capability").all()
      : this.db.prepare("SELECT * FROM health WHERE account = ? ORDER BY capability").all(account)) as {
      account: string; capability: Capability; state: HealthState; code: string; updated_at: number;
      notified_code: string | null; expires_at: number | null }[];
    return rows.map((row) => ({ account: row.account, capability: row.capability, state: row.state, code: row.code,
      updatedAt: row.updated_at, notifiedCode: row.notified_code, expiresAt: row.expires_at }));
  }

  putHealth(row: HealthRow): void {
    this.db.prepare(`INSERT INTO health (account, capability, state, code, updated_at, notified_code, expires_at)
      VALUES (@account, @capability, @state, @code, @updatedAt, @notifiedCode, @expiresAt)
      ON CONFLICT(account, capability) DO UPDATE SET state = @state, code = @code, updated_at = @updatedAt,
      notified_code = @notifiedCode, expires_at = @expiresAt`).run(row);
  }

  // ---- archive (FR-019) -------------------------------------------------------------------------

  upsertArchive(account: string, rows: readonly ArchiveRow[]): void {
    const statement = this.db.prepare(`INSERT INTO archive (account, remote_id, published_at, text, url, media_json, source, fetched_at)
      VALUES (@account, @remoteId, @publishedAt, @text, @url, @media, @source, @fetchedAt)
      ON CONFLICT(account, remote_id) DO UPDATE SET published_at = @publishedAt, text = @text, url = @url, media_json = @media,
      source = @source, fetched_at = @fetchedAt`);
    this.db.transaction(() => {
      for (const row of rows) statement.run({ account, remoteId: row.remoteId, publishedAt: row.publishedAt, text: row.text, url: row.url,
        media: JSON.stringify(row.media), source: row.source, fetchedAt: row.fetchedAt });
    })();
  }

  replaceArchiveRange(account: string, from: number, to: number, rows: readonly ArchiveRow[]): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM archive WHERE account = ? AND published_at >= ? AND published_at <= ?").run(account, from, to);
      this.upsertArchive(account, rows);
    })();
  }

  clearArchive(account: string): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM archive WHERE account = ?").run(account);
      this.clearCoverage(account);
    })();
  }

  archiveBetween(account: string, from: number, to: number): ArchiveRow[] {
    return (this.db.prepare("SELECT * FROM archive WHERE account = ? AND published_at >= ? AND published_at <= ? ORDER BY published_at, remote_id")
      .all(account, from, to) as { remote_id: string; published_at: number; text: string; url: string | null; media_json: string; source: string; fetched_at: number }[])
      .map((row) => ({ remoteId: row.remote_id, publishedAt: row.published_at, text: row.text, url: row.url,
        media: JSON.parse(row.media_json) as ArchiveRow["media"], source: row.source, fetchedAt: row.fetched_at }));
  }

  /** Periods already read from the network for an account, merged and sorted. */
  coverage(account: string): { from: number; to: number }[] {
    const rows = this.db.prepare("SELECT from_ms, to_ms FROM archive_coverage WHERE account = ? ORDER BY from_ms").all(account) as { from_ms: number; to_ms: number }[];
    const merged: { from: number; to: number }[] = [];
    for (const row of rows) {
      const last = merged[merged.length - 1];
      if (last !== undefined && row.from_ms <= last.to + 1) last.to = Math.max(last.to, row.to_ms);
      else merged.push({ from: row.from_ms, to: row.to_ms });
    }
    return merged;
  }

  addCoverage(account: string, from: number, to: number): void {
    this.db.prepare("INSERT INTO archive_coverage (account, from_ms, to_ms) VALUES (?, ?, ?)").run(account, from, to);
  }

  clearCoverage(account: string): void { this.db.prepare("DELETE FROM archive_coverage WHERE account = ?").run(account); }

  // ---- metrics snapshots (FR-021) ----------------------------------------------------------------

  putSnapshot(row: SnapshotRow): void {
    this.db.prepare(`INSERT INTO metrics_snapshots (post_id, slot, taken_at, metrics_json, code) VALUES (@postId, @slot, @takenAt, @metrics, @code)
      ON CONFLICT(post_id, slot) DO UPDATE SET taken_at = @takenAt, metrics_json = @metrics, code = @code`)
      .run({ postId: row.postId, slot: row.slot, takenAt: row.takenAt, metrics: row.metrics === null ? null : JSON.stringify(row.metrics), code: row.code });
  }

  snapshots(postId: string): SnapshotRow[] {
    return (this.db.prepare("SELECT * FROM metrics_snapshots WHERE post_id = ? ORDER BY taken_at, slot").all(postId) as
      { post_id: string; slot: SnapshotSlot; taken_at: number; metrics_json: string | null; code: string | null }[])
      .map((row) => ({ postId: row.post_id, slot: row.slot, takenAt: row.taken_at,
        metrics: row.metrics_json === null ? null : JSON.parse(row.metrics_json) as Record<string, number>, code: row.code }));
  }

  /** Published posts of an account within a period (by the time the module published them). */
  publishedBetween(account: string, from: number, to: number): PostRecord[] {
    return (this.db.prepare("SELECT * FROM posts WHERE account = ? AND state = 'published' AND remote_id IS NOT NULL AND updated_at >= ? AND updated_at <= ? ORDER BY updated_at")
      .all(account, from, to) as PostRow[]).map((row) => this.record(row));
  }

  /** The post the module published that has this id on the network, if any. */
  postByRemote(account: string, remoteId: string): PostRecord | undefined {
    const row = this.db.prepare("SELECT * FROM posts WHERE account = ? AND remote_id = ? AND state = 'published'").get(account, remoteId) as PostRow | undefined;
    return row === undefined ? undefined : this.record(row);
  }

  // ---- renewal state -----------------------------------------------------------------------------

  renewal(account: string): RenewalRow | undefined {
    const row = this.db.prepare("SELECT * FROM renewals WHERE account = ?").get(account) as { account: string; code: string | null; updated_at: number; notified_code: string | null } | undefined;
    return row === undefined ? undefined : { account: row.account, code: row.code, updatedAt: row.updated_at, notifiedCode: row.notified_code };
  }

  putRenewal(row: RenewalRow): void {
    this.db.prepare(`INSERT INTO renewals (account, code, updated_at, notified_code) VALUES (@account, @code, @updatedAt, @notifiedCode)
      ON CONFLICT(account) DO UPDATE SET code = @code, updated_at = @updatedAt, notified_code = @notifiedCode`).run(row);
  }

  deleteHealthExcept(accounts: readonly string[]): void {
    const rows = this.healthRows();
    for (const row of rows) if (!accounts.includes(row.account)) {
      this.db.prepare("DELETE FROM health WHERE account = ?").run(row.account);
    }
  }
}
