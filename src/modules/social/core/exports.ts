import { lstat, realpath, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import type { HistoryEntry, Period, StatsEntry } from "../connectors/contract.js";
import { codeOf, reasonFor, SocialError } from "../model/reasons.js";
import type { HistorySource } from "../model/types.js";
import { within } from "./media-files.js";
import { TIMED_OUT } from "./limit.js";
import type { SocialService } from "./service.js";
import { textStart } from "./text.js";
import { SNAPSHOT_SLOTS, type ArchiveRow, type SnapshotRow } from "./store.js";
import { trackingMetadata } from "./tracking.js";

const READ_TIMEOUT_MS = 110_000;
/** The Telegram reader returns at most this many posts per call; a result this large may be cut off. */
const TRUNCATION_GUESS = 300;
const MAX_PERIOD_MS = 3660 * 86_400_000;

const iso = (ms: number): string => new Date(ms).toISOString();
const day = (ms: number): string => iso(ms).slice(0, 10);

export interface ReportFiles { path: string; markdownPath: string }

export interface HistoryReport extends ReportFiles {
  count: number;
  source: HistorySource;
  /** True when every part of the period was answered from the local archive (the network was not asked). */
  fromArchive: boolean;
  notes: string[];
}

export interface StatsReport extends ReportFiles {
  count: number;
  followers: { count: number; takenAt: string } | null;
  notes: string[];
}

export function assertPeriod(from: number, to: number): Period {
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to || to - from > MAX_PERIOD_MS) throw new SocialError("SOCIAL_PERIOD_INVALID");
  return { from, to };
}

/** Parts of `period` that no covered interval (sorted, merged) contains. */
export function uncovered(period: Period, covered: readonly Period[]): Period[] {
  const gaps: Period[] = [];
  let cursor = period.from;
  for (const interval of covered) {
    if (interval.to < cursor) continue;
    if (interval.from > period.to) break;
    if (interval.from > cursor) gaps.push({ from: cursor, to: interval.from - 1 });
    cursor = Math.max(cursor, interval.to + 1);
    if (cursor > period.to) break;
  }
  if (cursor <= period.to) gaps.push({ from: cursor, to: period.to });
  return gaps;
}

const quote = (text: string): string => text.split("\n").map((line) => `> ${line}`).join("\n");

/** History, statistics, archive and the export files written for agents (T014, T015). */
export class ExportsService {
  private readonly service: SocialService;
  constructor(service: SocialService) { this.service = service; }

  // ---- files -------------------------------------------------------------------------------------

  /** Writes `<name>.json` and `<name>.md` under `<workspace>/social/exports/` (same path safety as the preview). */
  private async write(workspace: string, name: string, data: unknown, markdown: string): Promise<ReportFiles> {
    let directory: string;
    try { directory = await this.service.safeDirectory(workspace, join(workspace, "social", "exports")); }
    catch { throw new SocialError("SOCIAL_EXPORT_PATH_DENIED"); }
    const path = join(directory, `${name}.json`);
    const markdownPath = join(directory, `${name}.md`);
    try {
      // "wx": never overwrite and never follow a link planted at the target name.
      await writeFile(path, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx", mode: 0o644 });
      await writeFile(markdownPath, markdown, { flag: "wx", mode: 0o644 });
    } catch { throw new SocialError("SOCIAL_EXPORT_WRITE_FAILED"); }
    return { path, markdownPath };
  }

  private fileName(account: string, kind: string, period: Period): string {
    return `${account}-${kind}-${day(period.from)}-${day(period.to)}-${this.service.clock()}-${randomUUID()}`;
  }

  // ---- history (FR-019) --------------------------------------------------------------------------

  async history(request: { account: string; from: number; to: number; workspace: string; refresh?: boolean }): Promise<HistoryReport> {
    const period = assertPeriod(request.from, request.to);
    const { account, connector } = this.service.usable(request.account);
    const source = connector.capabilities().history;
    if (source === "none" || connector.readHistory === undefined) throw new SocialError("SOCIAL_CAPABILITY_UNSUPPORTED");
    const store = this.service.store;
    const now = this.service.clock();
    const notes: string[] = [];
    // Network sources are remembered per period; a file source is local and cheap, so it is always read again.
    const remembered = source === "network" || source === "reader-account";
    const gaps = remembered && request.refresh !== true ? uncovered(period, store.coverage(account.id)) : [period];
    let fromArchive = true;
    if (gaps.length > 0) {
      fromArchive = false;
      const span = { from: gaps[0]!.from, to: gaps[gaps.length - 1]!.to };
      let entries: HistoryEntry[];
      try {
        const waited = await this.service.limit(connector.readHistory(span), READ_TIMEOUT_MS);
        if (waited === TIMED_OUT) throw new SocialError("SOCIAL_NETWORK_UNREACHABLE");
        entries = waited;
      } catch (error) {
        const code = codeOf(error, "SOCIAL_NETWORK_UNREACHABLE");
        if (source === "export-file" && code === "LINKEDIN_EXPORT_NOT_IMPORTED") store.clearArchive(account.id);
        throw new SocialError(code);
      }
      const rows: ArchiveRow[] = entries.map((entry) => ({ remoteId: entry.remoteId, publishedAt: entry.publishedAt, text: entry.text,
        url: entry.url ?? null, media: entry.media, source, fetchedAt: now }));
      if (source === "export-file") store.replaceArchiveRange(account.id, span.from, span.to, rows);
      else store.upsertArchive(account.id, rows);
      if (remembered) {
        if (connector.historyIsComplete?.() === false) notes.push("incomplete_history");
        else if (source === "reader-account" && entries.length >= TRUNCATION_GUESS) notes.push("possibly_truncated");
        else if (span.from <= now) store.addCoverage(account.id, span.from, Math.min(span.to, now));
      }
    }
    const rows = store.archiveBetween(account.id, period.from, period.to);
    if (rows.length === 0 && source === "export-file") throw new SocialError("SOCIAL_HISTORY_NO_DATA");
    if (rows.length === 0) notes.push("no_posts_in_period");
    if (source === "export-file") notes.push("history_from_imported_export_files");

    const posts = rows.map((row) => ({ remoteId: row.remoteId, publishedAt: iso(row.publishedAt), url: row.url, text: row.text, media: row.media,
      trackedLinks: trackingMetadata(store.postByRemote(account.id, row.remoteId)?.post) }));
    const data = { kind: "history", account: { id: account.id, network: account.network }, period: { from: iso(period.from), to: iso(period.to) },
      generatedAt: iso(now), source, fromArchive, notes, count: posts.length, posts };
    const lines = [`# History: ${account.id} (${account.network})`, "", `Period: ${iso(period.from)} to ${iso(period.to)}. Source: ${source}. Posts: ${posts.length}.`,
      ...(notes.length > 0 ? ["", `Notes: ${notes.join(", ")}.`] : []), ""];
    for (const post of posts) {
      lines.push(`## ${post.publishedAt}${post.url === null ? "" : ` ${post.url}`}`, "", post.text === "" ? "(no text)" : quote(post.text), "");
      if (post.media.length > 0) lines.push(`Media (described, not downloaded): ${post.media.map((item) => item.kind + (item.durationSeconds === undefined ? "" : ` ${item.durationSeconds}s`) + (item.bytes === undefined ? "" : ` ${item.bytes}B`)).join(", ")}`, "");
      for (const link of post.trackedLinks) lines.push(`Tracked link: ${link.url} → ${link.destination}`, "");
    }
    const files = await this.write(request.workspace, this.fileName(account.id, "history", period), data, `${lines.join("\n")}\n`);
    return { ...files, count: posts.length, source, fromArchive, notes };
  }

  // ---- statistics (FR-020, FR-021) ------------------------------------------------------------------

  async stats(request: { account: string; from: number; to: number; workspace: string }): Promise<StatsReport> {
    const period = assertPeriod(request.from, request.to);
    const { account, connector } = this.service.usable(request.account);
    const source = connector.capabilities().stats.source;
    if (source === "none" || connector.readStats === undefined) throw new SocialError("SOCIAL_CAPABILITY_UNSUPPORTED");
    const store = this.service.store;
    const now = this.service.clock();
    let entries: StatsEntry[];
    try {
      const waited = await this.service.limit(connector.readStats(period), READ_TIMEOUT_MS);
      if (waited === TIMED_OUT) throw new SocialError("SOCIAL_NETWORK_UNREACHABLE");
      entries = waited;
    } catch (error) { throw new SocialError(codeOf(error, "SOCIAL_NETWORK_UNREACHABLE")); }

    const live = source === "network" || source === "reader-account";
    const notes: string[] = [];
    if (!live) notes.push("figures_as_of_export_date");
    let followers: StatsReport["followers"] = null;
    if (connector.readAccountStats !== undefined) {
      try {
        const accountStats = await this.service.limit(connector.readAccountStats(), READ_TIMEOUT_MS);
        if (accountStats === TIMED_OUT) throw new SocialError("SOCIAL_NETWORK_UNREACHABLE");
        if (accountStats.followers !== undefined) followers = { count: accountStats.followers, takenAt: iso(accountStats.takenAt) };
      } catch (error) { notes.push(`followers_unavailable:${codeOf(error, "SOCIAL_NETWORK_UNREACHABLE")}`); }
    }
    if (followers === null) notes.push("followers_not_provided_by_network");
    const postEntries = entries;

    const archived = new Map(store.archiveBetween(account.id, period.from - 86_400_000, period.to + 86_400_000).map((row) => [row.remoteId, row]));
    const seen = new Set<string>();
    const posts: Record<string, unknown>[] = [];
    const describeSnapshots = (rows: SnapshotRow[]) => rows.map((row) => row.metrics !== null
      ? { slot: row.slot, takenAt: iso(row.takenAt), metrics: row.metrics }
      : { slot: row.slot, takenAt: iso(row.takenAt), code: row.code, cause: reasonFor(row.code ?? "").cause });
    const build = (remoteId: string, entry: StatsEntry | undefined): Record<string, unknown> => {
      const known = archived.get(remoteId);
      const mine = store.postByRemote(account.id, remoteId);
      const postNotes: string[] = [];
      let snapshots: Record<string, unknown>[] = [];
      if (live) {
        if (mine === undefined) postNotes.push("earlier_snapshots_missing");
        else {
          const rows = store.snapshots(mine.id);
          snapshots = describeSnapshots(rows);
          const have = new Set(rows.map((row) => row.slot));
          const pending = SNAPSHOT_SLOTS.filter((item) => !have.has(item.slot) && mine.updatedAt + item.offsetMs > now);
          if (pending.length > 0) postNotes.push("snapshots_pending");
          if (SNAPSHOT_SLOTS.some((item) => !have.has(item.slot) && mine.updatedAt + item.offsetMs <= now) || rows.some((row) => row.metrics === null)) postNotes.push("some_snapshots_missing");
        }
      }
      const hasFigures = entry !== undefined && Object.keys(entry.metrics).length > 0;
      if (!hasFigures) postNotes.push("figures_unavailable");
      const publishedAt = known?.publishedAt ?? mine?.updatedAt;
      return { remoteId, url: known?.url ?? mine?.url ?? null, ...(publishedAt === undefined ? {} : { publishedAt: iso(publishedAt) }),
        trackedLinks: trackingMetadata(mine?.post),
        ...(known === undefined && mine === undefined ? {} : { textStart: textStart((known?.text ?? mine?.post.text) ?? "") }),
        figures: hasFigures ? { takenAt: iso(entry.takenAt), asOf: live ? "live" : "export_date", metrics: entry.metrics } : null,
        snapshots, notes: postNotes };
    };
    for (const entry of postEntries) { seen.add(entry.remoteId); posts.push(build(entry.remoteId, entry)); }
    // Posts the module published in the period that the network gave no figures for: listed, never as zeros.
    for (const mine of store.publishedBetween(account.id, period.from, period.to)) {
      if (mine.remoteId !== null && !seen.has(mine.remoteId)) posts.push(build(mine.remoteId, undefined));
    }
    if (posts.length === 0 && followers === null) throw new SocialError("SOCIAL_STATS_NO_DATA");

    const data = { kind: "stats", account: { id: account.id, network: account.network }, period: { from: iso(period.from), to: iso(period.to) },
      generatedAt: iso(now), source, notes, followers, count: posts.length, posts };
    const lines = [`# Statistics: ${account.id} (${account.network})`, "", `Period: ${iso(period.from)} to ${iso(period.to)}. Source: ${source}. Posts: ${posts.length}.`,
      followers === null ? "Followers: not provided by the network." : `Followers: ${followers.count} (taken ${followers.takenAt}).`,
      ...(notes.length > 0 ? ["", `Notes: ${notes.join(", ")}.`] : []), ""];
    for (const post of posts) {
      const figures = post["figures"] as { takenAt: string; asOf: string; metrics: Record<string, number> } | null;
      lines.push(`## ${String(post["publishedAt"] ?? "unknown time")} ${String(post["url"] ?? post["remoteId"])}`, "");
      if (typeof post["textStart"] === "string" && post["textStart"] !== "") lines.push(quote(post["textStart"]), "");
      for (const link of post["trackedLinks"] as { url: string; destination: string }[]) lines.push(`Tracked link: ${link.url} → ${link.destination}`, "");
      lines.push(figures === null ? "Figures: not available." : `Figures (${figures.asOf}, taken ${figures.takenAt}): ${Object.entries(figures.metrics).map(([k, v]) => `${k} ${v}`).join(", ")}`);
      for (const snapshot of post["snapshots"] as { slot: string; takenAt: string; metrics?: Record<string, number>; code?: string }[]) {
        lines.push(`- +${snapshot.slot} (${snapshot.takenAt}): ${snapshot.metrics === undefined ? `missing (${snapshot.code})` : Object.entries(snapshot.metrics).map(([k, v]) => `${k} ${v}`).join(", ")}`);
      }
      const postNotes = post["notes"] as string[];
      if (postNotes.length > 0) lines.push(`Notes: ${postNotes.join(", ")}.`);
      lines.push("");
    }
    const files = await this.write(request.workspace, this.fileName(account.id, "stats", period), data, `${lines.join("\n")}\n`);
    return { ...files, count: posts.length, followers, notes };
  }

  // ---- import (FR-022) ---------------------------------------------------------------------------

  /**
   * Hands an owner-provided export file to the connector, which validates that it belongs to the account. The file must
   * lie inside the workspace (symlinks are resolved first); the owner's own laptop session may name any path.
   */
  async importFile(request: { account: string; file: string; workspace: string; anywhere: boolean }): Promise<{ imported: number }> {
    const { account, connector } = this.service.usable(request.account);
    if (connector.importExport === undefined) throw new SocialError("SOCIAL_CAPABILITY_UNSUPPORTED");
    const denied = new SocialError("SOCIAL_IMPORT_PATH_DENIED");
    let real: string;
    try {
      real = await realpath(isAbsolute(request.file) ? request.file : resolve(request.workspace, request.file));
      if (!request.anywhere && !within(await realpath(request.workspace), real)) throw denied;
      if (!(await stat(real)).isFile() || (await lstat(real)).isDirectory()) throw denied;
    } catch { throw denied; }
    let result: { imported: number };
    try { result = await connector.importExport(real); }
    catch (error) { throw new SocialError(codeOf(error, "SOCIAL_IMPORT_FAILED")); }
    // New data may fill gaps the archive believed were complete.
    this.service.store.clearCoverage(account.id);
    return { imported: result.imported };
  }
}
