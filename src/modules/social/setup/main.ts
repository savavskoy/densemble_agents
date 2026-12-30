#!/usr/bin/env node
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { hostOs } from "../core/os.js";
import { createTerminalPrompt, createConsoleOutput } from "./prompt.js";
import { createSecretsFile } from "./secrets-file.js";
import { gitCheckIgnore, locate } from "./locate.js";
import type { GitCheck } from "./locate.js";
import { setupLinkedIn } from "./linkedin.js";
import { setupR2 } from "./r2.js";
import { showStatus } from "./status.js";
import { setupTelegram } from "./telegram.js";
import { setupThreads } from "./threads.js";
import { setupInstagram } from "./instagram.js";
import { setupYouTube } from "./youtube.js";
import { setupTikTok } from "./tiktok.js";
import { trustExport } from "./trust-export.js";
import type { Output, Prompt, SetupDeps } from "./types.js";
import { SetupAborted, SetupError } from "./types.js";

export const USAGE = `social-setup: підключення соцмереж модуля social (секрети вводяться лише тут, не в чаті).

Використання:
  social-setup status                      які секрети є і яких бракує (лише назви)
  social-setup telegram <accountId>        бот, канал і (за бажанням) читач історії
  social-setup threads <accountId>         вхід через браузер, довгий токен (поновлення = повторний запуск)
  social-setup instagram <accountId>       вхід через браузер у професійний обліковий запис, довгий токен
  social-setup youtube <accountId>         вхід через браузер у Google, канал для завантаження відео
  social-setup tiktok <accountId>          вхід через браузер у TikTok (чернетки або пряма публікація)
  social-setup linkedin <accountId>        вхід через браузер, person id, displayName
  social-setup r2                          ключі, endpoint і bucket тимчасового сховища
  social-setup trust-export <accountId> --file <архів.zip> --config <шлях>
                                          особисто підтвердити походження LinkedIn ZIP

Де файл секретів (перший збіг):
  1. --secrets <шлях>
  2. змінна DENSEMBLE_SECRETS
  3. --config <шлях до config.local.json Densemble>: береться його secretsPath

Інше:
  --port <число>   фіксований локальний порт для входу через браузер (за замовчуванням випадковий)
  --timeout <сек>  скільки чекати відповіді браузера (за замовчуванням 300)
  --callback-host <ім'я>  локальний DNS/hosts alias (для Threads і Instagram обов'язковий)
  --tls-cert <шлях> --tls-key <шлях>  довірений браузером TLS-сертифікат і ключ callback
  --help           ця довідка`;

export interface ParsedArgs {
  command?: string;
  accountId?: string;
  secrets?: string;
  config?: string;
  port?: number;
  timeoutSeconds?: number;
  callbackHost?: string;
  tlsCert?: string;
  tlsKey?: string;
  file?: string;
  help: boolean;
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const parsed: ParsedArgs = { help: false };
  const positional: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    const value = (): string => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) throw new SetupError(`Для ${arg} потрібне значення.`);
      index += 1;
      return next;
    };
    const number = (min: number, max: number): number => {
      const n = Number(value());
      if (!Number.isInteger(n) || n < min || n > max) throw new SetupError(`Значення ${arg} має бути цілим числом від ${min} до ${max}.`);
      return n;
    };
    if (arg === "--help" || arg === "-h") parsed.help = true;
    else if (arg === "--secrets") parsed.secrets = value();
    else if (arg === "--config") parsed.config = value();
    else if (arg === "--port") parsed.port = number(1024, 65535);
    else if (arg === "--timeout") parsed.timeoutSeconds = number(5, 3600);
    else if (arg === "--callback-host") parsed.callbackHost = value();
    else if (arg === "--tls-cert") parsed.tlsCert = value();
    else if (arg === "--tls-key") parsed.tlsKey = value();
    else if (arg === "--file") parsed.file = value();
    else if (arg.startsWith("-")) throw new SetupError(`Невідомий параметр ${arg}.`);
    else positional.push(arg);
  }
  const [command, accountId, extra] = positional;
  if (extra !== undefined) throw new SetupError("Забагато аргументів.");
  if (command !== undefined) parsed.command = command;
  if (accountId !== undefined) parsed.accountId = accountId;
  return parsed;
}

/** Opens a URL in the default browser without a shell (the URL is a single argument). */
export function openInBrowser(url: string): Promise<void> {
  const [command, args]: [string, string[]] = hostOs() === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  return new Promise((done, failed) => {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.once("error", failed);
    child.once("spawn", () => { child.unref(); done(); });
  });
}

export interface MainEnv {
  env?: Readonly<Record<string, string | undefined>>;
  cwd?: string;
  prompt?: Prompt;
  out?: Output;
  fetch?: SetupDeps["fetch"];
  openBrowser?: SetupDeps["openBrowser"];
  gitCheck?: GitCheck;
  overrides?: Partial<SetupDeps>;
}

/** Runs one command; returns the process exit code. Nothing is written when the user aborts or an error occurs before the final save. */
export async function main(argv: readonly string[], context: MainEnv = {}): Promise<number> {
  const out = context.out ?? createConsoleOutput();
  try {
    const args = parseArgs(argv);
    if (args.help || args.command === undefined) { out.line(USAGE); return args.help ? 0 : 2; }
    if (args.command === "trust-export") {
      if (context.prompt === undefined && process.stdin.isTTY !== true) throw new SetupError("trust-export потребує інтерактивного термінала власника; не запускайте через агента або pipe.");
      await trustExport({
        ...(args.accountId === undefined ? {} : { accountId: args.accountId }),
        ...(args.file === undefined ? {} : { file: args.file }), ...(args.config === undefined ? {} : { config: args.config }),
        cwd: context.cwd ?? process.cwd(), prompt: context.prompt ?? createTerminalPrompt(), out,
      });
      return 0;
    }
    if (!["status", "telegram", "threads", "instagram", "youtube", "tiktok", "linkedin", "r2"].includes(args.command)) throw new SetupError(`Невідома команда ${args.command}. Див. --help.`);
    const located = await locate({ secretsFlag: args.secrets, configFlag: args.config, env: context.env ?? process.env, cwd: context.cwd ?? process.cwd() });
    const ignored = await (context.gitCheck ?? gitCheckIgnore)(located.secretsPath);
    if (ignored === "not-ignored") out.warn("Увага: файл секретів лежить у git-репозиторії й не ігнорується (.gitignore). Не комітьте його.");
    const deps: SetupDeps = {
      fetch: context.fetch ?? ((input, init) => fetch(input, init)),
      prompt: context.prompt ?? createTerminalPrompt(),
      openBrowser: context.openBrowser ?? openInBrowser,
      clock: { now: () => Date.now() },
      secrets: createSecretsFile(located.secretsPath),
      out,
      callback: { ...(args.port === undefined ? {} : { port: args.port }), ...(args.timeoutSeconds === undefined ? {} : { timeoutMs: args.timeoutSeconds * 1000 }),
        ...(args.callbackHost === undefined ? {} : { hostname: args.callbackHost }),
        ...(args.tlsCert === undefined ? {} : { tlsCert: args.tlsCert }), ...(args.tlsKey === undefined ? {} : { tlsKey: args.tlsKey }) },
      knownAccounts: located.accounts,
      ...(located.mediaStore === undefined ? {} : { knownMediaStore: located.mediaStore }),
      ...context.overrides,
    };
    switch (args.command) {
      case "status": await showStatus(deps); break;
      case "telegram": await setupTelegram(deps, args.accountId); break;
      case "threads": await setupThreads(deps, args.accountId); break;
      case "instagram": await setupInstagram(deps, args.accountId); break;
      case "youtube": await setupYouTube(deps, args.accountId); break;
      case "tiktok": await setupTikTok(deps, args.accountId); break;
      case "linkedin": await setupLinkedIn(deps, args.accountId); break;
      default: await setupR2(deps);
    }
    return 0;
  } catch (error) {
    if (error instanceof SetupAborted) { out.warn("Перервано. Нічого не змінено."); return 130; }
    out.warn(error instanceof SetupError ? error.message : "Несподівана помилка. Нічого не змінено; текст помилки не показано, щоб не розкрити секрети.");
    return 1;
  }
}

function isEntryPoint(): boolean {
  try { return process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (isEntryPoint()) {
  process.exitCode = await main(process.argv.slice(2));
}
