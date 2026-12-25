/**
 * The part of `social`'s public API (spec 010 FR-039) this module uses. `social` is optional (`optionalRequires`):
 * these are types only and the module is never imported at runtime.
 */
export type {
  AccountInfo as SocialAccount, CheckResult as SocialCheck, PostInput as SocialPostInput, PostOutcome as SocialOutcome, SocialApi, Violation as SocialViolation,
} from "../social/api.js";

/** Fixed code of a rejection from `social`, when it has one. */
export function socialCode(caught: unknown): string | undefined {
  const code = (caught as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,95}$/.test(code) ? code : undefined;
}
