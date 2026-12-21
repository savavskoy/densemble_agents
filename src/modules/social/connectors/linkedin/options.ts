import { z } from "zod";

export const archiveSha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

export const linkedinAccountOptionsSchema = z.object({
  trustedExportSha256: z.array(archiveSha256Schema).default([]),
});
