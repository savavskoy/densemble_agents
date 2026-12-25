import type { CheckResult } from "./core/service.js";
import type { PostInput } from "./model/post.js";
import type { CommentState, PostState, Violation } from "./model/types.js";

export type { CheckResult, PostInput };

/**
 * Adapter surface for Densemble Analytics (spec 011): a short, tracked link tied to a post.
 * The analytics module adapter is optional and is not implemented by `social`.
 * Looked up as `ctx.optional("analytics")`; when it is absent or has no `shorten`, links go out unchanged and the
 * schedule and preview results carry the warning `links_not_tracked`.
 */
export interface TrackedLinks {
  /** Returns the tracked replacement of `url` for post `postId` (an http or https URL). Rejects on failure. */
  shorten(url: string, postId: string): Promise<string>;
}

export interface PostOutcome {
  id: string;
  account: string;
  network: string;
  state: PostState;
  /** Epoch ms of the planned time. */
  at: number;
  /** Link on the network, once published. */
  url: string | null;
  /** Fixed code of a failure, unknown outcome or missed post. */
  code: string | null;
  scheduledBy: string;
  /**
   * The post's first comment (spec 017): null when `social` was given none; `pending` until the post is out and the
   * comment is attempted.
   */
  comment: { state: CommentState | "pending"; code: string | null } | null;
}

export interface AccountInfo {
  id: string;
  network: string;
  displayName: string;
  /** Agents that may use the account (FR-035). */
  permittedAgents: readonly string[];
  /** The network adds a post's first comment itself (spec 017); otherwise `check` refuses `firstComment`. */
  firstComment: boolean;
}

/**
 * Public API of `social` for other Densemble modules (D7, FR-008, FR-039). A caller is an enabled module, so no
 * per-agent permission applies; `by` names it. Post media paths are absolute or relative to `workspace`.
 */
export interface SocialApi {
  /** Network-agnostic limits check; never schedules or publishes. Rejects with a fixed `code` (e.g. SOCIAL_ACCOUNT_UNKNOWN). */
  check(account: string, post: PostInput, options: { workspace: string }): Promise<CheckResult>;
  /**
   * Writes a self-contained HTML preview page under `directory` and returns its path with the check result.
   * `directory` (absolute or relative to `workspace`) must lie inside the workspace and contain no symlink
   * (else `SOCIAL_PREVIEW_PATH_DENIED`); `name` is reduced to a safe file name.
   */
  preview(account: string, post: PostInput, options: { workspace: string; directory: string; name?: string; at?: number }):
  Promise<CheckResult & { path: string; warnings: string[] }>;
  /** Schedules for `at` (epoch ms). A repeated identical request returns the existing post with `duplicate: true`. */
  schedule(request: { account: string; post: PostInput; at: number; by: string; workspace: string }):
  Promise<{ id: string; state: PostState; duplicate: boolean; warnings: string[] }>;
  /** Configured accounts (no secrets, no network options), for modules that offer them to the owner (e.g. content). */
  accounts(): AccountInfo[];
  /** Posts and their outcomes, newest first. */
  outcomes(filter?: { account?: string; ids?: readonly string[]; state?: PostState; limit?: number }): PostOutcome[];
}

export type { Violation };
