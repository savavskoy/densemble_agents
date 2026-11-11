import { createHash } from "node:crypto";
import { join } from "node:path";
import type { CoreOffer, DiagnosticSink, Scope } from "../core-api.js";
import type { ConflictRecord } from "./state.js";

/**
 * Step 11 (research R8): the agent whose change conflicted is asked, in the chat of its run, to merge its conflict
 * copy; done = the copy is gone (read from Git and the folder, never from the reply). A refused wake, records without
 * a chat, two unsuccessful attempts or 30 min without a merge → `fallback` (one owner notice, notices.ts).
 */

export const MERGE_TIMEOUT_MS = 30 * 60_000;
export const MAX_MERGE_ATTEMPTS = 2;

/**
 * A path that can be quoted into the wake note as data: no control, format (bidi) or line/paragraph separator
 * characters. Anything else gets the owner fallback instead of a wake.
 */
export function safeNotePath(path: string): boolean {
  return !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(path);
}

/** A path as a JSON string literal: quoted, with `"` and `\` escaped, so it reads as one file name, never as text. */
const quote = (path: string) => JSON.stringify(path);

/** The fixed English wake note (the core adds `[Densemble module git-sync] `). Paths are absolute and quoted. */
export function wakeNote(items: readonly { file: string; copy: string }[]): string {
  const ask = "and tell the user in one or two sentences what you merged.";
  if (items.length === 1) {
    const file = quote(items[0]!.file);
    const copy = quote(items[0]!.copy);
    return `Your change to ${file} conflicted with a newer change in the repository. ${file} now holds the repository's version; ` +
      `your version is in ${copy}. Update ${file} so it keeps both changes, delete ${copy}, ${ask}`;
  }
  return "Your changes to these files conflicted with newer changes in the repository. Each file now holds the repository's " +
    `version; your version is in the copy next to it:\n${items.map(({ file, copy }) => `- ${quote(file)} → ${quote(copy)}`).join("\n")}\n` +
    `Update each file so it keeps both changes, delete its copy, ${ask}`;
}

export interface MergeInput {
  workspace: string;
  root: string;
  /** Open records after the cycle (including `newConflicts`). */
  conflicts: readonly ConflictRecord[];
  /** Copies created by this cycle. */
  newCopies: ReadonlySet<string>;
  /** Runs that ended (for this root) since the previous step 11; `startedAt` is when each asked for the root. */
  endedRuns: readonly { scope: Scope; startedAt: number; endedAt: number }[];
  /** The copy is still in `HEAD` or in the folder. */
  exists(copy: string): Promise<boolean>;
  wake: CoreOffer["wakeRunChat"];
  diagnostics: DiagnosticSink;
  now: number;
}

const sameScope = (a: Scope, b: Scope) => a.ownerId === b.ownerId && a.botId === b.botId && a.chatId === b.chatId && a.topicId === b.topicId;
const scopeKey = (scope: Scope) => JSON.stringify([scope.ownerId, scope.botId, scope.chatId, scope.topicId]);

/** Returns the records to keep. */
export async function mergeStep(input: MergeInput): Promise<ConflictRecord[]> {
  const meta = { workspace: input.workspace };
  const previous = input.conflicts.filter((record) => !input.newCopies.has(record.copy));
  const records: ConflictRecord[] = [];
  for (const record of input.conflicts) {
    if (await input.exists(record.copy)) records.push({ ...record });
    else input.diagnostics.record("GIT_SYNC_MERGED", meta);
  }
  const fallback = (record: ConflictRecord) => {
    record.state = "fallback";
    delete record.woken;
    input.diagnostics.record("GIT_SYNC_CONFLICT_UNMERGED", meta);
  };

  for (const record of records) {
    if (record.state !== "waiting-agent") continue;
    if (input.newCopies.has(record.copy)) {
      // A re-conflict of the same file is one more attempt.
      const earlier = previous.filter((other) => other.file === record.file);
      if (earlier.length > 0) record.attempts = Math.max(...earlier.map((other) => other.attempts)) + 1;
      if (record.attempts >= MAX_MERGE_ATTEMPTS) fallback(record);
      continue;
    }
    if (record.woken === undefined || !record.scope) continue;
    const scope = record.scope;
    // Only a run of that chat started after the wake can be the merge run (C7).
    if (input.endedRuns.some((run) => sameScope(run.scope, scope) && run.startedAt > record.woken!)) {
      // The merge run ended with the copy still there.
      record.attempts += 1;
      if (record.attempts >= MAX_MERGE_ATTEMPTS) fallback(record);
      else delete record.woken;
    } else if (input.now - record.woken >= MERGE_TIMEOUT_MS) fallback(record);
  }

  // One wake per chat at a time: a chat with a wake still pending gets no second one until it is answered.
  const pending = new Set(records.filter((record) => record.state === "waiting-agent" && record.woken !== undefined && record.scope)
    .map((record) => scopeKey(record.scope!)));
  const groups = new Map<string, ConflictRecord[]>();
  for (const record of records) {
    if (record.state !== "waiting-agent" || record.woken !== undefined) continue;
    if (!record.scope || !safeNotePath(record.file) || !safeNotePath(record.copy)) { fallback(record); continue; }
    const key = scopeKey(record.scope);
    if (pending.has(key)) continue;
    groups.set(key, [...groups.get(key) ?? [], record]);
  }
  for (const group of groups.values()) {
    const items = group.map((record) => ({ file: join(input.root, record.file), copy: join(input.root, record.copy) }));
    const hash = createHash("sha256").update(group.map((record) => `${record.copy}:${record.attempts}`).join("\0")).digest("hex").slice(0, 16);
    let woken = false;
    try { woken = await input.wake(group[0]!.scope!, input.root, wakeNote(items), `git-sync:${input.workspace}:${hash}`); }
    catch { woken = false; }
    if (woken) {
      for (const record of group) record.woken = input.now;
      input.diagnostics.record("GIT_SYNC_MERGE_REQUESTED", { ...meta, count: group.length });
    } else for (const record of group) fallback(record);
  }
  return records;
}
