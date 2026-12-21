import type { ReaderFactory } from "../connectors/telegram/reader.js";

/** Failure with a message that is already safe to show (Ukrainian, never contains a secret). */
export class SetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SetupError";
  }
}

/** The user pressed Ctrl-C (or closed the input): nothing was written. */
export class SetupAborted extends Error {
  constructor() {
    super("aborted");
    this.name = "SetupAborted";
  }
}

export interface PromptOptions {
  /** No echo at all: tokens, secrets, codes, passwords, phone numbers. */
  hidden?: boolean;
}
/** Asks one line. Hidden answers are never echoed. Rejects with `SetupAborted` on Ctrl-C. */
export type Prompt = (question: string, options?: PromptOptions) => Promise<string>;

export interface Output {
  line(text: string): void;
  warn(text: string): void;
}

export interface Clock { now(): number }

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/** The module's secrets under `modules.social`. Values are only ever read in memory, never printed. */
export interface SecretsStore {
  /** Human-readable location of the file (not a secret). */
  readonly path: string;
  /** Names of the non-empty string secrets that exist. */
  names(): Promise<string[]>;
  get(name: string): Promise<string | undefined>;
  /** Merges the entries into `modules.social` in one atomic write. */
  set(entries: Readonly<Record<string, string>>): Promise<void>;
}

export interface CallbackOptions {
  /** Fixed local port; 0 or undefined picks a random free port. */
  port?: number;
  /** How long to wait for the browser to come back. */
  timeoutMs?: number;
  /** Locally mapped DNS name; listener still binds only to 127.0.0.1. */
  hostname?: string;
  tlsCert?: string;
  tlsKey?: string;
}

export interface TelegramLoginParams {
  apiId: number;
  apiHash: string;
  prompt: Prompt;
  out: Output;
}

/** Every external effect of the setup commands, injected so tests need no network, browser or terminal. */
export interface SetupDeps {
  fetch: FetchFn;
  prompt: Prompt;
  openBrowser(url: string): Promise<void>;
  clock: Clock;
  secrets: SecretsStore;
  out: Output;
  callback?: CallbackOptions;
  /** Interactive GramJS login; returns the session string. */
  telegramLogin?: (params: TelegramLoginParams) => Promise<string>;
  readerFactory?: ReaderFactory;
  /** Accounts from the Densemble config, when known (`--config`); used by `status` and for hints. */
  knownAccounts?: readonly KnownAccount[];
  /** Media store options from the Densemble config, when known; used as defaults for `r2`. */
  knownMediaStore?: { endpoint?: string; bucket?: string };
}

export interface KnownAccount { id: string; network: string; displayName?: string }

export function secretName(accountId: string, name: string): string {
  return `${accountId}_${name}`;
}

export function requireAccountId(value: string | undefined): string {
  if (value === undefined || !/^[a-z][a-z0-9-]{0,31}$/.test(value)) {
    throw new SetupError("Вкажіть id облікового запису (малі літери, цифри, дефіс), наприклад: telegram-main.");
  }
  return value;
}
