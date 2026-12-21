import { readFile, stat } from "node:fs/promises";
import type { HistoryEntry, StatsEntry } from "../contract.js";
import { SocialError } from "../../model/reasons.js";
import { parseCsv } from "./csv.js";
import { emptyData, type ExportData, type ExportStore } from "./store.js";
import { isXlsx, readSheets } from "./xlsx.js";
import { looksLikeZip, openZip, ZipError, type ZipArchive } from "./zip.js";

const MAX_FILE_BYTES = 2 * 1024 ** 3;
const MAX_ENTRY_BYTES = 100 * 1024 * 1024;
const POST_ID = /^urn:li:(share|ugcPost|activity):(\d+)$/;

const fail = (code: string): never => { throw new SocialError(code); };

export const numericId = (text: string): string | undefined => POST_ID.exec(text)?.[2];
const postUrn = (text: string): string | undefined => {
  const raw = text.trim();
  if (POST_ID.test(raw)) return raw;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || !["www.linkedin.com", "linkedin.com"].includes(url.hostname) || url.username || url.password || url.port) return undefined;
    const match = /^\/feed\/update\/(urn:li:(?:share|ugcPost|activity):\d+)\/?$/.exec(decodeURIComponent(url.pathname));
    if (match !== null) return match[1];
    const activity = /^\/posts\/[^/]+-activity-(\d+)(?:-[^/]*)?\/?$/.exec(url.pathname);
    return activity === null ? undefined : `urn:li:activity:${activity[1]}`;
  } catch { return undefined; }
};
const norm = (s: string): string => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
const snake = (s: string): string => norm(s).replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_+|_+$/g, "");

function basenameEntry(zip: ZipArchive, base: string): string | undefined {
  const found = zip.names().filter((n) => !n.startsWith("__MACOSX/") && n.split("/").pop()?.toLowerCase() === base.toLowerCase());
  return found.length === 1 ? found[0] : undefined;
}

/** Date column of Shares.csv ("YYYY-MM-DD HH:MM:SS", UTC; unverified against a real file, see RESEARCH.md). */
function parseShareDate(value: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?Z?$/.exec(value.trim());
  if (m === null) return undefined;
  const parts = [Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0)] as const;
  const result = Date.UTC(...parts);
  const date = new Date(result);
  return [date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()]
    .every((part, i) => part === parts[i]) ? result : undefined;
}

async function checkAccount(zip: ZipArchive, displayName: string): Promise<void> {
  const profile = basenameEntry(zip, "Profile.csv");
  if (profile === undefined) return fail("LINKEDIN_EXPORT_ACCOUNT_MISMATCH");
  const rows = parseCsv((await zip.read(profile, MAX_ENTRY_BYTES)).toString("utf8"));
  const header = (rows[0] ?? []).map(norm);
  const first = header.indexOf("first name"); const last = header.indexOf("last name");
  const data = rows[1];
  if (first < 0 || last < 0 || data === undefined || rows.length !== 2 || data.length !== header.length) return fail("LINKEDIN_EXPORT_WRONG_TYPE");
  const name = norm(displayName);
  const f = norm(data[first] ?? ""); const l = norm(data[last] ?? "");
  if (f === "" || l === "" || name !== `${f} ${l}`) fail("LINKEDIN_EXPORT_ACCOUNT_MISMATCH");
}

export function parseShares(csv: string): HistoryEntry[] {
  const rows = parseCsv(csv);
  const header = (rows[0] ?? []).map((h) => norm(h));
  const col = (name: string): number => header.indexOf(name);
  const date = col("date"); const link = col("sharelink"); const text = col("sharecommentary");
  if (date < 0 || link < 0 || text < 0) return fail("LINKEDIN_EXPORT_WRONG_TYPE");
  const media = col("mediaurl"); const shared = col("sharedurl");
  const out: HistoryEntry[] = [];
  for (const row of rows.slice(1)) {
    const urn = postUrn(row[link] ?? "");
    const at = parseShareDate(row[date] ?? "");
    if (urn === undefined || at === undefined || row.length !== header.length) return fail("LINKEDIN_EXPORT_WRONG_TYPE");
    const hasMedia = media >= 0 && (row[media] ?? "").trim() !== "";
    const hasLink = shared >= 0 && (row[shared] ?? "").trim() !== "";
    out.push({
      remoteId: urn, publishedAt: at, text: row[text] ?? "", url: `https://www.linkedin.com/feed/update/${urn}/`,
      media: hasMedia ? [{ kind: "media" }] : hasLink ? [{ kind: "link" }] : [],
    });
  }
  return out;
}

interface Parsed { posts: HistoryEntry[]; stats: { id: string; metrics: Record<string, number>; publishedAt?: number }[] }

function excelDate(value: string | number | undefined): number | undefined {
  if (typeof value === "number") return value > 20_000 && value < 100_000 ? Math.round((value - 25_569) * 86_400_000) : undefined;
  if (typeof value === "string") { const t = Date.parse(value); return Number.isNaN(t) ? undefined : t; }
  return undefined;
}

function analyticsRows(sheets: { rows: (string | number | undefined)[][] }[]): Parsed["stats"] {
  const merged = new Map<string, { id: string; metrics: Record<string, number>; publishedAt?: number }>();
  for (const sheet of sheets) {
    const headerAt = sheet.rows.slice(0, 25).findIndex((row) => row.some((c) => typeof c === "string" && /url|link/i.test(c)));
    if (headerAt < 0) continue;
    const header = sheet.rows[headerAt]!.map((c) => (typeof c === "string" ? c : ""));
    const urlCol = header.findIndex((c) => /url|link/i.test(c));
    const dateCol = header.findIndex((c) => /date/i.test(c));
    const metricCols = header.map((c, i) => ({ i, key: snake(c) })).filter((c) => c.i !== urlCol && c.i !== dateCol && c.key !== "");
    for (const row of sheet.rows.slice(headerAt + 1)) {
      const urn = typeof row[urlCol] === "string" ? postUrn(row[urlCol] as string) : undefined;
      if (row.every((v) => v === undefined || v === "")) continue;
      if (urn === undefined) return fail("LINKEDIN_EXPORT_WRONG_TYPE");
      const metrics: Record<string, number> = {};
      for (const { i, key } of metricCols) {
        const v = row[i];
        const number = typeof v === "string" && /^\d+(?:\.\d+)?$/.test(v.trim()) ? Number(v) : v;
        if (typeof number === "number" && Number.isFinite(number) && number >= 0) metrics[key] = number;
      }
      if (Object.keys(metrics).length === 0) return fail("LINKEDIN_EXPORT_WRONG_TYPE");
      const when = excelDate(row[dateCol]);
      const prev = merged.get(urn);
      merged.set(urn, { id: urn, metrics: { ...(prev?.metrics ?? {}), ...metrics }, ...(when !== undefined ? { publishedAt: when } : prev?.publishedAt !== undefined ? { publishedAt: prev.publishedAt } : {}) });
    }
  }
  if (merged.size === 0) fail("LINKEDIN_EXPORT_WRONG_TYPE");
  return [...merged.values()];
}

export async function parseAnalytics(zip: ZipArchive): Promise<Parsed["stats"]> {
  return analyticsRows(await readSheets(zip));
}

const imports = new WeakMap<ExportStore, Promise<unknown>>();
export async function importExportFile(file: string, displayName: string, store: ExportStore, now: () => number, trustedExportSha256: readonly string[] = []): Promise<{ imported: number }> {
  const previous = imports.get(store) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => importFile(file, displayName, store, now, trustedExportSha256));
  imports.set(store, next);
  try { return await next; } finally { if (imports.get(store) === next) imports.delete(store); }
}

/**
 * Imports one hand-made export file: either the LinkedIn data archive (ZIP with Shares.csv and Profile.csv, history) or the
 * post analytics export (XLSX, statistics as of the file date). Validates type and account; on any problem nothing is stored.
 * New data is merged into what is already stored and written once at the end.
 */
async function importFile(file: string, displayName: string, store: ExportStore, now: () => number, trustedExportSha256: readonly string[]): Promise<{ imported: number }> {
  let zip: ZipArchive | undefined;
  try {
    let info;
    try { info = await stat(file); } catch { return fail("LINKEDIN_EXPORT_UNREADABLE"); }
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return fail("LINKEDIN_EXPORT_UNREADABLE");
    let isZip: boolean;
    try { isZip = await looksLikeZip(file); } catch { return fail("LINKEDIN_EXPORT_UNREADABLE"); }
    let csv: string | undefined;
    if (!isZip) {
      if (!file.toLowerCase().endsWith(".csv") || info.size > MAX_ENTRY_BYTES) return fail("LINKEDIN_EXPORT_WRONG_TYPE");
      csv = await readFile(file, "utf8");
    } else {
      try { zip = await openZip(file); } catch { return fail("LINKEDIN_EXPORT_UNREADABLE"); }
    }

    let existing: ExportData;
    try { existing = await store.load(); } catch { return fail("LINKEDIN_EXPORT_STORE_FAILED"); }
    const next: ExportData = structuredClone(existing ?? emptyData());
    let imported = 0;

    const shares = zip === undefined ? undefined : basenameEntry(zip, "Shares.csv");
    const known = Object.keys(trustedData(next, trustedExportSha256).posts);
    const byNumber = new Map(known.map((id) => [numericId(id) ?? id, id]));
    if (shares !== undefined && zip !== undefined) {
      const sourceArchiveSha256 = await zip.sha256();
      if (!trustedExportSha256.includes(sourceArchiveSha256)) return fail("LINKEDIN_EXPORT_UNTRUSTED");
      await checkAccount(zip, displayName);
      for (const entry of parseShares((await zip.read(shares, MAX_ENTRY_BYTES)).toString("utf8"))) {
        next.posts[entry.remoteId] = { ...entry, sourceArchiveSha256, media: entry.media.map((m) => ({ kind: m.kind })) };
        imported += 1;
      }
    } else if (csv !== undefined && parseCsv(csv)[0]?.some((h) => norm(h) === "sharelink")) {
      if (known.length === 0) return fail("LINKEDIN_EXPORT_HISTORY_REQUIRED");
      const posts = parseShares(csv);
      if (!posts.every((p) => byNumber.has(numericId(p.remoteId) ?? p.remoteId))) return fail("LINKEDIN_EXPORT_ACCOUNT_MISMATCH");
      for (const post of posts) {
        const remoteId = byNumber.get(numericId(post.remoteId) ?? post.remoteId)!;
        next.posts[remoteId] = { ...next.posts[remoteId]!, ...post, remoteId };
        imported += 1;
      }
    } else if (csv !== undefined || (zip !== undefined && isXlsx(zip.names()))) {
      if (known.length === 0) return fail("LINKEDIN_EXPORT_HISTORY_REQUIRED");
      const stats = csv !== undefined ? analyticsRows([{ rows: parseCsv(csv) }]) : await parseAnalytics(zip!);
      if (!stats.every((s) => byNumber.has(numericId(s.id) ?? s.id))) return fail("LINKEDIN_EXPORT_ACCOUNT_MISMATCH");
      const takenAt = Math.min(now(), Math.floor(info.mtimeMs));
      for (const s of stats) {
        const remoteId = byNumber.get(numericId(s.id) ?? s.id) ?? s.id;
        const publishedAt = next.posts[remoteId]?.publishedAt ?? s.publishedAt;
        next.stats = next.stats.filter((e) => !(e.remoteId === remoteId && e.takenAt === takenAt));
        next.stats.push({ remoteId, takenAt, ...(publishedAt === undefined ? {} : { publishedAt }), metrics: s.metrics });
        imported += 1;
      }
    } else return fail("LINKEDIN_EXPORT_WRONG_TYPE");

    await zip?.assertUnchanged();
    try { await store.save(next); } catch { return fail("LINKEDIN_EXPORT_STORE_FAILED"); }
    return { imported };
  } catch (error) {
    if (error instanceof SocialError) throw error;
    if (error instanceof ZipError) throw new SocialError("LINKEDIN_EXPORT_UNREADABLE");
    throw new SocialError("LINKEDIN_EXPORT_UNREADABLE");
  } finally {
    await zip?.close().catch(() => undefined);
  }
}

export function trustedData(data: ExportData, hashes: readonly string[]): ExportData {
  const trusted = new Set(hashes);
  const posts = Object.fromEntries(Object.entries(data.posts).filter(([, post]) => post.sourceArchiveSha256 !== undefined && trusted.has(post.sourceArchiveSha256)));
  return { ...data, posts, stats: data.stats.filter((entry) => Object.hasOwn(posts, entry.remoteId)) };
}

export function historyFrom(data: ExportData, from: number, to: number): HistoryEntry[] {
  return Object.values(data.posts).filter((p) => p.publishedAt >= from && p.publishedAt <= to)
    .sort((a, b) => a.publishedAt - b.publishedAt)
    .map((p) => ({ remoteId: p.remoteId, publishedAt: p.publishedAt, text: p.text, ...(p.url === undefined ? {} : { url: p.url }), media: p.media }));
}

export function statsFrom(data: ExportData, from: number, to: number): StatsEntry[] {
  return data.stats.filter((s) => { const t = s.publishedAt ?? s.takenAt; return t >= from && t <= to; })
    .map((s) => ({ remoteId: s.remoteId, takenAt: s.takenAt, metrics: s.metrics }));
}
