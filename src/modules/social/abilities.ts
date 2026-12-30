import { z } from "zod";
import { postInputSchema } from "./model/post.js";
import { describe, reasonFor, SocialError } from "./model/reasons.js";
import type { PostState } from "./model/types.js";
import { withActivity, type AbilityCall, type AbilityResult, type AbilitySpec, type Json } from "../core-api.js";
import { OWNER_LOCAL, textStart, type SocialService } from "./core/service.js";
import type { PostRecord } from "./core/store.js";
import { join } from "node:path";

const accountId = z.string().trim().min(1).max(32);
const postId = z.string().trim().min(1).max(40);
const at = z.string().trim().min(10).max(40);
const STATES = ["scheduled", "publishing", "published", "handed_over", "failed", "outcome_unknown", "missed", "cancelled"] as const;

const schemas = {
  social_accounts: z.object({}).strict(),
  social_preview: z.object({ account: accountId, post: postInputSchema, at: at.optional() }).strict(),
  social_schedule: z.object({ account: accountId, post: postInputSchema, at }).strict(),
  social_reschedule: z.object({ id: postId, at }).strict(),
  social_cancel: z.object({ id: postId }).strict(),
  social_posts: z.object({ id: postId.optional(), account: accountId.optional(), state: z.enum(STATES).optional(),
    limit: z.number().int().min(1).max(200).optional() }).strict(),
  social_health: z.object({ account: accountId.optional() }).strict(),
  social_export_history: z.object({ account: accountId, from: at, to: at, refresh: z.boolean().optional() }).strict(),
  social_import_export: z.object({ account: accountId, file: z.string().trim().min(1).max(1024) }).strict(),
  social_export_stats: z.object({ account: accountId, from: at, to: at }).strict(),
} as const;

/** What people see while the agent calls each ability (core `AbilitySpec.activity`). */
const LABELS: Readonly<Record<string, AbilitySpec["activity"]>> = {
  social_accounts: "Дивлюся акаунти соцмереж", social_schedule: "Ставлю пост у розклад соцмереж", social_posts: "Дивлюся заплановані пости",
  social_cancel: "Скасовую публікацію", social_reschedule: "Переношу публікацію", social_preview: "Готую прев'ю поста",
  social_health: "Перевіряю соцмережі", social_export_history: "Вивантажую історію публікацій", social_export_stats: "Вивантажую статистику",
  social_import_export: "Імпортую дані соцмереж",
};

export const abilities: readonly AbilitySpec[] = withActivity([
  { name: "social_accounts", readOnly: true, input: schemas.social_accounts,
    description: "List the social accounts you may use, with network, display name, last known state and the network's limits (text length, media, formatting)." },
  { name: "social_preview", readOnly: true, input: schemas.social_preview,
    description: "Render a post as it will look on an account's network into an HTML page in the workspace and report limit violations. Schedules and publishes nothing." },
  { name: "social_schedule", input: schemas.social_schedule,
    description: "Schedule a post on an account for a future time (ISO 8601 with time zone). The owner is notified. A repeated identical request returns the existing post." },
  { name: "social_reschedule", input: schemas.social_reschedule,
    description: "Move a scheduled or missed post to a new future time." },
  { name: "social_cancel", input: schemas.social_cancel,
    description: "Cancel a scheduled or missed post." },
  { name: "social_posts", readOnly: true, input: schemas.social_posts,
    description: "List posts of the accounts you may use, with state and outcome, or read one post by id." },
  { name: "social_health", readOnly: true, input: schemas.social_health,
    description: "Live check of accounts: state per account and capability with fixed codes, cause and fix, plus supported networks that are not configured." },
  { name: "social_export_history", readOnly: true, input: schemas.social_export_history,
    description: "Write the account's post history for a period (ISO 8601 from/to) as JSON and Markdown files under social/exports/ in the workspace; media are described, not downloaded. Repeated requests use the local archive instead of asking the network again." },
  { name: "social_import_export", input: schemas.social_import_export,
    description: "Import an export file the owner made by hand (LinkedIn data archive or analytics export, Telegram Desktop channel export) so history and statistics can use it. The file must be inside the workspace." },
  { name: "social_export_stats", readOnly: true, input: schemas.social_export_stats,
    description: "Write per-post statistics for a period, the follower count when the network gives it, and the module's own snapshots at +1h, +1d and +7d, as JSON and Markdown files under social/exports/ in the workspace." },
], LABELS);

const json = <T>(value: T): Json => JSON.parse(JSON.stringify(value)) as Json;

function error(code: string, extra = ""): AbilityResult {
  return { ok: false, code, message: `${describe(code)}${extra}` };
}

function parseTime(text: string): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(text)) return undefined;
  const value = Date.parse(text);
  return Number.isFinite(value) ? value : undefined;
}

export function summary(record: PostRecord, full = false): Json {
  const reason = record.code === null ? undefined : reasonFor(record.code);
  return json({
    id: record.id, account: record.account, network: record.network, state: record.state, at: new Date(record.dueAt).toISOString(),
    textStart: textStart(record.post.text), mediaCount: record.post.media.length, url: record.url, code: record.code,
    ...(reason === undefined ? {} : { cause: reason.cause, fix: reason.fix }), scheduledBy: record.scheduledBy,
    ...(record.comment === null ? {} : { comment: { state: record.comment.state, code: record.comment.code } }),
    ...(full ? { ...(record.post.title === undefined ? {} : { title: record.post.title }), text: record.post.text, formats: record.post.formats, links: record.post.links,
      ...(record.post.firstComment === undefined ? {} : { firstComment: record.post.firstComment }),
      media: record.post.media.map((item) => ({ kind: item.kind, mimeType: item.mimeType, bytes: item.bytes })), attempts: record.attempts } : {}),
  });
}

function fail(caught: unknown): AbilityResult {
  if (caught instanceof SocialError) {
    const extra = caught.violations.length === 0 ? ""
      : ` Violations: ${caught.violations.map((item) => `${item.code}${item.detail === undefined ? "" : ` (${item.detail})`}`).join(", ")}.`;
    return error(caught.code, extra);
  }
  return error("SOCIAL_CONNECTOR_ERROR");
}

/** Runs one ability. Permission (FR-035) is checked per account before anything else is done. */
export async function invokeAbility(service: SocialService, name: string, args: unknown, call: AbilityCall): Promise<AbilityResult> {
  const schema = (schemas as Record<string, z.ZodType>)[name];
  if (schema === undefined) return { ok: false, code: "SOCIAL_BAD_INPUT", message: describe("SOCIAL_BAD_INPUT") };
  const parsed = schema.safeParse(args);
  if (!parsed.success) return error("SOCIAL_BAD_INPUT");
  const input = parsed.data as never as Record<string, unknown>;
  const anywhere = call.agentId === OWNER_LOCAL && call.owner;
  const guard = (id: string): AbilityResult | undefined => {
    const account = service.account(id);
    if (account === undefined) return error("SOCIAL_ACCOUNT_UNKNOWN");
    return service.permitted(call.agentId, account, call.owner) ? undefined : error("SOCIAL_PERMISSION_DENIED");
  };
  const allowed = (): string[] => service.accountList().filter((account) => service.permitted(call.agentId, account, call.owner)).map((account) => account.id);

  try {
    switch (name) {
      case "social_accounts": {
        const rows = service.accountList().filter((account) => service.permitted(call.agentId, account, call.owner)).map((account) => {
          const built = service.connector(account);
          const stored = service.storedState(account.id);
          return { id: account.id, network: account.network, displayName: account.displayName, state: stored.state,
            ...(stored.code === undefined ? {} : { code: stored.code }),
            ...(built.ok ? { limits: built.connector.capabilities() } : { unavailableCode: built.code }) };
        });
        return { ok: true, accounts: json(rows) };
      }
      case "social_preview": {
        const { account, post, at: when } = input as { account: string; post: z.output<typeof postInputSchema>; at?: string };
        const denied = guard(account);
        if (denied) return denied;
        const time = when === undefined ? undefined : parseTime(when);
        if (when !== undefined && time === undefined) return error("SOCIAL_TIME_INVALID");
        const result = await service.preview(account, post, call.workspace, anywhere, join(call.workspace, "social", "previews"),
          time === undefined ? {} : { at: time });
        return { ok: true, path: result.path, valid: result.valid, violations: json(result.violations), limits: json(result.limits), warnings: result.warnings };
      }
      case "social_schedule": {
        const { account, post, at: when } = input as { account: string; post: z.output<typeof postInputSchema>; at: string };
        const denied = guard(account);
        if (denied) return denied;
        const time = parseTime(when);
        if (time === undefined) return error("SOCIAL_TIME_INVALID");
        const outcome = await service.schedule({ account, post, at: time, by: call.agentId, scope: call.scope, workspace: call.workspace, anywhere });
        return { ok: true, post: summary(outcome.post), duplicate: outcome.duplicate, warnings: outcome.warnings,
          message: outcome.duplicate ? "The same post is already scheduled for this time; nothing new was created." : "Scheduled; the owner notification is queued for delivery." };
      }
      case "social_reschedule": {
        const { id, at: when } = input as { id: string; at: string };
        const record = service.get(id);
        if (record === undefined) return error("SOCIAL_POST_NOT_FOUND");
        const denied = guard(record.account);
        if (denied) return denied;
        const time = parseTime(when);
        if (time === undefined) return error("SOCIAL_TIME_INVALID");
        return { ok: true, post: summary(await service.reschedule(id, time)) };
      }
      case "social_cancel": {
        const { id } = input as { id: string };
        const record = service.get(id);
        if (record === undefined) return error("SOCIAL_POST_NOT_FOUND");
        const denied = guard(record.account);
        if (denied) return denied;
        return { ok: true, post: summary(await service.cancel(id)) };
      }
      case "social_posts": {
        const { id, account, state, limit } = input as { id?: string; account?: string; state?: PostState; limit?: number };
        if (id !== undefined) {
          const record = service.get(id);
          if (record === undefined) return error("SOCIAL_POST_NOT_FOUND");
          const denied = guard(record.account);
          if (denied) return denied;
          return { ok: true, posts: [summary(record, true)] };
        }
        if (account !== undefined) { const denied = guard(account); if (denied) return denied; }
        const records = service.list({ accounts: account === undefined ? allowed() : [account], ...(state === undefined ? {} : { state }), limit: limit ?? 50 });
        return { ok: true, posts: records.map((record) => summary(record)) };
      }
      case "social_health": {
        const { account } = input as { account?: string };
        if (account !== undefined) { const denied = guard(account); if (denied) return denied; }
        const accounts = await service.runHealth({ accounts: account === undefined ? allowed() : [account], notify: false });
        return { ok: true, accounts: json(accounts), notConfigured: json(service.unconfiguredNetworks().map((network) => ({
          network, setup: `Setup steps for "${network}" are in the module instructions (section Setup); the owner runs the setup command on his computer.` }))) };
      }
      case "social_export_history": {
        const { account, from, to, refresh } = input as { account: string; from: string; to: string; refresh?: boolean };
        const denied = guard(account);
        if (denied) return denied;
        const start = parseTime(from);
        const end = parseTime(to);
        if (start === undefined || end === undefined) return error("SOCIAL_PERIOD_INVALID");
        const report = await service.exports.history({ account, from: start, to: end, workspace: call.workspace, ...(refresh === undefined ? {} : { refresh }) });
        return { ok: true, path: report.path, markdownPath: report.markdownPath, count: report.count, source: report.source, fromArchive: report.fromArchive, notes: report.notes };
      }
      case "social_export_stats": {
        const { account, from, to } = input as { account: string; from: string; to: string };
        const denied = guard(account);
        if (denied) return denied;
        const start = parseTime(from);
        const end = parseTime(to);
        if (start === undefined || end === undefined) return error("SOCIAL_PERIOD_INVALID");
        const report = await service.exports.stats({ account, from: start, to: end, workspace: call.workspace });
        return { ok: true, path: report.path, markdownPath: report.markdownPath, count: report.count, followers: json(report.followers), notes: report.notes };
      }
      case "social_import_export": {
        const { account, file } = input as { account: string; file: string };
        const denied = guard(account);
        if (denied) return denied;
        const result = await service.exports.importFile({ account, file, workspace: call.workspace, anywhere });
        return { ok: true, imported: result.imported };
      }
      default: return error("SOCIAL_BAD_INPUT");
    }
  } catch (caught) {
    return fail(caught);
  }
}
