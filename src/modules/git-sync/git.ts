import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, existsSync, readdirSync, realpathSync } from "node:fs";
import { access, chmod, lstat, mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { isValidBranch } from "./settings.js";

/**
 * Isolated Git runner (research R2/R3, FR-018). A closed set of operations: there is no way to run arbitrary
 * arguments, and `push` can only fast-forward `HEAD` to the configured branch of the configured URL.
 */

export const GIT_MIN_VERSION = [2, 34] as const;
export const GIT_TIMEOUTS = Object.freeze({ networkMs: 60_000, localMs: 20_000 });
export const COMMITTER = Object.freeze({ name: "Densemble", email: "densemble@densemble.invalid" });
export const BACKUP_PREFIX = "refs/densemble/backup/";

export class GitError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
    this.name = "GitError";
  }
}

export interface GitRunOptions {
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  maxOutputBytes: number;
  input?: Buffer;
  signal?: AbortSignal;
}
/** `code` null: killed (timeout, abort, output limit). */
export interface GitRunResult { code: number | null; stdout: Buffer; stderr: string; timedOut: boolean }
/**
 * Like core's `ProcessRunner`, but with an explicit environment and the exit code and stderr of a failed run
 * (`runManagedProcess` inherits the service environment and drops stderr on failure, which isolation and error
 * classification need).
 */
export type GitProcess = (executable: string, args: readonly string[], options: GitRunOptions) => Promise<GitRunResult>;

/** Spawns without a shell in a private process group, so `ssh` children die with `git`. */
export const spawnGit: GitProcess = (executable, args, options) => new Promise((resolvePromise, reject) => {
  if (options.signal?.aborted) { reject(new GitError("GIT_SYNC_ABORTED")); return; }
  const child = spawn(executable, [...args], { cwd: options.cwd, env: options.env, shell: false, detached: true,
    stdio: [options.input ? "pipe" : "ignore", "pipe", "pipe"] });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let bytes = 0;
  let timedOut = false;
  let killed = false;
  let aborted = false;
  const kill = () => {
    killed = true;
    try { if (child.pid) process.kill(-child.pid, "SIGKILL"); }
    catch { child.kill("SIGKILL"); }
  };
  const timer = setTimeout(() => { timedOut = true; kill(); }, options.timeoutMs);
  const abort = () => { aborted = true; kill(); };
  options.signal?.addEventListener("abort", abort, { once: true });
  const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > options.maxOutputBytes) kill();
    else chunks.push(chunk);
  };
  child.stdout?.on("data", collect(stdout));
  child.stderr?.on("data", collect(stderr));
  if (options.input && child.stdin) {
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input);
  }
  const done = () => { clearTimeout(timer); options.signal?.removeEventListener("abort", abort); };
  child.once("error", (error: NodeJS.ErrnoException) => {
    done();
    reject(new GitError(error.code === "ENOENT" || error.code === "EACCES" ? "GIT_SYNC_GIT_MISSING" : "GIT_SYNC_GIT_FAILED"));
  });
  child.once("close", (code) => {
    done();
    // Owned descendants never outlive the call.
    try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* Group already gone. */ }
    if (aborted) { reject(new GitError("GIT_SYNC_ABORTED")); return; }
    resolvePromise({ code: killed ? null : code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString("utf8"), timedOut });
  });
});

/** POSIX shell single-quoting. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** ssh expands `%`, `${…}` and splits `UserKnownHostsFile` on whitespace; such paths are refused, spaces are quoted. */
function sshPath(path: string): string {
  if (!isAbsolute(path) || /[%$"\p{Cc}]/u.test(path)) throw new GitError("GIT_SYNC_KEY_UNREADABLE");
  return path;
}

/**
 * `GIT_SSH_COMMAND` (run by Git through `sh -c`): only this key, only pinned host keys, no agent, no prompts. `ssh`
 * is the absolute path resolved at start (`resolveTool`), so a planted `ssh` earlier in `PATH` is never run.
 */
export function sshCommand(keyPath: string, knownHostsPath: string, ssh = "ssh"): string {
  if (ssh !== "ssh" && (!isAbsolute(ssh) || /[%$"'\\\p{Cc}\s]/u.test(ssh))) throw new GitError("GIT_SYNC_GIT_MISSING");
  return [
    ssh, "-i", shellQuote(sshPath(keyPath)), "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=yes", "-o", shellQuote(`UserKnownHostsFile="${sshPath(knownHostsPath)}"`),
    "-o", "GlobalKnownHostsFile=/dev/null", "-F", "/dev/null",
  ].join(" ");
}

export interface GitEnvInput {
  root: string; dataPath: string; keyPath: string; knownHostsPath: string; path?: string | undefined;
  /** Absolute `ssh` (default: `ssh` from `PATH`). */
  sshPath?: string | undefined;
}

/** The whole child environment (research R3); nothing else from the service environment leaks in. */
export function gitEnv(input: GitEnvInput): Record<string, string> {
  return {
    PATH: input.path ?? process.env.PATH ?? "/usr/bin:/bin",
    HOME: input.dataPath,
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "false",
    SSH_ASKPASS: "false",
    GIT_SSH_COMMAND: sshCommand(input.keyPath, input.knownHostsPath, input.sshPath),
    // Never discover a repository above the workspace root.
    GIT_CEILING_DIRECTORIES: dirname(resolve(input.root)),
    GIT_EDITOR: "true",
    GIT_MERGE_AUTOEDIT: "no",
    GIT_AUTHOR_NAME: COMMITTER.name,
    GIT_AUTHOR_EMAIL: COMMITTER.email,
    GIT_COMMITTER_NAME: COMMITTER.name,
    GIT_COMMITTER_EMAIL: COMMITTER.email,
  };
}

/** Command-line config wins over `.git/config` an agent may have edited. */
export function gitConfigArgs(allowFileProtocol = false): string[] {
  return [
    "core.hooksPath=/dev/null", "core.fsmonitor=false", "core.sshCommand=", "credential.helper=", "commit.gpgSign=false",
    "rebase.autoStash=false", "pull.rebase=false", "core.autocrlf=false", "submodule.recurse=false",
    "protocol.allow=never", "protocol.ssh.allow=always", ...allowFileProtocol ? ["protocol.file.allow=always"] : [],
    "rerere.enabled=false", "gc.auto=0", "maintenance.auto=false", "push.followTags=false", "push.recurseSubmodules=no",
    "push.gpgSign=false", "tag.gpgSign=false",
  ].flatMap((setting) => ["-c", setting]);
}

/** One repository-local config entry; `value` null for a bare key (`[core] bare` means true). */
export interface ConfigEntry { key: string; value: string | null }

const bool = (value: string | null) => value === null || /^(?:true|false|yes|no|on|off|1|0)$/i.test(value);
/**
 * The only repository-local config Densemble accepts (what `git clone` writes on macOS and Linux, plus harmless
 * identity and pull settings). Everything else — filters, drivers, hooks, `include`, `insteadOf`, `pushurl`,
 * `core.worktree`, `log.showSignature`, … — may run a program or redirect reads or pushes, so the repository is
 * paused (`GIT_SYNC_REPOSITORY_CONFIG_UNSAFE`). Section and variable names come lowercased from Git.
 */
const ALLOWED_CONFIG: readonly [RegExp, ((value: string | null) => boolean)?][] = [
  [/^core\.repositoryformatversion$/, (value) => value === "0" || value === "1"],
  [/^core\.bare$/, (value) => value !== null && /^(?:false|no|off|0)$/i.test(value)],
  [/^core\.(?:filemode|logallrefupdates|ignorecase|precomposeunicode|symlinks)$/, bool],
  [/^remote\.origin\.(?:url|fetch)$/],
  [/^remote\.origin\.tagopt$/, (value) => value === "--no-tags" || value === "--tags"],
  [/^branch\.[^\n]+\.(?:remote|merge)$/],
  [/^branch\.[^\n]+\.rebase$/],
  [/^user\.(?:name|email)$/],
  [/^pull\.(?:rebase|ff)$/],
  [/^extensions\.objectformat$/, (value) => value === "sha1" || value === "sha256"],
];

/** Keys outside the allowlist, or with a refused value (e.g. `core.bare=true`); a plain key is checked by name only. */
export function unsafeConfigKeys(entries: readonly (string | ConfigEntry)[]): string[] {
  return entries.flatMap((entry) => {
    const { key, value } = typeof entry === "string" ? { key: entry, value: undefined } : entry;
    const rule = ALLOWED_CONFIG.find(([pattern]) => pattern.test(key));
    if (!rule) return [key];
    return value !== undefined && rule[1] && !rule[1](value) ? [key] : [];
  });
}

const FORBIDDEN_PUSH = new Set(["--mirror", "--delete", "--prune", "--all", "--tags", "--follow-tags"]);

/** FR-018: a push argv never forces, deletes, mirrors or uses a `+`/`:` refspec. */
export function assertSafePush(argv: readonly string[]): void {
  for (const arg of argv) {
    const unsafe = arg.startsWith("--force") || FORBIDDEN_PUSH.has(arg.split("=")[0]!) ||
      (/^-[A-Za-z]+$/.test(arg) && /[fd]/.test(arg)) || arg.startsWith("+") || arg.startsWith(":");
    if (unsafe) throw new GitError("GIT_SYNC_FORBIDDEN_ARGS");
  }
}

export type GitOperation = "version" | "clone" | "fetch" | "push" | "local";

/** Stderr → fixed code; the text itself never leaves this function. */
export function classifyGitError(stderr: string, op: GitOperation): string {
  if (/host key verification failed|remote host identification has changed/i.test(stderr)) return "GIT_SYNC_HOST_KEY_MISMATCH";
  if (op === "push") {
    if (/marked as read only|deploy key[^\n]*read|permission to \S+ denied/i.test(stderr)) return "GIT_SYNC_KEY_READ_ONLY";
    if (/rejected/i.test(stderr) && /non-fast-forward|fetch first/i.test(stderr)) return "GIT_SYNC_NON_FAST_FORWARD";
  }
  if (/could not resolve|connection refused|timed out|network is unreachable|no route to host|unreachable/i.test(stderr)) {
    return "GIT_SYNC_UNREACHABLE";
  }
  if (/permission denied \(publickey|repository not found|could not read from remote/i.test(stderr)) return "GIT_SYNC_AUTH_FAILED";
  return op === "clone" ? "GIT_SYNC_CLONE_FAILED" : "GIT_SYNC_GIT_FAILED";
}

/** "git version 2.39.5 (Apple Git-154)" → [2, 39, 5]. */
export function parseGitVersion(text: string): number[] | undefined {
  const match = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : undefined;
}

/** `/usr/bin/<name>` first, then each `PATH` entry: absolute, existing, executable regular files, in order. */
export async function toolCandidates(name: string, path = process.env.PATH ?? ""): Promise<string[]> {
  const found: string[] = [];
  for (const dir of ["/usr/bin", ...path.split(delimiter)]) {
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, name);
    if (found.includes(candidate)) continue;
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, constants.X_OK);
      found.push(candidate);
    } catch { /* Not there. */ }
  }
  return found;
}

/** First of `toolCandidates(name)`; undefined when none. */
export async function resolveTool(name: string, path?: string): Promise<string | undefined> {
  return (await toolCandidates(name, path))[0];
}

/** True when the service user may write the folder holding `executable` (someone could swap the binary). */
export async function toolDirWritable(executable: string): Promise<boolean> {
  try { await access(dirname(executable), constants.W_OK); return true; }
  catch { return false; }
}

/**
 * The Git to use: `gitPath` when given, else the first candidate (`/usr/bin/git`, then `PATH`) whose version is at
 * least `GIT_MIN_VERSION` (so a too-old or stub `/usr/bin/git` falls back to e.g. Homebrew's). `path` is absolute
 * when resolved.
 */
export async function checkGitVersion(options: { runner?: GitProcess; gitPath?: string; signal?: AbortSignal } = {}):
Promise<{ ok: true; version: string; path?: string } | { ok: false; code: string }> {
  const one = async (gitPath: string): Promise<{ ok: true; version: string } | { ok: false; code: string }> => {
    try {
      const result = await (options.runner ?? spawnGit)(gitPath, ["--version"], {
        cwd: process.cwd(), env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C" }, timeoutMs: GIT_TIMEOUTS.localMs,
        maxOutputBytes: 4096, ...(options.signal ? { signal: options.signal } : {}),
      });
      const version = result.code === 0 ? parseGitVersion(result.stdout.toString("utf8")) : undefined;
      if (!version) return { ok: false, code: "GIT_SYNC_GIT_MISSING" };
      const [major, minor] = version as [number, number];
      const old = major < GIT_MIN_VERSION[0] || (major === GIT_MIN_VERSION[0] && minor < GIT_MIN_VERSION[1]);
      return old ? { ok: false, code: "GIT_SYNC_GIT_TOO_OLD" } : { ok: true, version: version.join(".") };
    } catch {
      return { ok: false, code: "GIT_SYNC_GIT_MISSING" };
    }
  };
  if (options.gitPath || options.runner) return one(options.gitPath ?? "git");
  let first: { ok: false; code: string } | undefined;
  for (const candidate of await toolCandidates("git")) {
    const result = await one(candidate);
    if (result.ok) return { ...result, path: candidate };
    first ??= result;
  }
  return first ?? { ok: false, code: "GIT_SYNC_GIT_MISSING" };
}

/** GitHub's published SSH host keys (api.github.com/meta `ssh_keys`, fetched 2026-11-10). */
const GITHUB_HOST_KEYS = [
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
  "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT/y6v0mKV0U2w0WZ2YB/++Tpockg=",
  "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQCj7ndNxQowgcQnjshcLrqPEiiphnt+VTTvDP6mHBL9j1aNUkY4Ue1gvwnGLVlOhGeYrnZaMgRK6+PKCUXaDbC7qtbW8gIkhL7aGCsOr/C56SJMy/BCZfxd1nWzAOxSDPgVsmerOBYfNqltV9/hWCqBywINIR+5dIg6JTJ72pcEpEjcYgXkE2YEFXV1JHnsKgbLWNlhScqb2UmyRkQyytRLtL+38TGxkxCflmO+5Z8CSSNY7GidjMIZ7Q4zMjA2n1nGrlTDkzwDCsw+wqFPGQA179cnfGWOWRVruj16z6XyvxvjJwbz0wQZ75XK5tKSb7FNyeIEs4TT4jk+S4dhPeAUC5y+bDYirYgM4GC7uEnztnZyaVWQ7B381AK4Qdrwt51ZqExKbQpTUNn+EjqoTwvqNj4kqx5QUCI0ThS/YkOxJCXmPUWZbhjpCg56i+2aB6CmK2JGhn57K5mj0MNdBXA4/WnwH6XoPWJzK5Nyu2zB3nAZp+S5hpQs+p1vN1/wsjk=",
];

/** `known_hosts` lines for github.com (fingerprints: docs.github.com "GitHub's SSH key fingerprints"). */
export function githubKnownHosts(): string {
  return GITHUB_HOST_KEYS.map((key) => `github.com ${key}\n`).join("");
}

/**
 * The known_hosts file ssh uses: `overridePath` when configured (must be a readable regular file), else GitHub's
 * keys written atomically (0600, exclusive no-follow temp file with a random name) to `<dataPath>/known_hosts`.
 * Called before every cycle: the built-in file is rewritten whenever its content or type changed.
 */
export async function writeKnownHosts(dataPath: string, overridePath?: string): Promise<string> {
  if (overridePath) {
    try {
      if (!(await stat(overridePath)).isFile()) throw new Error("not a file");
      await readFile(overridePath);
    } catch { throw new GitError("GIT_SYNC_KNOWN_HOSTS_INVALID"); }
    return overridePath;
  }
  await mkdir(dataPath, { recursive: true, mode: 0o700 });
  const path = join(dataPath, "known_hosts");
  const expected = githubKnownHosts();
  const current = await lstat(path).catch(() => null);
  if (current?.isFile() && (current.mode & 0o077) === 0 && await readFile(path, "utf8").catch(() => null) === expected) return path;
  const temporary = join(dataPath, `.known_hosts.${randomUUID()}.tmp`);
  try {
    const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await handle.writeFile(expected, "utf8"); } finally { await handle.close(); }
    await chmod(temporary, 0o600);
    await rename(temporary, path);
  } finally { await unlink(temporary).catch(() => undefined); }
  return path;
}

/** `refs/densemble/backup/20261110T140501Z` (with an optional `-<n>` for uniqueness). */
export function backupRefName(date: Date, suffix?: number): string {
  const stamp = date.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "");
  return `${BACKUP_PREFIX}${stamp}${suffix ? `-${suffix}` : ""}`;
}

export interface StatusEntry {
  /** Index and work-tree status letters, e.g. `M`, `A`, `D`, `R`, `?`, `U`. */
  x: string;
  y: string;
  path: string;
  /** The source path of a rename or copy. */
  from?: string;
}

/** `git status --porcelain=v1 -z` → entries; a rename/copy entry carries its source. */
export function parseStatus(output: Buffer | string): StatusEntry[] {
  const fields = output.toString("utf8").split("\0");
  const entries: StatusEntry[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]!;
    if (field.length < 4) continue;
    const x = field[0]!;
    const y = field[1]!;
    const entry: StatusEntry = { x, y, path: field.slice(3) };
    if (x === "R" || x === "C") { entry.from = fields[index + 1] ?? ""; index += 1; }
    entries.push(entry);
  }
  return entries;
}

export type RebaseResult = { ok: true } | { conflict: true; paths: string[] };

export interface GitOptions {
  root: string;
  /** Repository URL from settings; every network call names it explicitly. */
  url: string;
  branch: string;
  keyPath: string;
  /** Module data folder (`HOME` of the child). */
  dataPath: string;
  knownHostsPath: string;
  runner?: GitProcess;
  /** Absolute Git resolved at start (`checkGitVersion`); default `git` from `PATH`. */
  gitPath?: string;
  /** Absolute `ssh` resolved at start (`resolveTool`). */
  sshPath?: string;
  timeouts?: Partial<typeof GIT_TIMEOUTS>;
  /**
   * Stop signal: ends network calls (clone, fetch, push) only. Local Git work and its cleanup are never killed
   * half-way (a killed rebase or stash would leave the repository mid-operation); they are bounded by timeouts.
   */
  signal?: AbortSignal;
  /** Tests only: local bare repositories as remotes. */
  allowFileProtocol?: boolean;
}

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const OUTPUT = 16 * 1024 * 1024;
const BLOB_OUTPUT = 128 * 1024 * 1024;

export type Git = ReturnType<typeof createGit>;

export function createGit(options: GitOptions) {
  if (!isValidBranch(options.branch)) throw new GitError("GIT_SYNC_BRANCH_INVALID");
  const runner = options.runner ?? spawnGit;
  const timeouts = { ...GIT_TIMEOUTS, ...options.timeouts };
  const env = gitEnv(options);
  const prefix = gitConfigArgs(options.allowFileProtocol);
  const { root, url, branch } = options;
  const remoteRef = `refs/remotes/origin/${branch}`;

  interface Call { op?: GitOperation; input?: Buffer; ok?: readonly number[]; literal?: boolean; extraEnv?: Record<string, string>; max?: number }
  async function git(args: readonly string[], call: Call = {}): Promise<GitRunResult> {
    const op = call.op ?? "local";
    const network = op === "clone" || op === "fetch" || op === "push";
    const result = await runner(options.gitPath ?? "git", [...prefix, ...call.literal ? ["--literal-pathspecs"] : [], ...args], {
      cwd: root, env: { ...env, ...call.extraEnv }, timeoutMs: network ? timeouts.networkMs : timeouts.localMs,
      maxOutputBytes: call.max ?? OUTPUT, ...(call.input ? { input: call.input } : {}),
      ...(network && options.signal ? { signal: options.signal } : {}),
    });
    if (result.timedOut) throw new GitError("GIT_SYNC_TIMEOUT");
    if (result.code === null) throw new GitError("GIT_SYNC_GIT_FAILED");
    if (!(call.ok ?? [0]).includes(result.code)) throw new GitError(classifyGitError(result.stderr, op));
    return result;
  }
  const text = (result: GitRunResult) => result.stdout.toString("utf8").trim();
  const nul = (paths: readonly string[]) => Buffer.from(paths.map((path) => `${path}\0`).join(""), "utf8");
  const revision = (value: string) => {
    if (value !== "HEAD" && !SHA.test(value) && !(value.startsWith("refs/") && !value.includes(".."))) throw new GitError("GIT_SYNC_GIT_FAILED");
    return value;
  };
  const pathspec = (path: string) => {
    if (path === "" || path.includes("\0")) throw new GitError("GIT_SYNC_GIT_FAILED");
    return path;
  };
  const optional = async (args: readonly string[]) => {
    const result = await git(args, { ok: [0, 1] });
    return result.code === 0 ? text(result) || null : null;
  };

  /** Repository-local and worktree config (command-line overrides excluded), for `unsafeConfigKeys`. */
  async function localConfig(): Promise<ConfigEntry[]> {
    const fields = (await git(["config", "--list", "--show-scope", "-z"])).stdout.toString("utf8").split("\0");
    const entries: ConfigEntry[] = [];
    for (let index = 0; index + 1 < fields.length; index += 2) {
      if (fields[index] === "command") continue;
      const field = fields[index + 1]!;
      const newline = field.indexOf("\n");
      entries.push(newline < 0 ? { key: field, value: null } : { key: field.slice(0, newline), value: field.slice(newline + 1) });
    }
    return entries;
  }

  async function rebaseInProgress(): Promise<boolean> {
    for (const name of ["rebase-merge", "rebase-apply"]) {
      const path = text(await git(["rev-parse", "--git-path", name]));
      if (existsSync(resolve(root, path))) return true;
    }
    return false;
  }
  async function conflictPaths(): Promise<string[]> {
    return text(await git(["diff", "--name-only", "--diff-filter=U", "-z"])).split("\0").filter(Boolean);
  }
  /** After a failed `rebase` or `--continue`: a stop with conflicts is a result, anything else an error. */
  async function rebaseOutcome(result: GitRunResult): Promise<RebaseResult> {
    if (result.code === 0) return { ok: true };
    if (await rebaseInProgress()) {
      const paths = await conflictPaths();
      if (paths.length > 0) return { conflict: true, paths };
    }
    throw new GitError(classifyGitError(result.stderr, "local"));
  }

  return {
    root, url, branch, remoteRef,

    async version(): Promise<string> {
      const parsed = parseGitVersion(text(await git(["--version"], { op: "version" })));
      if (!parsed) throw new GitError("GIT_SYNC_GIT_MISSING");
      return parsed.join(".");
    },

    /** `root` itself is a work-tree root with its own `.git` (never a parent repository). */
    async isRepository(): Promise<boolean> {
      if (!existsSync(join(root, ".git"))) return false;
      const result = await git(["rev-parse", "--show-toplevel"], { ok: [0, 128] });
      if (result.code !== 0) return false;
      try { return realpathSync(text(result)) === realpathSync(root); }
      catch { return false; }
    },

    originUrl: () => optional(["config", "--local", "--get", "remote.origin.url"]),
    currentBranch: () => optional(["symbolic-ref", "-q", "--short", "HEAD"]),

    localConfig,
    async localConfigKeys(): Promise<string[]> {
      return (await localConfig()).map((entry) => entry.key);
    },

    /** `.git` is still a real directory (not a symlink or a `gitdir:` file an agent swapped in). */
    async dotGitIsDirectory(): Promise<boolean> {
      return (await lstat(join(root, ".git")).catch(() => null))?.isDirectory() === true;
    },

    /** Into the existing, empty `root`. */
    async clone(): Promise<void> {
      if (readdirSync(root).length > 0) throw new GitError("GIT_SYNC_FOLDER_NOT_REPOSITORY");
      await git(["clone", "--branch", branch, "--single-branch", "--no-tags", "--no-recurse-submodules", "--", url, "."], { op: "clone" });
    },

    /** The configured branch into `refs/remotes/origin/<branch>` (a local tracking ref may move freely). */
    async fetch(): Promise<string | null> {
      await git(["fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--", url,
        `+refs/heads/${branch}:${remoteRef}`], { op: "fetch" });
      return optional(["rev-parse", "--verify", "-q", remoteRef]);
    },

    async statusPorcelain(): Promise<StatusEntry[]> {
      return parseStatus((await git(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=all"])).stdout);
    },

    /** Stages exactly these paths (additions, changes and deletions). */
    async add(paths: readonly string[]): Promise<void> {
      if (paths.length === 0) return;
      await git(["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: nul(paths.map(pathspec)), literal: true });
    },

    /** Stages everything except `excluded` (held-back paths). */
    async addAllExcept(excluded: readonly string[]): Promise<void> {
      const specs = [".", ...excluded.map((path) => `:(exclude,literal)${pathspec(path)}`)];
      await git(["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: nul(specs) });
    },

    /** Drops these paths from the index (back to `HEAD`), leaving the work tree alone. */
    async unstage(paths: readonly string[]): Promise<void> {
      if (paths.length === 0) return;
      await git(["reset", "-q", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: nul(paths.map(pathspec)), literal: true });
    },

    /** Index and work tree of these tracked paths back to `HEAD`. */
    async restore(paths: readonly string[]): Promise<void> {
      if (paths.length === 0) return;
      await git(["restore", "--source=HEAD", "--staged", "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"],
        { input: nul(paths.map(pathspec)), literal: true });
    },

    /** Object id of `path` in `rev`; null when `rev` has no such path. */
    blobId: (rev: string, path: string) => optional(["rev-parse", "--verify", "-q", `${revision(rev)}:${pathspec(path)}`]),

    /** Author email and message of the commit being replayed. */
    async rebaseHeadCommit(): Promise<{ authorEmail: string; message: string } | null> {
      const result = await git(["log", "-1", "--format=%ae%x00%B", "REBASE_HEAD", "--"], { ok: [0, 128] });
      if (result.code !== 0) return null;
      const [authorEmail = "", message = ""] = result.stdout.toString("utf8").split("\0");
      return { authorEmail, message };
    },

    async hasStagedChanges(): Promise<boolean> {
      return (await git(["diff", "--cached", "--quiet"], { ok: [0, 1] })).code === 1;
    },

    /** Commits the index (nothing staged → null); committer is always Densemble. */
    async commit(input: { authorName: string; authorEmail: string; message: string }): Promise<string | null> {
      if ((await git(["diff", "--cached", "--quiet"], { ok: [0, 1] })).code === 0) return null;
      await git(["commit", "--no-verify", "--cleanup=whitespace", "-F", "-"], { input: Buffer.from(input.message, "utf8"),
        extraEnv: { GIT_AUTHOR_NAME: input.authorName, GIT_AUTHOR_EMAIL: input.authorEmail } });
      return optional(["rev-parse", "--verify", "-q", "HEAD"]);
    },

    headSha: () => optional(["rev-parse", "--verify", "-q", "HEAD"]),
    remoteSha: () => optional(["rev-parse", "--verify", "-q", remoteRef]),

    async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
      return (await git(["merge-base", "--is-ancestor", revision(ancestor), revision(descendant)], { ok: [0, 1] })).code === 0;
    },

    /** Local commits not on the remote branch, and remote commits not local. */
    async aheadBehind(): Promise<{ ahead: number; behind: number }> {
      const [ahead, behind] = text(await git(["rev-list", "--left-right", "--count", `HEAD...${remoteRef}`])).split(/\s+/).map(Number);
      return { ahead: ahead ?? 0, behind: behind ?? 0 };
    },

    /**
     * `git rebase --onto <upstream> <from ?? upstream>`: local commits after `from` (default: the merge base) are
     * replayed on `upstream`. A stop with conflicts is returned, never resolved here.
     */
    async rebaseOnto(upstream: string, rebase: { from?: string } = {}): Promise<RebaseResult> {
      const result = await git(["rebase", "--no-autostash", "--no-verify", "--onto", revision(upstream), revision(rebase.from ?? upstream)],
        { ok: [0, 1, 128] });
      return rebaseOutcome(result);
    },

    conflictPaths,

    /**
     * Keeps the upstream side ("ours" during a rebase) of a conflicted path and stages it. False when upstream has
     * no version (deleted there): the caller then calls `rm`.
     */
    async checkoutOurs(path: string): Promise<boolean> {
      const stages = text(await git(["ls-files", "-u", "-z", "--", pathspec(path)], { literal: true })).split("\0")
        .map((line) => /^\d+ [0-9a-f]+ (\d)\t/.exec(line)?.[1]);
      if (!stages.includes("2")) return false;
      await git(["checkout", "--ours", "--", path], { literal: true });
      await git(["add", "--", path], { literal: true });
      return true;
    },

    /** The replayed commit's version of `path`; null when that commit has none (deleted locally). */
    async showRebaseHead(path: string): Promise<Buffer | null> {
      const spec = `REBASE_HEAD:${pathspec(path)}`;
      if ((await git(["cat-file", "-e", spec], { ok: [0, 1, 128] })).code !== 0) return null;
      if (text(await git(["cat-file", "-t", spec])) !== "blob") return null;
      return (await git(["cat-file", "blob", spec], { max: BLOB_OUTPUT })).stdout;
    },

    /**
     * Index stage `stage` of a conflicted path (during a rebase 2 = upstream, 3 = the replayed local commit, which
     * also covers renames and file/directory moves where `REBASE_HEAD:<path>` does not exist); null when absent.
     */
    async showStage(path: string, stage: 1 | 2 | 3): Promise<Buffer | null> {
      const spec = `:${stage}:${pathspec(path)}`;
      if ((await git(["cat-file", "-e", spec], { ok: [0, 1, 128] })).code !== 0) return null;
      return (await git(["cat-file", "blob", spec], { max: BLOB_OUTPUT })).stdout;
    },

    /**
     * The in-progress rebase's own record (`onto`, `orig-head`) and whether its todo holds only `pick` lines;
     * null when no rebase is in progress. Read from the files, never by running the rebase.
     */
    async rebaseState(): Promise<{ onto: string | null; origHead: string | null; picksOnly: boolean } | null> {
      for (const name of ["rebase-merge", "rebase-apply"]) {
        const dir = resolve(root, text(await git(["rev-parse", "--git-path", name])));
        if (!existsSync(dir)) continue;
        const read = async (file: string) => {
          try {
            const handle = await open(join(dir, file), constants.O_RDONLY | constants.O_NOFOLLOW);
            try {
              const buffer = Buffer.alloc(1024 * 1024);
              const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
              return buffer.subarray(0, bytesRead).toString("utf8");
            } finally { await handle.close(); }
          } catch { return null; }
        };
        const sha = (value: string | null) => value !== null && SHA.test(value.trim()) ? value.trim() : null;
        const todo = name === "rebase-merge" ? await read("git-rebase-todo") : "";
        const picksOnly = todo !== null && todo.split("\n").every((line) => {
          const trimmed = line.trim();
          return trimmed === "" || trimmed.startsWith("#") || /^(?:pick|p) [0-9a-f]{4,64}(?: .*)?$/.test(trimmed);
        });
        return { onto: sha(await read("onto")), origHead: sha(await read("orig-head")), picksOnly };
      }
      return null;
    },

    /** Removes `path` from the index and work tree (resolving a conflict as "deleted"). */
    async rm(path: string): Promise<void> {
      await git(["rm", "-q", "--ignore-unmatch", "--", pathspec(path)], { literal: true });
    },

    /** Continues after the caller staged every resolution; a commit left empty by its resolution is skipped. */
    async rebaseContinue(): Promise<RebaseResult> {
      if ((await conflictPaths()).length > 0) throw new GitError("GIT_SYNC_GIT_FAILED");
      const empty = (await git(["diff", "--cached", "--quiet"], { ok: [0, 1] })).code === 0;
      const result = await git(empty ? ["rebase", "--skip"] : ["rebase", "--continue"], { ok: [0, 1, 128] });
      return rebaseOutcome(result);
    },

    async rebaseAbort(): Promise<void> { await git(["rebase", "--abort"]); },
    async mergeAbort(): Promise<void> { await git(["merge", "--abort"]); },
    rebaseInProgress,
    async mergeInProgress(): Promise<boolean> {
      return (await git(["rev-parse", "-q", "--verify", "MERGE_HEAD"], { ok: [0, 1] })).code === 0;
    },

    /** Moves `paths` (tracked or untracked) aside; false when there was nothing to stash. */
    async stashPush(paths: readonly string[], message: string): Promise<boolean> {
      if (paths.length === 0) return false;
      const before = await optional(["rev-parse", "-q", "--verify", "refs/stash"]);
      await git(["stash", "push", "--include-untracked", "-m", message, "--pathspec-from-file=-", "--pathspec-file-nul"],
        { input: nul(paths.map(pathspec)), literal: true });
      return await optional(["rev-parse", "-q", "--verify", "refs/stash"]) !== before;
    },

    /**
     * Pops the newest stash entry whose message is `message`; false when none exists. A pop that conflicts keeps
     * the entry and throws `GIT_SYNC_STASH_CONFLICT`.
     */
    async stashPop(message: string): Promise<boolean> {
      const list = (await git(["stash", "list", "--format=%gd%x00%gs%x00"])).stdout.toString("utf8").split("\0");
      let entry: string | undefined;
      for (let index = 0; index + 1 < list.length; index += 2) {
        const subject = list[index + 1]!;
        if (subject === message || subject.endsWith(`: ${message}`)) { entry = list[index]!.trim(); break; }
      }
      if (!entry || !/^stash@\{\d+\}$/.test(entry)) return false;
      const result = await git(["stash", "pop", entry], { ok: [0, 1] });
      if (result.code !== 0) throw new GitError("GIT_SYNC_STASH_CONFLICT");
      return true;
    },

    /** Creates `refs/densemble/backup/*` (never moves an existing one). */
    async updateRef(name: string, sha: string): Promise<void> {
      if (!name.startsWith(BACKUP_PREFIX) || !isValidBranch(name.slice("refs/".length)) || !SHA.test(sha)) {
        throw new GitError("GIT_SYNC_FORBIDDEN_ARGS");
      }
      await git(["update-ref", "-m", "densemble backup", name, sha, ""]);
    },

    async listBackups(): Promise<string[]> {
      return text(await git(["for-each-ref", "--format=%(refname)", BACKUP_PREFIX])).split("\n").filter(Boolean);
    },

    /** Staged additions and changes (no renames): path and the index blob id, for the pre-commit secret scan. */
    async stagedBlobs(): Promise<{ path: string; id: string }[]> {
      const fields = (await git(["diff", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", "--diff-filter=AMT"]))
        .stdout.toString("utf8").split("\0");
      const entries: { path: string; id: string }[] = [];
      for (let index = 0; index + 1 < fields.length; index += 2) {
        const id = /^:\d+ (\d+) [0-9a-f]+ ([0-9a-f]+) [AMT]$/.exec(fields[index]!);
        // Gitlinks (mode 160000) have no content here.
        if (id && id[1] !== "160000" && SHA.test(id[2]!)) entries.push({ path: fields[index + 1]!, id: id[2]! });
      }
      return entries;
    },

    /** Every object `push` would send (`<remote>..HEAD`), with the path it was listed under (trees and blobs). */
    async outgoingObjects(): Promise<{ id: string; path: string }[]> {
      const lines = text(await git(["rev-list", "--objects", `${remoteRef}..HEAD`, "--"])).split("\n");
      return lines.flatMap((line) => {
        const match = /^([0-9a-f]{40}(?:[0-9a-f]{24})?) (.+)$/.exec(line);
        return match ? [{ id: match[1]!, path: match[2]! }] : [];
      });
    },

    /**
     * Contents of these blob ids: a Buffer, or "large" over `maxBytes` (not read). Ids that are not blobs (trees)
     * are left out. Read through `cat-file --batch` in bounded groups.
     */
    async readBlobs(ids: readonly string[], maxBytes: number): Promise<Map<string, Buffer | "large">> {
      const unique = [...new Set(ids)].filter((id) => SHA.test(id));
      const result = new Map<string, Buffer | "large">();
      if (unique.length === 0) return result;
      const check = text(await git(["cat-file", "--batch-check"], { input: Buffer.from(unique.map((id) => `${id}\n`).join("")) })).split("\n");
      const small: { id: string; size: number }[] = [];
      for (const line of check) {
        const match = /^([0-9a-f]+) blob (\d+)$/.exec(line);
        if (!match) continue;
        const size = Number(match[2]);
        if (size > maxBytes) result.set(match[1]!, "large");
        else small.push({ id: match[1]!, size });
      }
      const GROUP = 64 * 1024 * 1024;
      for (let start = 0; start < small.length;) {
        let total = 0;
        let end = start;
        while (end < small.length && (end === start || total + small[end]!.size <= GROUP)) { total += small[end]!.size; end += 1; }
        const group = small.slice(start, end);
        const output = (await git(["cat-file", "--batch"], { input: Buffer.from(group.map(({ id }) => `${id}\n`).join("")),
          max: total + group.length * 200 + 1024 })).stdout;
        let offset = 0;
        for (const { id, size } of group) {
          const newline = output.indexOf(10, offset);
          if (newline < 0) throw new GitError("GIT_SYNC_GIT_FAILED");
          const header = output.subarray(offset, newline).toString("utf8");
          if (header !== `${id} blob ${size}`) throw new GitError("GIT_SYNC_GIT_FAILED");
          result.set(id, output.subarray(newline + 1, newline + 1 + size));
          offset = newline + 1 + size + 1;
        }
        start = end;
      }
      return result;
    },

    /** Paths that differ between `HEAD` and the fetched remote branch (no renames). */
    async changedUpstream(): Promise<string[]> {
      return (await git(["diff", "--name-only", "-z", "--no-renames", "HEAD", remoteRef, "--"])).stdout.toString("utf8").split("\0").filter(Boolean);
    },

    /** `path` is ignored by the repository's ignore rules; a path Git cannot judge counts as ignored (kept local). */
    async isIgnored(path: string): Promise<boolean> {
      return (await git(["check-ignore", "-q", "--no-index", "--stdin", "-z"], { ok: [0, 1, 128], input: nul([pathspec(path)]) })).code !== 1;
    },

    /** Stash entries whose message is `message` (newest first). */
    async stashCount(message: string): Promise<number> {
      const list = (await git(["stash", "list", "--format=%gd%x00%gs%x00"])).stdout.toString("utf8").split("\0");
      let count = 0;
      for (let index = 0; index + 1 < list.length; index += 2) {
        const subject = list[index + 1]!;
        if (subject === message || subject.endsWith(`: ${message}`)) count += 1;
      }
      return count;
    },

    /** Exactly `git push -- <url> HEAD:refs/heads/<branch>`: never forced; a rejection is an error, never retried here. */
    async push(): Promise<void> {
      const argv = ["push", "--", url, `HEAD:refs/heads/${branch}`];
      assertSafePush(argv);
      await git(argv, { op: "push" });
    },
  };
}
