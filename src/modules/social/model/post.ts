import { z } from "zod";
const span = { start: z.number().int().min(0), end: z.number().int().min(1) };

/** Post as given by a caller: media are files (absolute, or relative to the caller's workspace). */
export const postInputSchema = z.object({
  /** Required by networks that declare `title` (YouTube), refused by the others; blank is none. */
  title: z.string().max(1_000).optional(),
  text: z.string().max(100_000).default(""),
  formats: z.array(z.object({ ...span, type: z.enum(["bold", "italic", "underline", "strike", "code", "spoiler"]) }).strict()).max(1_000).default([]),
  links: z.array(z.object({ ...span, url: z.string().max(2_000) }).strict()).max(200).default([]),
  media: z.array(z.object({
    kind: z.enum(["photo", "video"]),
    path: z.string().trim().min(1).max(2_000),
    alt: z.string().max(1_000).optional(),
    durationSeconds: z.number().positive().max(86_400).optional(),
  }).strict()).max(20).default([]),
  /** Published by the module right after the post, on networks that declare `firstComment` (spec 017); blank is none. */
  firstComment: z.string().max(10_000).optional(),
}).strict();

/** Parsed (defaults applied). */
export type PostInput = z.output<typeof postInputSchema>;
