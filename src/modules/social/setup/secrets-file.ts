import { chmod, mkdir, open, rename, rm } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import type { SecretsStore } from "./types.js";
import { SetupError } from "./types.js";

/** Same rule as the host: plain keys, no dots. */
export const SECRET_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const MODULE_ID = "social";

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

interface Loaded { root: Json; indent: string | number; finalNewline: boolean }

async function load(path: string): Promise<Loaded | undefined> {
  let text: string;
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!(await handle.stat()).isFile()) throw new Error("not a file");
      text = await handle.readFile("utf8");
    } finally { await handle.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new SetupError("Не вдалося прочитати файл секретів (перевірте шлях і права).");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new SetupError("Файл секретів не є правильним JSON; нічого не змінено."); }
  if (!isObject(parsed)) throw new SetupError("Файл секретів має бути JSON-об'єктом; нічого не змінено.");
  const match = /\n([ \t]+)\S/.exec(text);
  return { root: parsed, indent: match?.[1] ?? 2, finalNewline: text.endsWith("\n") };
}

function socialOf(root: Json, create: boolean): Json | undefined {
  let modules = root["modules"];
  if (modules !== undefined && !isObject(modules)) throw new SetupError("У файлі секретів `modules` має бути об'єктом; нічого не змінено.");
  if (modules === undefined) { if (!create) return undefined; modules = {}; root["modules"] = modules; }
  const holder = modules as Json;
  let own = holder[MODULE_ID];
  if (own !== undefined && !isObject(own)) throw new SetupError("У файлі секретів `modules.social` має бути об'єктом; нічого не змінено.");
  if (own === undefined) { if (!create) return undefined; own = {}; holder[MODULE_ID] = own; }
  return own as Json;
}

/** Writes `text` to `path` through a 0600 temp file in the same directory and a rename: never half-written. */
export async function atomicWrite(path: string, text: string): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true });
  const temp = join(dir, `.${randomBytes(8).toString("hex")}.tmp`);
  try {
    const handle = await open(temp, "wx", 0o600);
    try { await handle.writeFile(text, "utf8"); await handle.sync(); } finally { await handle.close(); }
    await chmod(temp, 0o600);
    await rename(temp, path);
  } catch {
    await rm(temp, { force: true });
    throw new SetupError("Не вдалося записати локальний файл; попередній вміст не змінено.");
  }
}

export async function withFileLock<T>(path: string, operation: () => Promise<T>): Promise<T> {
  let lock;
  try { lock = await open(`${path}.lock`, "wx", 0o600); } catch {
    throw new SetupError("Локальний файл зайнятий іншим підключенням або недоступний. Повторіть після його завершення; після аварії перевірте і приберіть залишений .lock вручну.");
  }
  try { return await operation(); } finally { await lock.close(); await rm(`${path}.lock`, { force: true }); }
}

/** Secrets file reader/writer: only `modules.social.*` is touched, everything else is re-serialised unchanged. */
export function createSecretsFile(path: string): SecretsStore {
  return {
    path,
    async names() {
      const own = socialOf((await load(path))?.root ?? {}, false);
      return own === undefined ? [] : Object.entries(own).filter(([, value]) => typeof value === "string" && value !== "").map(([name]) => name);
    },
    async get(name) {
      const value = socialOf((await load(path))?.root ?? {}, false)?.[name];
      return typeof value === "string" && value !== "" ? value : undefined;
    },
    async set(entries) {
      for (const [name, value] of Object.entries(entries)) {
        if (!SECRET_NAME.test(name) || ["__proto__", "constructor", "prototype"].includes(name)) throw new SetupError("Внутрішня помилка: недопустиме ім'я секрету.");
        if (typeof value !== "string" || value === "") throw new SetupError("Внутрішня помилка: порожнє значення секрету.");
      }
      await mkdir(dirname(path), { recursive: true });
      await withFileLock(path, async () => {
        const loaded = await load(path) ?? { root: {}, indent: 2, finalNewline: true };
        const own = socialOf(loaded.root, true) as Json;
        for (const [name, value] of Object.entries(entries)) own[name] = value;
        await atomicWrite(path, JSON.stringify(loaded.root, null, loaded.indent) + (loaded.finalNewline ? "\n" : ""));
      });
    },
  };
}
