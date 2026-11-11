import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isQuietHours, type CoreOffer, type DiagnosticSink, type ModuleReason } from "../core-api.js";
import { failureFamily, sameFailure, writeJsonFile, type WorkspaceRecord } from "./state.js";

/**
 * Owner notices (research R12): ledger `<dataPath>/notices.json` (data-model.md). Immediate codes are sent at once,
 * delayed ones only after the same code persisted `failureNoticeMs`; one recovery notice after a notified failure;
 * an unmerged conflict copy once; a held-back file once per content hash. Non-urgent notices wait out quiet hours.
 * A notice `notifyOwner` refuses stays due and is retried on the next evaluation.
 */

export const WAITING_FOR_RUN = "GIT_SYNC_WAITING_FOR_RUN";
const OK = "ok";

/** Sent as soon as seen: settings, key, folder and configuration problems, and a rewritten history. */
const IMMEDIATE = new Set([
  "GIT_SYNC_WORKSPACE_UNKNOWN", "GIT_SYNC_REPOSITORY_INVALID", "GIT_SYNC_BRANCH_INVALID", "GIT_SYNC_KEY_MISSING",
  "GIT_SYNC_KEY_UNREADABLE", "GIT_SYNC_KEY_PERMISSIONS", "GIT_SYNC_KEY_INSIDE_WORKSPACE", "GIT_SYNC_FOLDER_MISSING",
  "GIT_SYNC_FOLDER_NOT_REPOSITORY", "GIT_SYNC_CONFIG_MISMATCH", "GIT_SYNC_REPOSITORY_CONFIG_UNSAFE", "GIT_SYNC_HISTORY_REWRITTEN",
  "GIT_SYNC_STASH_CONFLICT", "GIT_SYNC_SECRET_IN_HISTORY", "GIT_SYNC_REPOSITORY_STATE_UNEXPECTED", "GIT_SYNC_REBASE_STUCK",
  "GIT_SYNC_PATH_OUTSIDE_WORKSPACE", "GIT_SYNC_KNOWN_HOSTS_INVALID",
]);
export const isImmediate = (code: string) => IMMEDIATE.has(code);

export interface NoticeEntry { notified: string; failingSince?: number; copies: string[]; heldBack: Record<string, string> }
export interface NoticeLedger { version: 1; workspaces: Record<string, NoticeEntry> }

/** What notices need of one configured workspace. */
export interface WorkspaceView { id: string; name: string; record: WorkspaceRecord | undefined }

export interface NoticesOptions {
  path: string;
  notify: CoreOffer["notifyOwner"];
  quietHours: CoreOffer["quietHours"];
  failureNoticeMs: number;
  reasons: Readonly<Record<string, ModuleReason>>;
  diagnostics: DiagnosticSink;
  now?: () => number;
}

export interface Notices {
  /** One serialized pass over the given workspaces; resolves once the ledger is saved. */
  evaluate(views: readonly WorkspaceView[]): Promise<void>;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export async function readLedger(path: string): Promise<NoticeLedger> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!isObject(value) || value.version !== 1 || !isObject(value.workspaces)) return { version: 1, workspaces: {} };
    const workspaces: Record<string, NoticeEntry> = {};
    for (const [id, raw] of Object.entries(value.workspaces)) {
      if (!isObject(raw) || typeof raw.notified !== "string") continue;
      const heldBack: Record<string, string> = {};
      if (isObject(raw.heldBack)) for (const [path, hash] of Object.entries(raw.heldBack)) if (typeof hash === "string") heldBack[path] = hash;
      workspaces[id] = {
        notified: raw.notified,
        ...(typeof raw.failingSince === "number" ? { failingSince: raw.failingSince } : {}),
        copies: Array.isArray(raw.copies) ? raw.copies.filter((copy): copy is string => typeof copy === "string") : [],
        heldBack,
      };
    }
    return { version: 1, workspaces };
  } catch { return { version: 1, workspaces: {} }; }
}

/** Core quiet hours (start-inclusive, end-exclusive, in the configured time zone). */
export function isQuiet(at: number, quietHours: CoreOffer["quietHours"]): boolean {
  return isQuietHours(at, quietHours);
}

const label = (view: WorkspaceView) => `Workspace «${view.name}» (${view.id})`;
/** A file name as shown to the owner: quoted, control and bidi characters replaced (a name cannot forge lines). */
export const shownName = (path: string) => `«${path.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "?")}»`;
const hashOf = (values: readonly string[]) => createHash("sha256").update(values.join("\0")).digest("hex").slice(0, 16);

/** Fixed Ukrainian texts: workspace, cause and fix; file and copy names, never content. */
export const noticeTexts = {
  failure(view: WorkspaceView, code: string, reason: ModuleReason | undefined, paused: boolean, files: readonly string[] = []): string {
    const lines = [`${label(view)}: синхронізацію з репозиторієм ${paused ? "поставлено на паузу" : "порушено"}.`];
    lines.push(`Причина: ${reason?.cause ?? `код ${code}.`}`);
    if (files.length > 0) lines.push(`Файли: ${files.slice(0, 20).map(shownName).join(", ")}${files.length > 20 ? ` і ще ${files.length - 20}` : ""}.`);
    if (reason?.fix) lines.push(`Що зробити: ${reason.fix.replaceAll("<workspace>", view.id)}`);
    return lines.join("\n");
  },
  recovered: (view: WorkspaceView) => `${label(view)}: синхронізація з репозиторієм знову працює.`,
  unmerged(view: WorkspaceView, copies: readonly { file: string; copy: string; agent: string | undefined }[]): string {
    const lines = copies.flatMap(({ file, copy, agent }) => [
      `${label(view)}: ${agent ? `зміну агента ${agent}` : "локальну зміну"} у ${shownName(file)} не вдалося автоматично звести зі свіжішою зміною в репозиторії.`,
      `У файлі — версія з репозиторію; ${agent ? "версія агента" : "локальна версія"} — у ${shownName(copy)} поруч.`,
    ]);
    lines.push(`Що зробити: попросіть агента звести ${copies.length > 1 ? "кожну пару" : "їх"} і видалити копію, або зробіть це самі на GitHub.`);
    return lines.join("\n");
  },
  heldBack: (view: WorkspaceView, paths: readonly string[]) => [
    `${label(view)}: ${paths.length > 1 ? "файли, схожі на секрети, не надіслано" : "файл, схожий на секрет, не надіслано"} в репозиторій: ${paths.map(shownName).join(", ")}.`,
    "Вони лишаються лише на сервері. Що зробити: приберіть секрет із файлу (тоді він синхронізується) або перенесіть файл за межі workspace.",
  ].join("\n"),
};

/** The failure code a workspace shows for notices, with the time it started; undefined while in step or syncing. */
export function failureOf(record: WorkspaceRecord | undefined, now: number, failureNoticeMs: number):
{ code: string; since: number; paused: boolean } | "ok" | undefined {
  if (!record) return undefined;
  if (record.state === "failing" || record.state === "paused") return { code: record.code, since: record.since, paused: record.state === "paused" };
  if (record.waitingSince !== undefined && now - record.waitingSince >= failureNoticeMs) {
    return { code: WAITING_FOR_RUN, since: record.waitingSince, paused: false };
  }
  return record.state === "in-step" ? OK : undefined;
}

export function createNotices(options: NoticesOptions): Notices {
  const now = options.now ?? Date.now;
  let ledger: Promise<NoticeLedger> | undefined;
  let chain: Promise<void> = Promise.resolve();

  const send = (text: string, key: string): boolean => {
    let sent = false;
    try { sent = options.notify(text, key); } catch { sent = false; }
    if (sent) options.diagnostics.record("GIT_SYNC_NOTICE_SENT");
    return sent;
  };

  async function pass(views: readonly WorkspaceView[]): Promise<void> {
    const current = await (ledger ??= readLedger(options.path));
    const at = now();
    const quiet = isQuiet(at, options.quietHours);
    let changed = false;
    for (const view of views) {
      const entry: NoticeEntry = current.workspaces[view.id] ?? { notified: OK, copies: [], heldBack: {} };
      if (!current.workspaces[view.id]) { current.workspaces[view.id] = entry; changed = true; }
      const record = view.record;

      const failure = failureOf(record, at, options.failureNoticeMs);
      if (failure === OK) {
        if (entry.notified !== OK && !quiet && send(noticeTexts.recovered(view), `git-sync:${view.id}:ok:${record?.since ?? at}`)) {
          entry.notified = OK;
          delete entry.failingSince;
          changed = true;
        }
      } else if (failure && (entry.notified === OK || !sameFailure(entry.notified, failure.code))) {
        // Alternating network codes are one failure (C8/SC-005): same `since`, one notice, one ledger entry.
        const reason = options.reasons[failure.code];
        const due = isImmediate(failure.code) || at - failure.since >= options.failureNoticeMs;
        if (due && (!quiet || reason?.urgent === true) &&
          send(noticeTexts.failure(view, failure.code, reason, failure.paused, record?.blocked ?? []),
            `git-sync:${view.id}:${failureFamily(failure.code)}:${failure.since}`)) {
          entry.notified = failure.code;
          entry.failingSince = failure.since;
          changed = true;
        }
      }

      // Unmerged copies (merge fallback): once per copy.
      const fallback = (record?.conflicts ?? []).filter((conflict) => conflict.state === "fallback");
      const open = new Set((record?.conflicts ?? []).map((conflict) => conflict.copy));
      const keptCopies = entry.copies.filter((copy) => open.has(copy));
      if (keptCopies.length !== entry.copies.length) { entry.copies = keptCopies; changed = true; }
      const newCopies = fallback.filter((conflict) => !entry.copies.includes(conflict.copy));
      if (newCopies.length > 0 && !quiet) {
        const runs = record?.recentRuns ?? [];
        const items = newCopies.map((conflict) => ({ file: conflict.file, copy: conflict.copy,
          agent: runs.find((run) => run.runId === conflict.runId)?.agentName ?? conflict.agentId }));
        if (send(noticeTexts.unmerged(view, items), `git-sync:${view.id}:copies:${hashOf(newCopies.map((conflict) => conflict.copy))}`)) {
          entry.copies.push(...newCopies.map((conflict) => conflict.copy));
          changed = true;
        }
      }

      // Held-back secret-looking files: once per (path, content hash).
      const held = (record?.heldBack ?? []).filter((item): item is { path: string; hash: string } => item.hash !== undefined);
      for (const path of Object.keys(entry.heldBack)) {
        if (!held.some((item) => item.path === path)) { delete entry.heldBack[path]; changed = true; }
      }
      const fresh = held.filter((item) => entry.heldBack[item.path] !== item.hash);
      if (fresh.length > 0 && !quiet &&
        send(noticeTexts.heldBack(view, fresh.map((item) => item.path)), `git-sync:${view.id}:held:${hashOf(fresh.map((item) => `${item.path}:${item.hash}`))}`)) {
        for (const item of fresh) entry.heldBack[item.path] = item.hash;
        changed = true;
      }
    }
    if (changed) {
      try { await writeJsonFile(options.path, current); } catch { options.diagnostics.record("GIT_SYNC_NOTICES_WRITE_FAILED"); }
    }
  }

  return {
    evaluate(views) {
      chain = chain.then(() => pass(views)).catch(() => { options.diagnostics.record("GIT_SYNC_NOTICES_FAILED"); });
      return chain;
    },
  };
}
