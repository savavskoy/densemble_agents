import { access } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { MODULE_ID, type ModuleDefinition } from "./contract.js";

/**
 * Finds a module's definition by id; undefined means `MODULE_UNKNOWN` (or `MODULE_PATH_INVALID` when the entry has a
 * `path`, which the host has already resolved and checked). Injectable for tests.
 */
export type ModuleLoader = (id: string, path?: string) => Promise<ModuleDefinition | undefined>;

/** Same folder under vitest (`.ts`) and `dist/` (`.js`). */
const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";

/**
 * Imports `./<id>/index.(js|ts)`, or, for an external module, `<path>/dist/index.js` (else `<path>/index.js`), and
 * accepts its `module` export only when `module.id` equals the id. Never throws.
 */
export const loadModule: ModuleLoader = async (id, path) => {
  if (!MODULE_ID.test(id)) return undefined;
  try {
    const href = path === undefined ? new URL(`./${id}/index.${extension}`, import.meta.url).href : await externalEntry(path);
    if (href === undefined) return undefined;
    const exported = await import(href) as { module?: unknown };
    return isDefinition(exported.module) && exported.module.id === id ? exported.module : undefined;
  } catch { return undefined; }
};

async function externalEntry(path: string): Promise<string | undefined> {
  for (const candidate of [join(path, "dist", "index.js"), join(path, "index.js")]) {
    try { await access(candidate); return pathToFileURL(candidate).href; } catch { /* Try the next entry. */ }
  }
  return undefined;
}

function isDefinition(value: unknown): value is ModuleDefinition {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<Record<keyof ModuleDefinition, unknown>>;
  return typeof candidate.id === "string" && typeof candidate.version === "string" &&
    typeof candidate.start === "function" && typeof candidate.settings === "object" && candidate.settings !== null;
}
