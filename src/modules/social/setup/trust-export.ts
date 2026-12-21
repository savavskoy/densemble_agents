import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createHash } from "node:crypto";
import { extname, resolve } from "node:path";
import { z } from "zod";
import { atomicWrite, withFileLock } from "./secrets-file.js";
import { requireAccountId, SetupError } from "./types.js";
import type { Output, Prompt } from "./types.js";

const MAX_ZIP_BYTES = 2 * 1024 ** 3;
const MAX_CONFIG_BYTES = 1024 * 1024;
const accountSchema = z.object({
  id: z.string(), network: z.string(), displayName: z.string(),
  options: z.object({ trustedExportSha256: z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(1000).optional() }).passthrough().optional(),
}).passthrough();
const configSchema = z.object({
  modules: z.object({
    social: z.object({
      settings: z.object({ accounts: z.array(z.unknown()) }).passthrough(),
    }).passthrough(),
  }).passthrough(),
}).passthrough();

async function readStable(path: string, limit: number, consume: (chunk: Buffer) => void): Promise<void> {
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.size > limit) throw new Error("not a bounded regular file");
      let total = 0;
      for await (const chunk of handle.createReadStream({ autoClose: false })) {
        total += chunk.length;
        if (total > limit) throw new Error("file exceeds limit");
        consume(chunk as Buffer);
      }
      const after = await handle.stat();
      if (total !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error("file changed");
    } finally { await handle.close(); }
  } catch {
    throw new SetupError("Не вдалося безпечно прочитати файл: потрібен звичайний незмінний файл, не symlink; ZIP до 2 GiB, конфігурація до 1 MiB.");
  }
}

async function readConfig(path: string): Promise<string> {
  const chunks: Buffer[] = [];
  await readStable(path, MAX_CONFIG_BYTES, (chunk) => { chunks.push(chunk); });
  return Buffer.concat(chunks).toString("utf8");
}

async function zipHash(path: string): Promise<string> {
  if (extname(path).toLowerCase() !== ".zip") throw new SetupError("Виберіть оригінальний LinkedIn ZIP-архів, не CSV/XLSX.");
  const hash = createHash("sha256");
  let header: Buffer = Buffer.alloc(0);
  await readStable(path, MAX_ZIP_BYTES, (chunk) => {
    if (header.length < 4) header = Buffer.concat([header, chunk.subarray(0, 4 - header.length)]);
    hash.update(chunk);
  });
  if (header.length < 4 || header.readUInt32LE(0) !== 0x04034b50) throw new SetupError("Файл не має заголовка ZIP-архіву.");
  return hash.digest("hex");
}

/** Explicit owner attestation, not automatic identity inference from an untrusted export's name. */
export async function trustExport(input: {
  accountId?: string; file?: string; config?: string; cwd: string; prompt: Prompt; out: Output;
}): Promise<void> {
  const id = requireAccountId(input.accountId);
  if (!input.config || !input.file) throw new SetupError("trust-export потребує --config <config.local.json> і --file <архів.zip>.");
  const configPath = resolve(input.cwd, input.config);
  const file = resolve(input.cwd, input.file);
  const original = await readConfig(configPath);
  let decoded: unknown;
  try { decoded = JSON.parse(original); } catch { throw new SetupError("Конфігурація не є JSON; нічого не змінено."); }
  const parsed = configSchema.safeParse(decoded);
  if (!parsed.success) throw new SetupError("У конфігурації немає modules.social.settings.accounts.");
  const accounts = parsed.data.modules.social.settings.accounts;
  const matching = accounts.flatMap((account, index) =>
    typeof account === "object" && account !== null && "id" in account && account.id === id ? [index] : []);
  if (matching.length !== 1) throw new SetupError("Account id не знайдено або він дублюється в конфігурації; нічого не змінено.");
  const index = matching[0]!;
  const result = accountSchema.safeParse(accounts[index]);
  if (!result.success) throw new SetupError("Неправильні налаштування вибраного облікового запису; нічого не змінено.");
  const account = result.data;
  if (account.network !== "linkedin") throw new SetupError("trust-export дозволений лише для LinkedIn; вибраний account належить іншій мережі.");
  const hash = await zipHash(file);
  input.out.line("Ім'я в Profile.csv не доводить власника: у різних людей можуть бути однакові імена.");
  input.out.line(`Обліковий запис: ${JSON.stringify({ id: account.id, network: account.network, displayName: account.displayName })}`);
  input.out.line(`Файл: ${JSON.stringify(file)}\nSHA-256: ${hash}`);
  const answer = await input.prompt(`Підтверджуєте, що особисто завантажили цей ZIP саме з цього LinkedIn-профілю? Введіть ${id} для підтвердження (Enter: відмова):`);
  if (answer.trim() !== id) { input.out.line("Не підтверджено. Нічого не змінено."); return; }
  await withFileLock(configPath, async () => {
    if (await readConfig(configPath) !== original) throw new SetupError("Конфігурація змінилася під час підтвердження; повторіть команду. Нічого не змінено.");
    if (await zipHash(file) !== hash) throw new SetupError("ZIP змінився під час підтвердження; повторіть команду. Нічого не змінено.");
    const trusted = account.options?.trustedExportSha256 ?? [];
    if (trusted.includes(hash)) return;
    if (trusted.length >= 1000) throw new SetupError("Досягнуто межі 1000 довірених ZIP для цього account; видаліть застарілі відбитки вручну.");
    account.options = { ...account.options, trustedExportSha256: [...trusted, hash] };
    accounts[index] = account;
    const indent = /\n([ \t]+)\S/.exec(original)?.[1] ?? 2;
    await atomicWrite(configPath, JSON.stringify(parsed.data, null, indent) + (original.endsWith("\n") ? "\n" : ""));
  });
  input.out.line("Відбиток ZIP дозволено лише для вибраного account. Після перечитування конфігурації хостом імпортуйте той самий незмінений файл; ім'я профілю також перевірятиметься.");
}
