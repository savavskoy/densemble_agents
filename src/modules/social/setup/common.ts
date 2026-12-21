import type { SetupDeps } from "./types.js";
import { SetupError } from "./types.js";

/** Asks for a value; an empty answer keeps `existing` when there is one. The existing value is never shown. */
export async function askOrKeep(deps: SetupDeps, question: string, existing: string | undefined, hidden: boolean, valid: (value: string) => boolean, invalid: string): Promise<string> {
  const hint = existing === undefined ? "" : " (Enter: залишити наявне)";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const answer = (await deps.prompt(`${question}${hint}:`, { hidden })).trim();
    if (answer === "" && existing !== undefined) return existing;
    if (valid(answer)) return answer;
    deps.out.warn(invalid);
  }
  throw new SetupError("Забагато невдалих спроб введення. Нічого не збережено.");
}

export async function confirm(deps: SetupDeps, question: string): Promise<boolean> {
  return /^(т|так|y|yes)$/i.test((await deps.prompt(`${question} [т/Н]:`)).trim());
}

/** Opens the browser; on failure the URL printed by the caller is the fallback. */
export async function openOrWarn(deps: SetupDeps, url: string): Promise<void> {
  deps.out.line("Відкриваю браузер. Якщо він не відкрився, відкрийте цю адресу вручну:");
  deps.out.line(url);
  try { await deps.openBrowser(url); } catch { deps.out.warn("Не вдалося відкрити браузер автоматично; скористайтеся адресою вище."); }
}

export const nonEmpty = (value: string): boolean => value.length > 0 && !/\s/.test(value);

export function assertAccountNetwork(deps: SetupDeps, accountId: string, network: string): void {
  const known = deps.knownAccounts?.find((account) => account.id === accountId);
  if (known !== undefined && known.network !== network) {
    throw new SetupError("Цей account id належить іншій мережі в конфігурації. Використайте правильну команду або новий account id.");
  }
}
