import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { z } from "zod";
import type { KnownAccount } from "./types.js";
import { SetupError } from "./types.js";

export interface LocateInput {
  secretsFlag?: string | undefined;
  configFlag?: string | undefined;
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
}

export interface Located {
  secretsPath: string;
  source: "flag" | "env" | "config";
  accounts: KnownAccount[];
  mediaStore?: { endpoint?: string; bucket?: string };
}

const configShape = z.object({
  secretsPath: z.string().min(1).optional(),
  modules: z.object({
    social: z.object({
      settings: z.object({
        accounts: z.array(z.object({ id: z.string(), network: z.string(), displayName: z.string().optional() }).passthrough()).optional(),
        mediaStore: z.object({ options: z.object({ endpoint: z.string().optional(), bucket: z.string().optional() }).passthrough().optional() }).passthrough().optional(),
      }).passthrough().optional(),
    }).passthrough().optional(),
  }).passthrough().optional(),
}).passthrough();

async function readConfig(configPath: string): Promise<z.infer<typeof configShape>> {
  let text: string;
  try { text = await readFile(configPath, "utf8"); } catch { throw new SetupError("Не вдалося прочитати файл налаштувань Densemble (--config)."); }
  try {
    const parsed = configShape.safeParse(JSON.parse(text));
    if (parsed.success) return parsed.data;
  } catch { /* fall through */ }
  throw new SetupError("Файл налаштувань Densemble (--config) має неочікуваний формат.");
}

/**
 * Precedence of the secrets file location (first match wins):
 * 1. `--secrets <path>`; 2. env `DENSEMBLE_SECRETS`; 3. `secretsPath` of the Densemble `config.local.json` given by `--config`
 * (relative paths resolve against that file's folder, like the host does).
 * When `--config` is given it is also read for the accounts and the media store defaults, whichever way the secrets file was found.
 */
export async function locate(input: LocateInput): Promise<Located> {
  const config = input.configFlag === undefined ? undefined : await readConfig(resolve(input.cwd, input.configFlag));
  const settings = config?.modules?.social?.settings;
  const extras = {
    accounts: (settings?.accounts ?? []).map((a): KnownAccount => ({ id: a.id, network: a.network, ...(a.displayName === undefined ? {} : { displayName: a.displayName }) })),
    ...(settings?.mediaStore?.options === undefined ? {} : {
      mediaStore: {
        ...(settings.mediaStore.options.endpoint === undefined ? {} : { endpoint: settings.mediaStore.options.endpoint }),
        ...(settings.mediaStore.options.bucket === undefined ? {} : { bucket: settings.mediaStore.options.bucket }),
      },
    }),
  };
  const fromEnv = input.env["DENSEMBLE_SECRETS"];
  if (input.secretsFlag !== undefined && input.secretsFlag !== "") return { secretsPath: resolve(input.cwd, input.secretsFlag), source: "flag", ...extras };
  if (fromEnv !== undefined && fromEnv !== "") return { secretsPath: resolve(input.cwd, fromEnv), source: "env", ...extras };
  if (config?.secretsPath !== undefined) {
    return { secretsPath: resolve(dirname(resolve(input.cwd, input.configFlag as string)), config.secretsPath), source: "config", ...extras };
  }
  throw new SetupError("Не знайдено файл секретів. Вкажіть --secrets <шлях до secrets.local.json>, змінну DENSEMBLE_SECRETS або --config <config.local.json>.");
}

export type GitCheck = (file: string) => Promise<"ignored" | "not-ignored" | "not-in-git">;

/** `git check-ignore -q`: 0 ignored, 1 inside a work tree but not ignored, anything else (128, no git) means not in a repository. */
export const gitCheckIgnore: GitCheck = (file) => new Promise((done) => {
  execFile("git", ["check-ignore", "-q", "--", basename(file)], { cwd: dirname(file), timeout: 5_000 }, (error) => {
    if (error === null) return done("ignored");
    const code = (error as { code?: unknown }).code;
    done(code === 1 ? "not-ignored" : "not-in-git");
  });
});
