import { z } from "zod";
import { ACCOUNT_ID, NETWORK_ID } from "./model/types.js";

const agentId = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);

export const accountSchema = z.object({
  id: z.string().regex(ACCOUNT_ID),
  network: z.string().regex(NETWORK_ID),
  displayName: z.string().trim().min(1).max(80),
  /** Persona ids allowed to use the account; the owner's own laptop sessions are always allowed. */
  permittedAgents: z.array(agentId).max(50).default([]),
  /** Network-specific, non-secret options (for example Telegram `channel`). Never put secrets here. */
  options: z.record(z.string(), z.unknown()).default({}),
}).strict();

export const mediaStoreSchema = z.object({
  kind: z.string().regex(NETWORK_ID),
  /** Kind-specific options, validated by that kind's factory. Never put secrets here (use the secrets file). */
  options: z.record(z.string(), z.unknown()).default({}),
}).strict();

function validTimeZone(zone: string): boolean {
  try { new Intl.DateTimeFormat("en", { timeZone: zone }); return true; } catch { return false; }
}

export const socialSettingsSchema = z.object({
  accounts: z.array(accountSchema).max(50).default([]),
  mediaStore: mediaStoreSchema.optional(),
  health: z.object({
    /** Cadence of the periodic account check. */
    checkIntervalMinutes: z.number().int().min(5).max(7 * 24 * 60).default(360),
    /** Warn this many days before an access expires. */
    expiryWarningDays: z.number().int().min(1).max(60).default(7),
  }).strict().default({ checkIntervalMinutes: 360, expiryWarningDays: 7 }),
  /** IANA zone used to show times in notices to the owner. */
  timeZone: z.string().refine(validTimeZone).default("UTC"),
}).strict().superRefine((value, ctx) => {
  const seen = new Set<string>();
  value.accounts.forEach((account, index) => {
    if (seen.has(account.id)) ctx.addIssue({ code: "custom", path: ["accounts", index, "id"], message: "duplicate" });
    seen.add(account.id);
  });
});

export type SocialSettings = z.output<typeof socialSettingsSchema>;
