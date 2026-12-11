import { posix } from "node:path";

/**
 * Lexical Git guard for agent tool calls (FR-019, FR-020). It parses shell text into simple commands and refuses
 * history-destroying Git/GitHub actions everywhere, and anything but reading history in a Densemble-synced root.
 * It stops ordinary and mistaken commands and the one-liner escapes a reviewer proved, not a determined escape (a
 * script file the agent writes and runs); Densemble's own sync code and the repository's branch protection are the
 * hard boundaries.
 *
 * Decisions (contract `git-guard.md`, "Hardening"):
 * - Secret contents (key files, protected dirs) are refused through any ANCESTOR for commands that read, archive,
 *   copy or move whole trees (`grep -r`, `rg`, `tar`, `cp -r`, `find … -exec`, engine `Grep`). Listing names stays allowed.
 * - Recursive READS over a synced root (`grep -r TODO .`) stay allowed although they read `<root>/.git`: reading
 *   `.git` exposes nothing secret; writing into it, and the key, are what matter.
 * - A command name the guard cannot read (`$CMD`, `${x}t`, `$(…)`), a computed `sh -c`/`eval`/`-c` program, and a
 *   script piped or substituted into a shell or interpreter (`… | sh`, `bash <(…)`) are refused everywhere.
 * - Near a synced root: computed arguments of writing commands, `.git`-matching globs and find predicates, links,
 *   dot-globbing and inline interpreter code that spells `.git` or runs commands are refused (see each rule).
 */
export type GitGuardCode = "TOOL_GIT_DESTRUCTIVE_REJECTED" | "TOOL_GIT_SYNCED_WORKSPACE_REJECTED";
export interface GitGuardRefusal { code: GitGuardCode; reason: string }
export interface GitProtection {
  gitRoots(): readonly string[];
  secretFiles(): readonly string[];
  /** Directories no agent may touch (e.g. `runtimeDataPath/modules/git-sync`). */
  protectedDirs?(): readonly string[];
}
export interface GitProtectionPaths { gitRoots?: readonly string[]; secretFiles?: readonly string[]; protectedDirs?: readonly string[] }
export interface GitGuardOptions { cwd?: string | readonly string[] | undefined; protection?: GitProtection | undefined }

/** A mutable holder: the integrator updates it when module settings resolve; engines read it on every call. */
export function staticGitProtection(paths: GitProtectionPaths = {}): GitProtection & { set(paths: GitProtectionPaths): void } {
  let current = { gitRoots: [...paths.gitRoots ?? []], secretFiles: [...paths.secretFiles ?? []], protectedDirs: [...paths.protectedDirs ?? []] };
  return {
    gitRoots: () => current.gitRoots, secretFiles: () => current.secretFiles, protectedDirs: () => current.protectedDirs,
    set(next) {
      current = { gitRoots: [...next.gitRoots ?? current.gitRoots], secretFiles: [...next.secretFiles ?? current.secretFiles],
        protectedDirs: [...next.protectedDirs ?? current.protectedDirs] };
    },
  };
}

const destructive: GitGuardRefusal = { code: "TOOL_GIT_DESTRUCTIVE_REJECTED",
  reason: "Небезпечна дія з Git заборонена в Densemble: вона може знищити історію репозиторію." };
const synced: GitGuardRefusal = { code: "TOOL_GIT_SYNCED_WORKSPACE_REJECTED",
  reason: "Git у цьому workspace веде Densemble: агентам дозволено лише читати історію." };
const secret: GitGuardRefusal = { code: "TOOL_GIT_SYNCED_WORKSPACE_REJECTED",
  reason: "Доступ до ключа репозиторію або службових даних синхронізації заборонено." };

const shellTools = new Set(["Bash", "bash", "shell"]);
const searchTools = new Set(["Grep", "grep", "rg", "search"]);
const writeTools = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit", "edit", "create", "apply_patch", "write"]);
const pathKeys = ["path", "file_path", "notebook_path", "fileName", "resolvedPath", "directory", "dir"];
const readOnlyGit = new Set(["status", "log", "diff", "show", "blame", "grep", "ls-files", "shortlog", "rev-parse", "describe", "cat-file"]);
const shells = new Set(["bash", "sh", "zsh", "dash", "ksh", "mksh", "ash", "fish", "tcsh", "csh"]);
const interpreter = /^(python[0-9.]*|node|nodejs|deno|bun|perl|ruby|php|osascript|lua|rscript|pwsh)$/;
const exemptAfter = new Set(["-path", "-ipath", "-name", "-iname", "-wholename", "-iwholename", "-regex", "-iregex",
  "--exclude", "--exclude-dir", "-g", "--glob", "--iglob", "--ignore", "--ignore-dir"]);
const readers = new Set(["cat", "head", "tail", "less", "more", "grep", "egrep", "fgrep", "rg", "wc", "diff", "file", "stat", "ls", "git", "bat"]);
const mentionsGit = (text: string) => /\b(git|gh)\b/i.test(text);
const MAX_DEPTH = 8;

// ---- Shell parsing ---------------------------------------------------------------------------------------

/** `pattern` keeps glob syntax with quoted metacharacters escaped; `tail` is the literal text after the last expansion. */
interface Word { value: string; pattern: string; glob: boolean; dynamic: boolean; head: string; tail: string }
/** `pipeIn`/`pipeOut`: the command reads its stdin from, or writes its stdout to, a pipe. */
interface Command { words: Word[]; redirects: { op: string; target: Word }[]; pipeIn: boolean; pipeOut: boolean }
interface Parsed { commands: Command[]; data: string[] }

const boundary = new Set([" ", "\t", "\r", "\n", ";", "&", "|", "(", ")", "<", ">"]);
const meta = new Set(["*", "?", "[", "]", "{", "}", ",", "\\", "(", ")"]);

class Syntax extends Error {}

function parseShell(src: string, depth = 0): Parsed | null {
  if (depth > MAX_DEPTH) return null;
  const parsed: Parsed = { commands: [], data: [] };
  try {
    const end = parseList(src, 0, null, parsed, depth);
    return end === src.length ? parsed : null;
  } catch (error) {
    if (error instanceof Syntax) return null;
    throw error;
  }
}

/** Parses until `close` (an unconsumed `)` or backtick) and returns its index; nested commands run first, so go first. */
function parseList(src: string, start: number, close: ")" | "`" | null, out: Parsed, depth: number): number {
  if (depth > MAX_DEPTH) throw new Syntax();
  let i = start;
  let words: Word[] = [];
  let redirects: Command["redirects"] = [];
  let paren = 0;
  let pipeIn = false;
  const heredocs: { delim: string; strip: boolean; quoted: boolean }[] = [];
  const flush = (pipeOut = false) => {
    if (words.length || redirects.length) { out.commands.push({ words, redirects, pipeIn, pipeOut }); pipeIn = false; }
    words = []; redirects = [];
  };
  const word = (): Word => {
    const result = readWord(src, i, out, depth, close === "`");
    i = result.end;
    return result.word;
  };
  while (i < src.length) {
    const c = src[i]!;
    if (c === "\n") {
      flush(); i++;
      for (const doc of heredocs.splice(0)) i = readHeredoc(src, i, doc, out, depth);
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") { i++; continue; }
    if (c === "\\" && src[i + 1] === "\n") { i += 2; continue; }
    if (c === "#") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "`" && close === "`") { if (paren) throw new Syntax(); flush(); return i; }
    if (c === ")") {
      flush(); i++;
      if (paren) { paren--; continue; }
      if (close === ")") return i - 1;
      continue; // a `case` pattern; bash itself rejects a stray `)`
    }
    if (c === "(") { flush(); paren++; i++; continue; }
    if (c === "&" && src[i + 1] === ">") i++;
    else if (c === "|" && src[i + 1] !== "|") { flush(true); pipeIn = true; i += src[i + 1] === "&" ? 2 : 1; continue; }
    else if (c === ";" || c === "&" || c === "|") { flush(); pipeIn = false; i += c === "|" ? 2 : 1; continue; }
    const fd = /^\d*(?=[<>])/.exec(src.slice(i, i + 12));
    if (fd && (src[i] === "<" || src[i] === ">" || fd[0].length)) {
      i += fd[0].length;
      if ((src[i] === "<" || src[i] === ">") && src[i + 1] === "(") {
        const end = parseList(src, i + 2, ")", out, depth + 1);
        if (src[end] !== ")") throw new Syntax();
        words.push({ value: src.slice(i, end + 1), pattern: "", glob: false, dynamic: true, head: "", tail: "" });
        i = end + 1;
        continue;
      }
      if (src.startsWith("<<<", i)) {
        i += 3; skipBlank();
        out.data.push(word().value);
        continue;
      }
      if (src.startsWith("<<", i)) {
        i += 2;
        const strip = src[i] === "-";
        if (strip) i++;
        skipBlank();
        const from = i;
        const delim = word();
        heredocs.push({ delim: delim.value, strip, quoted: /['"\\]/.test(src.slice(from, i)) });
        continue;
      }
      const op = /^(<>|>>|>\||>&|<&|>|<)/.exec(src.slice(i))![0];
      i += op.length; skipBlank();
      const target = word();
      if (!(op.endsWith("&") && /^(\d+|-)$/.test(target.value))) redirects.push({ op, target });
      continue;
    }
    words.push(word());
  }
  if (close || paren || heredocs.length) {
    // An unterminated heredoc at the very end is read to the end of input, as bash does.
    if (close || paren) throw new Syntax();
    for (const doc of heredocs.splice(0)) i = readHeredoc(src, i, doc, out, depth);
  }
  flush();
  return i;

  function skipBlank(): void { while (src[i] === " " || src[i] === "\t") i++; }
}

function readHeredoc(src: string, start: number, doc: { delim: string; strip: boolean; quoted: boolean }, out: Parsed, depth: number): number {
  let i = start;
  const lines: string[] = [];
  while (i <= src.length) {
    const next = src.indexOf("\n", i);
    const end = next < 0 ? src.length : next;
    const line = src.slice(i, end);
    i = end + 1;
    if ((doc.strip ? line.replace(/^\t+/, "") : line) === doc.delim) break;
    lines.push(line);
    if (next < 0) break;
  }
  const body = lines.join("\n");
  out.data.push(body);
  // An unquoted heredoc runs its command substitutions whatever command reads it.
  if (!doc.quoted) substitutions(body, out, depth);
  return Math.min(i, src.length);
}

function substitutions(text: string, out: Parsed, depth: number): void {
  for (let k = 0; k < text.length; k++) {
    if (text[k] === "\\") { k++; continue; }
    const open = text[k] === "`" ? 1 : text[k] === "$" && text[k + 1] === "(" ? 2 : 0;
    if (!open) continue;
    try { k = parseList(text, k + open, open === 1 ? "`" : ")", out, depth + 1); } catch (error) { if (!(error instanceof Syntax)) throw error; return; }
  }
}

function readWord(src: string, start: number, out: Parsed, depth: number, backtick = false): { word: Word; end: number } {
  const word: Word = { value: "", pattern: "", glob: false, dynamic: false, head: "", tail: "" };
  let i = start;
  const literal = (ch: string, quoted: boolean) => {
    word.value += ch;
    const escaped = quoted && meta.has(ch) ? `\\${ch}` : ch;
    word.pattern += escaped; word.tail += escaped;
    if (!quoted && (ch === "*" || ch === "?" || ch === "[" || ch === "{")) word.glob = true;
  };
  const expansion = (text: string) => {
    if (!word.dynamic) word.head = word.pattern;
    word.value += text; word.pattern += text; word.dynamic = true; word.tail = "";
  };
  const substitution = (from: number, open: number, close: ")" | "`"): number => {
    const end = parseList(src, from + open, close, out, depth + 1);
    if (src[end] !== close) throw new Syntax();
    expansion(src.slice(from, end + 1));
    return end + 1;
  };
  const dollar = (quoted: boolean): void => {
    const next = src[i + 1];
    if (next === "(") { i = substitution(i, 2, ")"); return; }
    if (next === "{") {
      let level = 1;
      let k = i + 2;
      while (k < src.length && level) {
        const ch = src[k]!;
        if (ch === "\\") k += 2;
        else if (ch === "'" && !quoted) { const end = src.indexOf("'", k + 1); if (end < 0) throw new Syntax(); k = end + 1; }
        else if (ch === "$" && src[k + 1] === "(") { const end = parseList(src, k + 2, ")", out, depth + 1); if (src[end] !== ")") throw new Syntax(); k = end + 1; }
        else if (ch === "`") { const end = parseList(src, k + 1, "`", out, depth + 1); if (src[end] !== "`") throw new Syntax(); k = end + 1; }
        else { if (ch === "{") level++; else if (ch === "}") level--; k++; }
      }
      if (level) throw new Syntax();
      expansion(src.slice(i, k)); i = k; return;
    }
    const name = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9?#@*$!-])/.exec(src.slice(i + 1));
    if (name) { expansion(src.slice(i, i + 1 + name[0].length)); i += 1 + name[0].length; return; }
    literal("$", quoted); i++;
  };
  while (i < src.length) {
    const c = src[i]!;
    // `*(D)`, `.!(x)`, `@(a|b)`: a zsh glob qualifier or bash extglob may match `.git`. The group is still parsed
    // as commands (zsh `=(cmd)` runs them), and `name()` stays a function definition.
    if (c === "(" && word.value && src[i + 1] !== ")" && !backtick) {
      const end = parseList(src, i + 1, ")", out, depth + 1);
      if (src[end] !== ")") throw new Syntax();
      word.value += src.slice(i, end + 1); word.pattern += src.slice(i, end + 1); word.tail += src.slice(i, end + 1); word.glob = true;
      i = end + 1; continue;
    }
    if (boundary.has(c) || (backtick && c === "`")) break;
    if (c === "\\") {
      if (src[i + 1] === "\n") { i += 2; continue; }
      if (i + 1 >= src.length) throw new Syntax();
      literal(src[i + 1]!, true); i += 2; continue;
    }
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) throw new Syntax();
      for (const ch of src.slice(i + 1, end)) literal(ch, true);
      i = end + 1; continue;
    }
    if (c === "$" && src[i + 1] === "'") {
      let k = i + 2;
      let text = "";
      for (; k < src.length && src[k] !== "'"; k++) {
        if (src[k] !== "\\") { text += src[k]; continue; }
        const rest = src.slice(k + 1);
        const hex = /^x([0-9a-fA-F]{1,2})/.exec(rest) ?? /^u([0-9a-fA-F]{1,4})/.exec(rest);
        const oct = /^([0-7]{1,3})/.exec(rest);
        if (hex) { text += String.fromCodePoint(parseInt(hex[1]!, 16)); k += hex[0].length; }
        else if (oct) { text += String.fromCodePoint(parseInt(oct[1]!, 8)); k += oct[0].length; }
        else { const ch = src[k + 1] ?? ""; text += ({ n: "\n", t: "\t", r: "\r", e: "\x1b", a: "\x07" } as Record<string, string>)[ch] ?? ch; k++; }
      }
      if (k >= src.length) throw new Syntax();
      for (const ch of text) literal(ch, true);
      i = k + 1; continue;
    }
    if (c === '"' || (c === "$" && src[i + 1] === '"')) {
      i += c === "$" ? 2 : 1;
      for (;;) {
        if (i >= src.length) throw new Syntax();
        const ch = src[i]!;
        if (ch === '"') { i++; break; }
        if (ch === "\\") {
          const next = src[i + 1];
          if (next === "\n") { i += 2; continue; }
          if (next === "$" || next === "`" || next === '"' || next === "\\") { literal(next, true); i += 2; continue; }
          literal("\\", true); i++; continue;
        }
        if (ch === "$") { dollar(true); continue; }
        if (ch === "`") { i = substitution(i, 1, "`"); continue; }
        literal(ch, true); i++;
      }
      continue;
    }
    if (c === "$") { dollar(false); continue; }
    if (c === "`") { i = substitution(i, 1, "`"); continue; }
    if (c === "~" && (word.value === "" || /[=:]$/.test(word.value)) && /^(?:[/:\s;&|)]|$)/.test(src.slice(i + 1, i + 2))) {
      expansion("~"); i++; continue;
    }
    literal(c, false); i++;
  }
  return { word, end: i };
}

/** Parses data that may or may not be a script; lines that do not parse are skipped. */
function lenient(text: string, depth: number): Parsed {
  const whole = parseShell(text, depth);
  if (whole) return whole;
  const parsed: Parsed = { commands: [], data: [] };
  for (const line of text.split("\n")) {
    const part = parseShell(line, depth);
    if (part) { parsed.commands.push(...part.commands); parsed.data.push(...part.data); }
  }
  return parsed;
}

/** String literals of an inline interpreter program, plus literal arrays joined as argv (`["git","push","-f"]`). */
function literals(code: string): string[] {
  const found: string[] = [];
  for (const match of code.matchAll(/'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)) {
    found.push((match[1] ?? match[2] ?? match[3] ?? "").replace(/\\(.)/g, "$1"));
  }
  for (const match of code.matchAll(/\[\s*((?:(?:'[^']*'|"[^"]*")\s*,\s*)*(?:'[^']*'|"[^"]*"))\s*,?\s*\]/g)) {
    found.push([...match[1]!.matchAll(/'([^']*)'|"([^"]*)"/g)].map((item) => `'${(item[1] ?? item[2] ?? "").replaceAll("'", "")}'`).join(" "));
  }
  return found;
}

// ---- Paths ------------------------------------------------------------------------------------------------

/** `secret`: a key file or protected directory (its contents are secret); `git`: a synced root's `.git`. */
interface Target { segs: string[]; prefix: boolean; refusal: GitGuardRefusal; kind: "secret" | "git" }
interface Ctx {
  roots: string[]; targets: Target[]; cwds: string[]; unknownCwd: boolean; stdinExec: boolean; text: string; depth: number;
  /** Shell variables assigned in the script: literal values, or null when computed (`$(…)`, `read`). Shared by copies. */
  vars: Map<string, string[] | null>;
  /** The command reads from / writes to a pipe; `fedGit`/`feedsGit`: its input / output may list paths inside `.git`. */
  pipeIn: boolean; pipeOut: boolean; fedGit: boolean; feedsGit: boolean;
  /** An interpreter (not a shell) reads its program from a heredoc inside a synced root. */
  stdinRisk: boolean;
}

const segments = (path: string) => path.split("/").filter((part) => part && part !== ".");
const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
// macOS volumes are case-insensitive by default: `.GIT/config` is the same file.
const within = (path: string, root: string) => {
  const a = path.toLowerCase();
  const b = root.toLowerCase().replace(/\/+$/, "");
  return a === b || a.startsWith(`${b}/`);
};

function segmentMatch(pattern: string, literal: string): boolean {
  // A zsh qualifier or extglob group (`*(D)`, `.!(x)`) can match anything, dot files included.
  if (/(^|[^\\])\(/.test(pattern)) return true;
  if (!/[*?[\\]/.test(pattern)) return pattern.toLowerCase() === literal.toLowerCase();
  // An unquoted glob does not match a leading dot unless the pattern spells it.
  if (literal.startsWith(".") && !pattern.startsWith(".") && !pattern.startsWith("\\.")) return false;
  let source = "";
  for (let k = 0; k < pattern.length; k++) {
    const ch = pattern[k]!;
    if (ch === "\\") { source += escapeRe(pattern[++k] ?? ""); continue; }
    if (ch === "*") source += ".*";
    else if (ch === "?") source += ".";
    else if (ch === "[") {
      const end = pattern.indexOf("]", k + 2);
      if (end < 0) { source += "\\["; continue; }
      const body = pattern.slice(k + 1, end).replace(/^!/, "^").replaceAll("\\", "\\\\");
      source += `[${body}]`; k = end;
    } else source += escapeRe(ch);
  }
  try { return new RegExp(`^${source}$`, "is").test(literal); } catch { return true; }
}

/** Does the (possibly glob) path `pattern` name `target`, or (for a directory target) anything inside it? */
function hits(pattern: readonly string[], target: readonly string[], prefix: boolean): boolean {
  if (!target.length) return prefix || pattern.every((part) => part === "**");
  const [head, ...rest] = pattern;
  if (head === undefined) return false;
  if (head === "**") return hits(rest, target, prefix) || (!target[0]!.startsWith(".") && hits(pattern, target.slice(1), prefix));
  return segmentMatch(head, target[0]!) && hits(rest, target.slice(1), prefix);
}

function braces(pattern: string, limit = 32): string[] {
  for (let k = 0; k < pattern.length; k++) {
    if (pattern[k] === "\\") { k++; continue; }
    if (pattern[k] !== "{") continue;
    let level = 0;
    let end = -1;
    const commas: number[] = [];
    for (let j = k; j < pattern.length; j++) {
      if (pattern[j] === "\\") { j++; continue; }
      if (pattern[j] === "{") level++;
      else if (pattern[j] === "}" && !--level) { end = j; break; }
      else if (pattern[j] === "," && level === 1) commas.push(j);
    }
    if (end < 0 || !commas.length) continue;
    const result: string[] = [];
    let from = k + 1;
    for (const stop of [...commas, end]) {
      for (const expanded of braces(pattern.slice(0, k) + pattern.slice(from, stop) + pattern.slice(end + 1), limit)) {
        result.push(expanded);
        if (result.length >= limit) return result;
      }
      from = stop + 1;
    }
    return result;
  }
  return [pattern];
}

/** Absolute (possibly glob) paths a word may name, and suffixes of paths behind an unknown prefix. */
function locations(word: Word, cwds: readonly string[], unknown: boolean): { paths: string[]; tails: string[] } {
  const paths: string[] = [];
  const tails: string[] = [];
  const add = (text: string) => {
    for (const variant of braces(text)) {
      if (variant.startsWith("/")) paths.push(posix.resolve(variant));
      else if (unknown) tails.push(`/${variant}`);
      else for (const cwd of cwds) paths.push(posix.resolve(cwd, variant));
    }
  };
  if (word.dynamic) {
    if (word.tail.startsWith("/")) tails.push(word.tail);
    // A literal directory before the expansion (`.git/$X`) still locates the result.
    const head = word.head.slice(0, word.head.lastIndexOf("/") + 1);
    if (head) add(head);
    return { paths, tails };
  }
  if (!word.pattern) return { paths, tails };
  add(word.pattern);
  const option = /^(?:-[^=]*|[A-Za-z_][A-Za-z0-9_]*)=(.+)$/.exec(word.pattern);
  if (option) add(option[1]!);
  // `curl -F f=@/key`, `-d @/key`, `-i/key`, `a,/key`: an absolute path glued to an option or a list.
  for (const match of word.pattern.matchAll(/(?:^-[A-Za-z]|[=@,:])(\/[^,]*)/g)) add(match[1]!);
  return { paths, tails };
}

/** Does `pattern` name `target` or an ancestor of it? `skipHidden`: the tool does not descend into dot entries. */
function covers(pattern: readonly string[], target: readonly string[], skipHidden = false): boolean {
  if (!pattern.length) return !skipHidden || !target.some((part) => part.startsWith("."));
  if (!target.length) return pattern.every((part) => part === "**");
  const [head, ...rest] = pattern;
  if (head === "**") return covers(rest, target, skipHidden) || covers(pattern, target.slice(1), skipHidden);
  return segmentMatch(head!, target[0]!) && covers(rest, target.slice(1), skipHidden);
}

const substitution = (value: string) => /\$\(|`|[<>]\(/.test(value);

/**
 * The word itself plus its forms with script variables substituted (`d=/key/dir; grep -r . $d`). `computed`: it uses
 * command substitution or a variable whose value was computed, so no lexical check can know what it names.
 */
function expandVars(word: Word, ctx: Ctx): { words: Word[]; computed: boolean } {
  if (!word.dynamic) return { words: [word], computed: false };
  if (substitution(word.value)) return { words: [word], computed: true };
  let texts = [word.value];
  let resolved = true;
  let computed = false;
  for (const match of word.value.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const values = ctx.vars.get(match[1] ?? match[2]!);
    if (values === null) computed = true;
    if (!values) { resolved = false; continue; }
    texts = texts.flatMap((text) => values.map((value) => text.split(match[0]).join(value))).slice(0, 16);
  }
  const words = [word];
  if (resolved) for (const text of texts) if (!text.includes("$")) words.push(literalWord(text, true));
  return { words, computed };
}

/** Records `NAME=value` (and `for NAME in …`, `read NAME`) so later words can be expanded; computed values become null. */
function recordVar(name: string, values: readonly Word[] | null, ctx: Ctx): void {
  let next: string[] | null = [];
  for (const word of values ?? []) {
    const expanded = expandVars(word, ctx);
    if (expanded.computed) { next = null; break; }
    const literal = expanded.words.filter((item) => !item.dynamic).map((item) => item.value);
    if (!literal.length) { next = null; break; }
    next.push(...literal);
  }
  if (!values) next = null;
  const previous = ctx.vars.get(name);
  ctx.vars.set(name, previous === null || next === null ? null : [...(previous ?? []), ...next].slice(0, 16));
}

function tailSegments(tail: string): string[] {
  const parts = segments(tail);
  const up = parts.lastIndexOf("..");
  return up < 0 ? parts : parts.slice(up + 1);
}

function protectedPath(input: Word, ctx: Ctx, cwds: readonly string[], unknown: boolean): GitGuardRefusal | null {
  if (!ctx.targets.length) return null;
  for (const word of expandVars(input, ctx).words) {
    const hit = protectedLocation(word, ctx, cwds, unknown);
    if (hit) return hit;
  }
  return null;
}

function protectedLocation(word: Word, ctx: Ctx, cwds: readonly string[], unknown: boolean): GitGuardRefusal | null {
  const { paths, tails } = locations(word, cwds, unknown);
  for (const target of ctx.targets) {
    if (paths.some((path) => hits(segments(path), target.segs, target.prefix))) return target.refusal;
    for (const tail of tails.map(tailSegments).filter((parts) => parts.length)) {
      for (let k = 0; k < target.segs.length; k++) if (hits(tail, target.segs.slice(k), target.prefix)) return target.refusal;
    }
  }
  return null;
}

/**
 * Does the word name a protected target or an ANCESTOR of one (for commands that read or copy whole trees)?
 * Only `kinds` targets count: recursive reads over a synced root (which include `<root>/.git`) stay allowed,
 * because reading `.git` exposes nothing secret; the key and the sync data do.
 */
function coveredTarget(input: Word, ctx: Ctx, cwds: readonly string[], unknown: boolean,
  kinds: readonly Target["kind"][] = ["secret"], skipHidden = false): GitGuardRefusal | null {
  const targets = ctx.targets.filter((target) => kinds.includes(target.kind));
  for (const word of expandVars(input, ctx).words) {
    const { paths, tails } = locations(word, cwds, unknown);
    for (const target of targets) {
      if (paths.some((path) => covers(segments(path), target.segs, skipHidden) || hits(segments(path), target.segs, target.prefix))) return target.refusal;
      // Behind an unknown prefix, require two matching segments so a bare `$X/data` does not trip on a common name.
      for (const tail of tails.map(tailSegments).filter((parts) => parts.length >= 2)) {
        for (let k = 0; k < target.segs.length; k++) if (covers(tail, target.segs.slice(k), skipHidden)) return target.refusal;
      }
    }
  }
  return null;
}

const configFile = /(?:^|\/)(?:\.git\/config|\.gitconfig|\.config\/git\/config)$/i;
/** A Git config file written directly could define an alias that hides a force push. */
function configWrite(word: Word, cwds: readonly string[], unknown: boolean): GitGuardRefusal | null {
  const { paths, tails } = locations(word, cwds, unknown);
  return [...paths, ...tails].some((path) => configFile.test(path)) ? destructive : null;
}

// ---- Commands ---------------------------------------------------------------------------------------------

function analyzeScript(text: string, ctx: Ctx, strict: boolean): GitGuardRefusal | null {
  if (ctx.depth > MAX_DEPTH) return mentionsGit(text) ? destructive : null;
  const parsed = strict ? parseShell(text, ctx.depth) : lenient(text, ctx.depth);
  // Fail closed: shell that cannot be read and mentions Git is refused.
  if (!parsed) return mentionsGit(text) ? destructive : null;
  const inner: Ctx = { ...ctx, cwds: [...ctx.cwds], text, stdinExec: false, stdinRisk: false, feedsGit: false };
  for (const command of parsed.commands) {
    const hit = commandRefusal(command, inner);
    if (hit) return hit;
  }
  // An interpreter in a synced root reads its program from a heredoc: the same inline-code rules apply.
  if (inner.stdinRisk && parsed.data.some((item) => inlineRisk(item))) return synced;
  if (!inner.stdinExec) return null;
  // A shell or interpreter reads a script from stdin/heredoc/file: any data or argument may be that script.
  const nested: Ctx = { ...inner, depth: inner.depth + 1 };
  for (const item of [...parsed.data, ...parsed.commands.flatMap((command) => command.words.map((word) => word.value))]) {
    if (!mentionsGit(item) && !item.includes("/")) continue;
    const hit = analyzeScript(item, nested, false) ?? programRefusal(item, nested);
    if (hit) return hit;
  }
  return null;
}

/** Folds adjacent string literals (`"gi" + "t push -f"`, Perl `"gi"."t"`, Python `"gi" "t"`) into one. */
const fold = (code: string) => code.replace(/"(?:\s*(?:\+|\.\.?)\s*|\s+)"/g, "").replace(/'(?:\s*(?:\+|\.\.?)\s*|\s+)'/g, "");

function programRefusal(code: string, ctx: Ctx): GitGuardRefusal | null {
  for (const literal of literals(fold(code))) {
    const hit = analyzeScript(literal, { ...ctx, depth: ctx.depth + 1 }, false);
    if (hit) return hit;
  }
  return null;
}

function commandRefusal(command: Command, ctx: Ctx): GitGuardRefusal | null {
  ctx.pipeIn = command.pipeIn; ctx.pipeOut = command.pipeOut;
  ctx.fedGit = command.pipeIn && ctx.feedsGit; ctx.feedsGit = false;
  for (const { op, target } of command.redirects) {
    const hit = protectedPath(target, ctx, ctx.cwds, ctx.unknownCwd) ?? (op.includes(">") ? configWrite(target, ctx.cwds, ctx.unknownCwd) : null);
    if (hit) return hit;
    // `echo x >> "$(…)/config"` in a synced root could name `.git/config`.
    if (op.includes(">") && expandVars(target, ctx).computed && touchesSynced([target], ctx, ctx.cwds, ctx.unknownCwd)) return synced;
  }
  // A filter between a `.git` listing and its consumer (`find . | grep x | xargs …`) passes the paths on.
  if (ctx.fedGit && command.pipeOut) ctx.feedsGit = true;
  return wordsRefusal(command.words, ctx, ctx.cwds, ctx.unknownCwd, true);
}

const assignmentPattern = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
function assignmentRefusal(word: Word, ctx: Ctx, cwds: readonly string[]): GitGuardRefusal | null {
  const eq = word.value.indexOf("=");
  const name = word.value.slice(0, eq).replace(/\+$/, "");
  const value = word.value.slice(eq + 1);
  if (/^GIT_CONFIG_(PARAMETERS|KEY_\d+)$/.test(name) &&
      (word.dynamic || /alias\.|receive\.deny|remote\.[^=\s]*\.(push|mirror)/i.test(value))) return destructive;
  if (/^GIT_(DIR|WORK_TREE|COMMON_DIR)$/.test(name)) {
    if (word.dynamic || value.startsWith("~")) ctx.unknownCwd = true;
    else for (const cwd of [...cwds]) if (ctx.cwds.length < 32) ctx.cwds.push(posix.resolve(cwd, value));
  }
  return null;
}

const wrapperOptions: Record<string, readonly string[]> = {
  env: ["-u", "--unset", "-C", "--chdir", "-S", "--split-string"],
  sudo: ["-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U", "-T", "--user", "--group", "--host", "--prompt",
    "--close-from", "--chdir", "--role", "--type", "--other-user", "--command-timeout"],
  doas: ["-u", "-C"], nice: ["-n", "--adjustment"], ionice: ["-c", "-n", "-p", "-t"],
  timeout: ["-s", "--signal", "-k", "--kill-after"], stdbuf: ["-i", "-o", "-e", "--input", "--output", "--error"],
  nohup: [], time: [], command: [], builtin: [], exec: ["-a"], caffeinate: ["-t", "-w"], chronic: [], unbuffer: [],
  noglob: [], busybox: [], watch: ["-n", "--interval"],
  xargs: ["-I", "-L", "-n", "-P", "-s", "-d", "-E", "-a", "--arg-file", "--delimiter", "--max-lines", "--max-args",
    "--max-procs", "--max-chars", "--eof", "--process-slot-var"],
};
const keywords = new Set(["!", "{", "}", "if", "then", "else", "elif", "do", "while", "until"]);

function skipOptions(words: readonly Word[], withArgument: readonly string[]): number {
  let k = 1;
  while (k < words.length) {
    const value = words[k]!.value;
    if (value === "--") return k + 1;
    if (!value.startsWith("-") || value === "-") break;
    k += withArgument.includes(value) ? 2 : 1;
  }
  return k;
}

const basename = (value: string) => value.slice(value.lastIndexOf("/") + 1).toLowerCase();

function wordsRefusal(input: readonly Word[], ctx: Ctx, cwds: readonly string[], unknown: boolean, top: boolean): GitGuardRefusal | null {
  let words = [...input];
  let name = "";
  let viaXargs = false;
  for (let guard = 0; guard < 32; guard++) {
    while (words[0] && assignmentPattern.test(words[0].value)) {
      const hit = assignmentRefusal(words[0], ctx, cwds) ?? protectedPath(words[0], ctx, cwds, unknown);
      if (hit) return hit;
      recordAssignment(words[0], ctx);
      words = words.slice(1);
    }
    const head = words[0];
    if (!head) return null;
    // `$G push -f`, `${x}t push`, `$(…) …`: a command name the guard cannot read is refused whatever it says.
    // A literal path behind `~` (`~/bin/tool`) is the one readable expansion.
    if (head.dynamic && !/^~[\w./-]*$/.test(head.value)) return destructive;
    // zsh expands `=git` to the path of `git`.
    name = basename(head.value).replace(/^=/, "");
    if (keywords.has(name)) { words = words.slice(1); continue; }
    const options = wrapperOptions[name];
    if (!options) break;
    if (name === "command" && words.slice(1).some((word) => /^-[a-zA-Z]*[vV]/.test(word.value))) return null;
    if (name === "env") {
      for (let k = 1; k < words.length && words[k]!.value.startsWith("-"); k++) {
        const value = words[k]!.value;
        const split = /^(?:-S|--split-string)(?:=(.*))?$/.exec(value);
        const chdir = /^(?:-C|--chdir)(?:=(.*))?$/.exec(value);
        if (split) {
          const text = split[1] ?? words[k + 1]?.value ?? "";
          const parsed = parseShell(text, ctx.depth + 1);
          if (!parsed) return mentionsGit(text) ? destructive : null;
          words = [head, ...(parsed.commands[0]?.words ?? []), ...words.slice(split[1] === undefined ? k + 2 : k + 1)];
          break;
        }
        if (chdir) {
          const dir = chdir[1] ?? words[k + 1]?.value ?? "";
          cwds = cwds.map((cwd) => posix.resolve(cwd, dir));
        }
      }
    }
    let next = skipOptions(words, options);
    if (name === "timeout") next++;
    if (name === "watch" && !words.slice(1, next).some((word) => word.value === "-x" || word.value === "--exec")) {
      const script = words.slice(next).map((word) => word.value).join(" ");
      return analyzeScript(script, { ...ctx, cwds: [...cwds], depth: ctx.depth + 1 }, true);
    }
    if (name === "xargs") {
      viaXargs = true;
      // `xargs -I{} cat dir/{}`: the replacement string stands for any input line.
      const flags = words.slice(1, next);
      const flag = flags.findIndex((word) => /^(-I|-i|--replace)/.test(word.value));
      if (flag >= 0) {
        const value = flags[flag]!.value;
        const marker = value === "-I" ? flags[flag + 1]?.value ?? "{}" : value.replace(/^(-I|-i|--replace=?)/, "") || "{}";
        const rest = words.slice(next).map((word) => !word.dynamic && word.value.includes(marker)
          ? literalWord(word.value.split(marker).join("*"), true) : word);
        words = [...words.slice(0, next), ...rest];
      }
    }
    words = words.slice(next);
  }
  const args = words.slice(1);
  const inSync = () => touchesSynced(args, ctx, cwds, unknown);
  // Bulk edits fed by a listing that includes `.git` (`find . -type f | xargs sed -i`) or computed arguments
  // (`mv "$(ls -a | grep '^.gi')" G`, `x=.git; rm -rf $x`) could reach `.git` in a synced root.
  if ((writes(name, args) || name === "cd" || name === "pushd") && inSync() &&
      ((viaXargs && ctx.fedGit) || args.some((word) => expandVars(word, ctx).computed))) return synced;
  if (top && ctx.pipeOut && listsGit(name, args, ctx, cwds, unknown)) ctx.feedsGit = true;
  if (name === "for" || name === "select") {
    const values = args[1]?.value === "in" ? args.slice(2) : null;
    if (args[0]) recordVar(args[0].value, values, ctx);
  }
  if (name === "read" || name === "mapfile" || name === "readarray" || name === "getopts") {
    for (const word of args.filter((item) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(item.value))) recordVar(word.value, null, ctx);
  }
  if ((name === "shopt" && args.some((word) => word.value === "-s") && args.some((word) => /^dotglob$/i.test(word.value))) ||
      ((name === "setopt" || name === "set") && args.some((word) => /^glob_?dots$/i.test(word.value)))) {
    // Globs that match dot files would turn `?git` into `.git`.
    if (ctx.roots.length) return synced;
  }
  const recursive = recursiveRefusal(name, args, ctx, cwds, unknown);
  if (recursive) return recursive;
  if (name === "ln") {
    const hit = linkRefusal(args, ctx, cwds, unknown);
    if (hit) return hit;
  }
  if (copyIntoRoot(name, args, ctx, cwds, unknown)) return synced;
  if (/^(curl|wget|http|https|xh|xhs)$/.test(name) && githubApiWrite(name, args)) return destructive;
  if (name === "cd" || name === "pushd" || name === "popd") {
    if (top) {
      const dir = args.find((word) => !/^-[LPe@]+$/.test(word.value));
      if (!dir || dir.dynamic || dir.value === "-" || name === "popd") ctx.unknownCwd = true;
      else for (const cwd of [...ctx.cwds]) if (ctx.cwds.length < 32) ctx.cwds.push(posix.resolve(cwd, dir.value));
    }
    return pathsRefusal(words, ctx, cwds, unknown);
  }
  if (["export", "declare", "typeset", "local", "readonly"].includes(name)) {
    for (const word of args.filter((item) => assignmentPattern.test(item.value))) {
      const hit = assignmentRefusal(word, ctx, cwds);
      if (hit) return hit;
      recordAssignment(word, ctx);
    }
  }
  if (name === "eval") {
    // What a computed `eval` runs is unknowable.
    if (args.some((word) => word.dynamic)) return destructive;
    const script = args.map((word) => word.value).join(" ");
    return mentionsGit(script) ? destructive : analyzeScript(script, { ...ctx, cwds: [...cwds], depth: ctx.depth + 1 }, true);
  }
  if (name === "source" || name === ".") {
    const file = args[0];
    if (!file || file.dynamic || stdinFile(file.value)) return destructive;
    return pathsRefusal(words, ctx, cwds, unknown);
  }
  if (shells.has(name)) {
    let script: Word | undefined;
    let fromStdin = false;
    let k = 0;
    for (; k < args.length; k++) {
      const value = args[k]!.value;
      if (value === "--") { k++; break; }
      if (!/^[-+]/.test(value)) break;
      if (/^[-+][oO]$|^--(rcfile|init-file)$/.test(value)) { k++; continue; }
      if (/^-[a-zA-Z]*s[a-zA-Z]*$/.test(value)) fromStdin = true;
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(value)) {
        script = args[k + 1];
        // `xargs sh -c` takes its script from stdin; a computed script is unknowable.
        if (!script || script.dynamic) return destructive;
      }
    }
    if (!script) {
      const file = args[k];
      // `curl … | sh`, `base64 -d | bash`, `bash <(…)`, `xargs bash`: a script nobody can read before it runs.
      if (viaXargs || args.some((word) => /^[<>]\(/.test(word.value)) || (file && stdinFile(file.value)) ||
          (top && ctx.pipeIn && (!file || fromStdin))) return destructive;
      ctx.stdinExec = true;
      return pathsRefusal(words, ctx, cwds, unknown);
    }
    return analyzeScript(script.value, { ...ctx, cwds: [...cwds], depth: ctx.depth + 1 }, true) ?? pathsRefusal(words, ctx, cwds, unknown);
  }
  if (interpreter.test(name)) {
    const codes: (Word | undefined)[] = [];
    args.forEach((word, index) => { if (codeFlag(name, word.value)) codes.push(args[index + 1]); });
    if (name === "deno" && args[0]?.value === "eval") codes.push(args[1]);
    if (codes.some((code) => !code || code.dynamic)) return destructive;
    if (!codes.length) {
      const file = args.find((word, index) => !word.value.startsWith("-") && !/^(-[WXIrm]|--(require|import|loader))$/.test(args[index - 1]?.value ?? ""));
      const module = args.some((word) => /^-m/.test(word.value) && name.startsWith("python"));
      if (viaXargs || args.some((word) => /^[<>]\(/.test(word.value)) || (file && stdinFile(file.value)) ||
          (top && ctx.pipeIn && !file && !module)) return destructive;
      ctx.stdinExec = true;
      if (inSync()) ctx.stdinRisk = true;
    } else {
      for (const code of codes as Word[]) {
        const hit = programRefusal(code.value, { ...ctx, cwds: [...cwds] });
        if (hit) return hit;
        // In a synced root, inline code that names `.git` (however spelled) or runs commands is refused.
        if (inSync() && inlineRisk(code.value, name)) return synced;
      }
    }
    return pathsRefusal(words, ctx, cwds, unknown);
  }
  if (name === "find") {
    const hit = findRefusal(args, ctx, cwds, unknown, top);
    if (hit) return hit;
    for (let k = 0; k < args.length; k++) {
      if (!/^-(exec|execdir|ok|okdir)$/.test(args[k]!.value)) continue;
      const end = args.findIndex((word, index) => index > k && (word.value === ";" || word.value === "+"));
      const body = wordsRefusal(args.slice(k + 1, end < 0 ? undefined : end), { ...ctx, pipeIn: false, pipeOut: false }, cwds, unknown, false);
      if (body) return body;
    }
  }
  const dashed = /^git-(.+)$/.exec(name);
  if (name === "git" || (dashed && dashed[1] !== "shell")) {
    const call = parseGit(dashed ? [{ ...words[0]!, value: dashed[1]! }, ...args] : args, cwds, unknown);
    return gitDestructive(call, ctx) ?? pathsRefusal(words, ctx, call.cwds, call.unknown) ?? gitRecursive(call, ctx) ?? gitSynced(call, args, ctx);
  }
  if (name === "gh") return ghDestructive(args) ?? pathsRefusal(words, ctx, cwds, unknown);
  return pathsRefusal(words, ctx, cwds, unknown);
}

// ---- Hardening rules ----------------------------------------------------------------------------------------

const stdinFile = (value: string) => value === "-" || /^\/dev\/(stdin|fd\/0)$/.test(value);

function recordAssignment(word: Word, ctx: Ctx): void {
  const eq = word.value.indexOf("=");
  const name = word.value.slice(0, eq).replace(/\+$/, "");
  const value = word.value.slice(eq + 1);
  recordVar(name, [word.dynamic ? { ...word, value } : literalWord(value, word.glob)], ctx);
}

/** Is the command anywhere near a synced root: its working directory, or a path argument inside or above one? */
function touchesSynced(words: readonly Word[], ctx: Ctx, cwds: readonly string[], unknown: boolean): boolean {
  if (!ctx.roots.length) return false;
  const inside = (path: string) => ctx.roots.some((root) => within(path, root) || within(root, path));
  if (unknown || cwds.some((cwd) => ctx.roots.some((root) => within(cwd, root)))) return true;
  return words.some((word) => locations(word, cwds, false).paths.some(inside));
}

const writerNames = new Set(["mv", "cp", "ln", "rm", "rmdir", "unlink", "rename", "install", "rsync", "tee", "touch", "truncate", "dd",
  "chmod", "chown", "chgrp", "chflags", "xattr", "mkdir", "shred", "ditto", "patch", "tar", "unzip", "setfacl"]);
function writes(name: string, args: readonly Word[]): boolean {
  if (name === "sed" || name === "gsed") return args.some((word) => /^(-[a-zA-Z]*i|--in-place)/.test(word.value));
  if (name === "perl") return args.some((word) => /^-[a-zA-Z]*i/.test(word.value));
  return writerNames.has(name);
}

/** Does `word` (or the working directory, when `word` is absent) cover a synced root's `.git`? */
function coversGit(word: Word | undefined, ctx: Ctx, cwds: readonly string[], unknown: boolean): boolean {
  return Boolean(coveredTarget(word ?? literalWord(".", false), ctx, cwds, unknown, ["git"]));
}

/** A pipe stage whose output may list paths inside `.git` (`ls -a`, `grep -rl x .`, `rg --hidden -l x`). */
function listsGit(name: string, args: readonly Word[], ctx: Ctx, cwds: readonly string[], unknown: boolean): boolean {
  if (!ctx.roots.length) return false;
  const flags = args.filter((word) => word.value.startsWith("-")).map((word) => word.value);
  const operands = args.filter((word) => !word.value.startsWith("-"));
  const covering = () => (operands.length ? operands : [undefined]).some((word) => coversGit(word, ctx, cwds, unknown));
  const short = (ch: string) => flags.some((flag) => /^-[A-Za-z0-9]+$/.test(flag) && flag.includes(ch));
  const excluded = args.some((word, index) => /\.git/.test(word.value) && (/^(!|--exclude|--ignore|--glob|--iglob)/.test(word.value) ||
    exemptAfter.has(args[index - 1]?.value ?? "")));
  if (name === "ls" || name === "tree" || name === "du") return (short("a") || short("A")) && covering();
  if (grepFamily.test(name)) return grepRecursive(flags, args) && !excluded && covering();
  if (["rg", "ag", "fd", "fdfind", "pt", "sift"].includes(name)) return !skipsHidden(flags) && !excluded && covering();
  return false;
}

const recursiveAlways = new Set(["rg", "ag", "ack", "ack-grep", "pt", "sift", "ugrep", "tar", "bsdtar", "gtar", "zip", "7z", "7za", "7zz",
  "rar", "pax", "cpio", "ditto", "rsync", "scp", "cp", "mv", "rclone", "restic", "borg"]);
const grepFamily = /^(grep|egrep|fgrep|zgrep|ggrep|diff|colordiff)$/;
const searchers = /^(rg|ag|ack|ack-grep|pt|sift|ugrep|grep|egrep|fgrep|zgrep|ggrep)$/;
const copiers = new Set(["cp", "mv", "rsync", "scp", "ditto", "rclone", "install"]);
const skipsHidden = (flags: readonly string[]) => !flags.some((flag) => /^--(hidden|unrestricted|no-ignore-dot)$/.test(flag) || /^-[A-Za-z.]*[u.H]/.test(flag));
const grepRecursive = (flags: readonly string[], args: readonly Word[]) =>
  flags.some((flag) => /^-[A-Za-z0-9]*[rR]/.test(flag) || /^--(recursive|dereference-recursive|directories=recurse)$/.test(flag)) ||
  args.some((word, index) => word.value === "recurse" && args[index - 1]?.value === "-d");

/**
 * Commands that read, archive, copy or move whole trees are refused over an ancestor of the key or the sync data
 * (`grep -r . /keys`, `tar cf - /data`, `cp -r /keys /tmp/k`). Destinations of copies are not checked as sources.
 */
function recursiveRefusal(name: string, args: readonly Word[], ctx: Ctx, cwds: readonly string[], unknown: boolean): GitGuardRefusal | null {
  if (!ctx.targets.some((target) => target.kind === "secret")) return null;
  const flags = args.filter((word) => word.value.startsWith("-") && !word.dynamic).map((word) => word.value);
  let recursive = recursiveAlways.has(name);
  if (grepFamily.test(name)) recursive = grepRecursive(flags, args);
  if (name === "rm") recursive = flags.some((flag) => /^-[A-Za-z]*[rR]/.test(flag) || flag === "--recursive");
  if (!recursive) return null;
  // ripgrep and the silver searcher skip dot directories unless told otherwise.
  const skipHidden = /^(rg|ag|pt|sift)$/.test(name) && skipsHidden(flags);
  let checked = [...args];
  if (copiers.has(name)) {
    const operands = args.filter((word) => !word.value.startsWith("-") || word.dynamic);
    const targetDir = args.some((word) => /^(-t|--target-directory)/.test(word.value));
    if (!targetDir && operands.length > 1) checked = args.filter((word) => word !== operands.at(-1));
  }
  for (const word of checked) {
    const hit = coveredTarget(word, ctx, cwds, unknown, ["secret"], skipHidden);
    if (hit) return hit;
  }
  if (searchers.test(name)) {
    // Without a path operand a searcher reads the working directory.
    const valued = name.startsWith("rg") || name === "ag" ? /^-[efgtTmABCjMEr]$|^--(regexp|file|glob|iglob|type|type-not|max-count|context|after-context|before-context|replace|max-depth)$/
      : /^-[efmABCdD]$|^--(regexp|file|max-count|context|after-context|before-context|include|exclude|exclude-dir)$/;
    const positional = args.filter((word, index) => !word.value.startsWith("-") && !valued.test(args[index - 1]?.value ?? ""));
    const explicit = flags.some((flag) => /^(-[A-Za-z]*[ef]|--regexp|--file)/.test(flag));
    if (!(explicit ? positional : positional.slice(1)).length) {
      const hit = coveredTarget(literalWord(".", false), ctx, cwds, unknown, ["secret"], skipHidden);
      if (hit) return hit;
    }
  }
  return null;
}

/** `git -C <dir> grep --no-index` and `git diff --no-index <dir>` read whole trees outside any repository. */
function gitRecursive(call: GitCall, ctx: Ctx): GitGuardRefusal | null {
  const sub = call.sub?.value;
  if (!(sub === "grep" || (sub === "diff" && call.rest.some((word) => word.value === "--no-index")))) return null;
  return recursiveRefusal("grep", [literalWord("-r", false), literalWord("x", false), ...call.rest, literalWord(".", false)], ctx, call.cwds, call.unknown);
}

/**
 * `ln` whose target is, contains or is inside the key, the sync data or a synced `.git` (`ln -s /keys K; cat K/key`),
 * or, near a synced root, whose target is computed or a glob (`ln -s "$(printf '.g%s' it)" L`). A relative target
 * resolves against the link's directory, so both it and the working directory are tried.
 */
function linkRefusal(args: readonly Word[], ctx: Ctx, cwds: readonly string[], unknown: boolean): GitGuardRefusal | null {
  let directory: Word | undefined;
  const operands: Word[] = [];
  for (let k = 0; k < args.length; k++) {
    const word = args[k]!;
    if (word.value === "-t" || word.value === "--target-directory") { directory = args[++k]; continue; }
    if (/^--target-directory=/.test(word.value)) { directory = literalWord(word.value.slice(19), false); continue; }
    if (!word.value.startsWith("-") || word.dynamic) operands.push(word);
  }
  const sources = directory ? operands : operands.length > 1 ? operands.slice(0, -1) : operands;
  const link = directory ?? (operands.length > 1 ? operands.at(-1) : undefined);
  const bases = [...cwds];
  if (link && !link.dynamic) for (const cwd of cwds) { const at = posix.resolve(cwd, link.value); bases.push(at, posix.dirname(at)); }
  const near = touchesSynced(args, ctx, cwds, unknown);
  for (const source of sources) {
    if (near && (source.dynamic || source.glob)) return synced;
    const hit = protectedPath(source, ctx, bases, unknown) ?? coveredTarget(source, ctx, bases, unknown, ["secret", "git"]);
    if (hit) return hit;
  }
  return null;
}

/**
 * A copy or move INTO a directory that holds a synced `.git` must not bring its own `.git`: a source named like
 * `.git` (`mv /tmp/e/.git .`, `cp -r /tmp/e/.[!.]* .`) or a whole directory's contents (`cp -r /tmp/e/. .`, `rsync -a /tmp/e/ .`).
 */
function copyIntoRoot(name: string, args: readonly Word[], ctx: Ctx, cwds: readonly string[], unknown: boolean): boolean {
  if (!copiers.has(name) || !ctx.roots.length) return false;
  const operands = args.filter((word) => !word.value.startsWith("-") || word.dynamic);
  const flagged = args.findIndex((word) => /^(-t|--target-directory)/.test(word.value));
  const destination = flagged >= 0 ? (args[flagged]!.value.includes("=") ? literalWord(args[flagged]!.value.split("=")[1]!, false) : args[flagged + 1])
    : operands.length > 1 ? operands.at(-1) : undefined;
  if (!destination || !coversGit(destination, ctx, cwds, unknown)) return false;
  return operands.filter((word) => word !== destination).some((source) => {
    if (/\/\.?$/.test(source.value)) return true;
    const last = source.pattern.replace(/\/+$/, "");
    return segmentMatch(last.slice(last.lastIndexOf("/") + 1), ".git");
  });
}

const findActions = /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/;
const gitSamples = ["", "/config", "/HEAD", "/index", "/hooks/pre-commit", "/refs/heads/main", "/info/exclude", "/objects/ab/cd"];

/** find(1) patterns: `*` crosses `/` and matches dot files. */
function findMatch(pattern: string, text: string): boolean {
  let source = "";
  for (let k = 0; k < pattern.length; k++) {
    const ch = pattern[k]!;
    if (ch === "\\") { source += escapeRe(pattern[++k] ?? ""); continue; }
    if (ch === "*") source += "[\\s\\S]*";
    else if (ch === "?") source += "[\\s\\S]";
    else if (ch === "[") {
      const end = pattern.indexOf("]", k + 2);
      if (end < 0) { source += "\\["; continue; }
      source += `[${pattern.slice(k + 1, end).replace(/^!/, "^").replaceAll("\\", "\\\\")}]`; k = end;
    } else source += escapeRe(ch);
  }
  try { return new RegExp(`^${source}$`, "i").test(text); } catch { return true; }
}

/**
 * `find` over the key or sync data's ancestors that runs commands or feeds a pipe; in a synced root, `find` that
 * names `.git` (`-path` through `.git`, `-name '.g*'`), or that edits/deletes every file without excluding `.git`.
 */
function findRefusal(args: readonly Word[], ctx: Ctx, cwds: readonly string[], unknown: boolean, top: boolean): GitGuardRefusal | null {
  let k = 0;
  while (k < args.length && /^-([HLP]|O\d*|D)$/.test(args[k]!.value)) k += args[k]!.value === "-D" ? 2 : 1;
  const starts: Word[] = [];
  for (; k < args.length && !/^[-(!)]/.test(args[k]!.value); k++) starts.push(args[k]!);
  if (!starts.length) starts.push(literalWord(".", false));
  const expr = args.slice(k);
  const action = expr.some((word) => findActions.test(word.value));
  const piped = top && ctx.pipeOut;
  if (action || piped) {
    for (const start of starts) {
      const hit = coveredTarget(start, ctx, cwds, unknown, ["secret"]);
      if (hit) return hit;
    }
  }
  const samples: string[] = [];
  for (const start of starts) {
    if (start.dynamic) {
      if (touchesSynced([start], ctx, cwds, unknown)) samples.push(...gitSamples.map((sample) => `./.git${sample}`));
      continue;
    }
    for (const target of ctx.targets.filter((item) => item.kind === "git")) {
      for (const cwd of unknown ? [] : cwds) {
        const startSegs = segments(posix.resolve(cwd, start.pattern));
        if (!covers(startSegs, target.segs)) continue;
        const shown = start.value.replace(/\/+$/, "") || "/";
        const rel = target.segs.slice(startSegs.includes("**") ? target.segs.length - 1 : startSegs.length).join("/");
        samples.push(...gitSamples.map((sample) => `${shown}/${rel}${sample}`));
      }
    }
  }
  if (!samples.length) return null;
  const gitDirs = samples.filter((sample) => /\.git$/.test(sample));
  const inside = gitDirs.map((dir) => `${dir}/x`);
  const predicates: { match: (path: string) => boolean; positive: boolean }[] = [];
  for (let j = 0; j < expr.length - 1; j++) {
    const flag = expr[j]!.value;
    const pattern = expr[j + 1]!.dynamic ? "*" : expr[j + 1]!.value;
    let match: ((path: string) => boolean) | undefined;
    if (/^-(name|iname|lname|ilname)$/.test(flag)) match = (path) => findMatch(pattern, posix.basename(path));
    else if (/^-(path|ipath|wholename|iwholename)$/.test(flag)) match = (path) => findMatch(pattern, path);
    else if (/^-(regex|iregex)$/.test(flag)) match = (path) => { try { return new RegExp(`^(?:${pattern})$`, "i").test(path); } catch { return true; } };
    if (!match) continue;
    const negated = /^(!|-not)$/.test(expr[j - 1]?.value ?? "");
    predicates.push({ match, positive: !negated && expr[j + 2]?.value !== "-prune" });
  }
  // Naming `.git` itself or a path through it is refused outright, as `ls .git` is.
  if (predicates.some((predicate) => predicate.positive && [...gitDirs, ...inside].some(predicate.match))) return synced;
  const excluded = predicates.some((predicate) => !predicate.positive && [...gitDirs, ...inside].some(predicate.match));
  const positives = predicates.filter((predicate) => predicate.positive);
  const either = expr.some((word) => word.value === "-o" || word.value === "-or");
  const misses = (predicate: (typeof positives)[number]) => !samples.some(predicate.match);
  const ruledOut = positives.length > 0 && (either ? positives.every(misses) : positives.some(misses));
  if (excluded || ruledOut) return null;
  if (piped) ctx.feedsGit = true;
  // Read-only bodies (`-exec grep -l x {} +`) may read `.git`; anything else would change it.
  for (let j = 0; j < expr.length; j++) {
    const flag = expr[j]!.value;
    if (!findActions.test(flag)) continue;
    if (!/^-(exec|execdir|ok|okdir)$/.test(flag) || !readers.has(basename(expr[j + 1]?.value ?? "")) || expr[j + 1]?.value === "git") return synced;
  }
  return null;
}

const inlineExec = new RegExp([
  "subprocess", "\\bos\\s*\\.\\s*(system|popen|exec\\w*|spawn\\w*|fork|symlink|link|rename|replace|remove|unlink|rmdir|chdir)", "popen",
  "child_process", "\\bexec(Sync|File|FileSync)?\\s*\\(", "\\bexec\\s+[\"'$]", "\\bspawn", "\\bsystem\\s*[(\\s\"']", "\\bqx\\b", "%x",
  "shell_exec", "passthru", "proc_open", "pcntl_exec", "Open3", "__import__", "importlib", "\\beval\\s*\\(", "symlink", "\\bchr\\s*\\(",
  "fromCharCode", "b64decode", "base64", "unhexlify", "\\\\x[0-9a-f]{2}", "\\\\[0-7]{3}", "\\\\u[0-9a-f]{4}", "\\[::-1\\]", "reverse",
].join("|"), "i");

/**
 * Inline interpreter code in a synced root is refused when it names `.git` however it is spelt (`"."+"git"`,
 * `".gi"+"t"`), runs commands, makes links or decodes strings. Code that builds the name some other way is a
 * known residual risk: the guard is lexical.
 */
function inlineRisk(code: string, name = ""): boolean {
  const squashed = fold(code).replace(/[^A-Za-z0-9.]/g, "").toLowerCase();
  return /\bgit\b/i.test(code) || squashed.includes(".git") || inlineExec.test(code) || (/^(perl|ruby|php)$/.test(name) && code.includes("`"));
}

function codeFlag(name: string, value: string): boolean {
  if (name.startsWith("python")) return /^-[A-Za-z]*c$/.test(value);
  if (name === "perl" || name === "ruby") return /^-[A-Za-z0-9:]*[eE]$/.test(value);
  if (name === "php") return /^-[A-Za-z]*r$/.test(value);
  if (name === "pwsh") return /^-(c|command)$/i.test(value);
  return /^(-e|-p|-pe|--eval|--print)$/.test(value);
}

/** `curl -X DELETE https://api.github.com/repos/…` is `gh api -X DELETE` by another name. */
function githubApiWrite(name: string, args: readonly Word[]): boolean {
  if (!args.some((word) => /api\.github\.com|\/api\/v3\/|github\.com\/api/i.test(word.value))) return false;
  let method = "";
  for (let k = 0; k < args.length; k++) {
    const match = /^(?:-X|--request|--method)(?:=?(.*))$/.exec(args[k]!.value);
    if (!match) continue;
    const value = match[1] || args[k + 1];
    method = typeof value === "string" ? value : value?.dynamic ? "UNKNOWN" : value?.value ?? "";
  }
  if (/^(http|https|xh|xhs)$/.test(name)) method = args.find((word) => /^(DELETE|PUT|PATCH)$/i.test(word.value))?.value ?? method;
  return /^(DELETE|PUT|PATCH|UNKNOWN)$/i.test(method) && args.some((word) => /\/repos\//i.test(word.value));
}

function pathsRefusal(words: readonly Word[], ctx: Ctx, cwds: readonly string[], unknown: boolean): GitGuardRefusal | null {
  const reader = readers.has(basename(words[0]?.value ?? ""));
  for (let k = 0; k < words.length; k++) {
    const word = words[k]!;
    // Exclusion filters (`--exclude-dir=.git`, `-g '!.git'`, `find -path ./.git -prune`) name a path without using it.
    if (exemptAfter.has(words[k - 1]?.value ?? "") || /^(!|--(exclude|ignore|glob|iglob)[-=])/.test(word.value)) continue;
    const hit = protectedPath(word, ctx, cwds, unknown) ?? (reader || k === 0 ? null : configWrite(word, cwds, unknown));
    if (hit) return hit;
  }
  return null;
}

// ---- git / gh -------------------------------------------------------------------------------------------------

interface GitCall { sub: Word | undefined; rest: Word[]; configs: Word[]; cwds: readonly string[]; unknown: boolean; redirected: boolean }

function parseGit(args: readonly Word[], cwds: readonly string[], unknown: boolean): GitCall {
  const call: GitCall = { sub: undefined, rest: [], configs: [], cwds, unknown, redirected: false };
  let i = 0;
  for (; i < args.length; i++) {
    const word = args[i]!;
    const value = word.value;
    if (!value.startsWith("-")) break;
    if (value === "-C") {
      const dir = args[++i];
      if (!dir) break;
      if (dir.dynamic) call.unknown = true;
      else if (dir.value.startsWith("/")) { call.cwds = [posix.resolve(dir.value)]; call.unknown = false; }
      else call.cwds = call.cwds.map((cwd) => posix.resolve(cwd, dir.value));
    } else if (value === "-c" || value === "--config-env") {
      const config = args[++i];
      if (config) call.configs.push(config);
    } else if (value.startsWith("--config-env=")) call.configs.push({ ...word, value: value.slice(13) });
    else if (/^--(git-dir|work-tree)$/.test(value)) { call.redirected = true; i++; }
    else if (/^--(git-dir|work-tree)=/.test(value)) call.redirected = true;
    else if (/^--(namespace|super-prefix|attr-source|list-cmds)$/.test(value)) i++;
  }
  call.sub = args[i];
  call.rest = args.slice(i + 1);
  return call;
}

function configKeyRefused(key: string, value: string | undefined): boolean {
  const name = key.toLowerCase();
  return name.startsWith("alias.") || /^receive\.deny(nonfastforwards|deletes)$/.test(name) || /^remote\..+\.mirror$/.test(name) ||
    (/^remote\..+\.push$/.test(name) && (value === undefined || /^\s*[+:]/.test(value)));
}

function configCommandRefused(rest: readonly Word[]): boolean {
  const valued = new Set(["-f", "--file", "--blob", "--type", "--default", "--comment", "--value"]);
  const flags: string[] = [];
  const positional: Word[] = [];
  let options = true;
  for (let k = 0; k < rest.length; k++) {
    const word = rest[k]!;
    if (options && word.value === "--") { options = false; continue; }
    if (options && word.value.startsWith("-") && !word.dynamic) {
      flags.push(word.value);
      if (valued.has(word.value)) k++;
    } else positional.push(word);
  }
  const verb = /^(set|unset|get|list|edit|rename-section|remove-section)$/.test(positional[0]?.value ?? "") ? positional.shift()!.value : undefined;
  if (verb === "edit" || flags.some((flag) => flag === "-e" || flag === "--edit")) return true;
  if (verb === "rename-section" || flags.includes("--rename-section")) return positional.some((word) => word.dynamic || /^(alias|remote|receive)\b/i.test(word.value));
  const [key, value] = positional;
  if (!key) return false;
  if (key.dynamic) return true;
  if (verb === "get" || verb === "list" || verb === "unset" || verb === "remove-section" ||
      flags.some((flag) => /^(--get|--get-all|--get-regexp|--get-urlmatch|--list|-l|--unset|--unset-all|--remove-section)$/.test(flag))) return false;
  const setting = verb === "set" || value !== undefined || flags.some((flag) => flag === "--add" || flag === "--replace-all");
  return setting && configKeyRefused(key.value, value?.dynamic ? undefined : value?.value);
}

const pushForbidden = ["--force", "--force-with-lease", "--force-if-includes", "--mirror", "--delete", "--prune"];
function pushRefused(rest: readonly Word[]): boolean {
  const valued = new Set(["--push-option", "--repo", "--receive-pack", "--exec"]);
  let options = true;
  for (let k = 0; k < rest.length; k++) {
    const word = rest[k]!;
    const value = word.value;
    // An unresolved argument could expand to a flag or a forcing refspec.
    if (word.dynamic) return true;
    if (options && value === "--") { options = false; continue; }
    if (options && value.startsWith("--")) {
      const name = value.split("=")[0]!;
      // Git accepts unambiguous prefixes of long options (`--forc`).
      if (name.length > 3 && pushForbidden.some((option) => option.startsWith(name))) return true;
      if (valued.has(name) && !value.includes("=")) k++;
      continue;
    }
    if (options && value.startsWith("-") && value.length > 1) {
      for (const [index, ch] of [...value.slice(1)].entries()) {
        if (ch === "f" || ch === "d") return true;
        if (ch === "o") { if (index === value.length - 2) k++; break; }
      }
      continue;
    }
    if (value.startsWith("+") || value.startsWith(":")) return true;
  }
  return false;
}

function gitDestructive(call: GitCall, ctx: Ctx): GitGuardRefusal | null {
  for (const config of call.configs) {
    if (config.dynamic) return destructive;
    const eq = config.value.indexOf("=");
    const key = eq < 0 ? config.value : config.value.slice(0, eq);
    const value = eq < 0 ? undefined : config.value.slice(eq + 1);
    if (configKeyRefused(key, value)) return destructive;
    // Pager, editor and ssh commands are shell too.
    const hit = value ? analyzeScript(value, { ...ctx, cwds: [...call.cwds], depth: ctx.depth + 1 }, false) : null;
    if (hit) return hit;
  }
  const sub = call.sub;
  if (!sub) return null;
  if (sub.dynamic) return destructive;
  const name = sub.value.toLowerCase();
  const rest = call.rest;
  if (name === "push" || name === "send-pack") return pushRefused(rest) ? destructive : null;
  if (["filter-branch", "filter-repo", "replace", "prune"].includes(name)) return destructive;
  if (name === "reflog") {
    const action = rest.find((word) => !word.value.startsWith("-"));
    return action && (action.dynamic || /^(expire|delete)$/i.test(action.value)) ? destructive : null;
  }
  if (name === "update-ref") return rest.some((word) => /^(-d|--delete|--stdin)$/.test(word.value)) ? destructive : null;
  if (name === "gc") return rest.some((word) => /^--prune(=|$)/.test(word.value)) ? destructive : null;
  if (name === "config") return configCommandRefused(rest) ? destructive : null;
  return null;
}

function gitSynced(call: GitCall, args: readonly Word[], ctx: Ctx): GitGuardRefusal | null {
  if (!ctx.roots.length) return null;
  const inside = (path: string) => ctx.roots.some((root) => within(path, root));
  const located = call.unknown || call.cwds.some(inside) ||
    args.some((word) => !word.dynamic && locations(word, call.cwds, false).paths.some(inside));
  if (!located) return null;
  if (call.configs.length || call.redirected) return synced;
  if (!call.sub) return null;
  const name = call.sub.value;
  if (!readOnlyGit.has(name)) return synced;
  if (name === "cat-file") {
    const flags = call.rest.filter((word) => word.value.startsWith("-")).map((word) => word.value);
    if (!flags.length || flags.some((flag) => !["-p", "-t", "-s"].includes(flag))) return synced;
  }
  if (name === "grep" && call.rest.some((word) => /^(-O|--open-files-in-pager)/.test(word.value))) return synced;
  return null;
}

function ghDestructive(args: readonly Word[]): GitGuardRefusal | null {
  const valued = new Set(["-R", "--repo", "-X", "--method", "-H", "--header", "-f", "--raw-field", "-F", "--field", "--input",
    "-q", "--jq", "-t", "--template", "-p", "--preview", "--hostname", "--cache"]);
  const options: { name: string; value: string | undefined; dynamic: boolean }[] = [];
  const positional: Word[] = [];
  for (let k = 0; k < args.length; k++) {
    const word = args[k]!;
    const value = word.value;
    if (value.startsWith("--")) {
      const eq = value.indexOf("=");
      const name = eq < 0 ? value : value.slice(0, eq);
      const next = eq < 0 && valued.has(name) ? args[++k] : undefined;
      options.push({ name, value: eq < 0 ? next?.value : value.slice(eq + 1), dynamic: word.dynamic || Boolean(next?.dynamic) });
    } else if (value.startsWith("-") && value.length > 1) {
      const name = value.slice(0, 2);
      const next = value.length === 2 && valued.has(name) ? args[++k] : undefined;
      options.push({ name, value: value.length > 2 ? value.slice(2) : next?.value, dynamic: word.dynamic || Boolean(next?.dynamic) });
    } else positional.push(word);
  }
  const [group, action] = positional;
  if (!group) return null;
  if (group.dynamic) return destructive;
  const has = (name: string) => options.some((option) => option.name === name);
  const verb = action?.value.toLowerCase();
  switch (group.value.toLowerCase()) {
    case "repo":
      if (action?.dynamic || ["delete", "archive", "rename"].includes(verb ?? "") || (verb === "edit" && has("--visibility")) ||
          (verb === "sync" && has("--force"))) return destructive;
      return null;
    case "ruleset": return verb === "delete" ? destructive : null;
    case "alias": return verb === "set" || verb === "import" ? destructive : null;
    case "api": {
      const explicit = options.find((option) => option.name === "-X" || option.name === "--method");
      const fields = options.filter((option) => ["-f", "-F", "--field", "--raw-field", "--input"].includes(option.name));
      const method = explicit?.dynamic ? "UNKNOWN" : explicit?.value?.toUpperCase() ?? (fields.length ? "POST" : "GET");
      if (method !== "GET" && method !== "HEAD" && (!action || action.dynamic || /(^|\/)repos\/|git\/refs/i.test(action.value))) return destructive;
      if (verb === "graphql" && fields.some((field) => field.dynamic ||
          (/mutation/i.test(field.value ?? "") && /(delete|update|archive)(Ref|Refs|Repository|BranchProtectionRule|RepositoryRuleset)\b|transferRepository/i.test(field.value ?? "")))) {
        return destructive;
      }
      return null;
    }
    default: return null;
  }
}

// ---- Entry point ------------------------------------------------------------------------------------------------

function literalWord(text: string, glob: boolean): Word {
  if (text.startsWith("~")) return { value: text, pattern: text, glob, dynamic: true, head: "", tail: text.slice(1) };
  const pattern = glob ? text : [...text].map((ch) => (meta.has(ch) ? `\\${ch}` : ch)).join("");
  return { value: text, pattern, glob, dynamic: false, head: pattern, tail: pattern };
}

/**
 * Checks one tool call before it runs, for every user including the owner. Returns the refusal, or null when the
 * Git guard has no objection (other guards still apply). `cwd` is the session workspace and any working directory
 * the engine reports for the call.
 */
export function gitGuard(tool: string, args: unknown, options: GitGuardOptions = {}): GitGuardRefusal | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const values = args as Record<string, unknown>;
  const protection = options.protection;
  const roots = (protection?.gitRoots() ?? []).filter(Boolean).map((root) => posix.resolve(root));
  const targets: Target[] = [
    ...(protection?.secretFiles() ?? []).filter(Boolean).map((path) => ({ segs: segments(posix.resolve(path)), prefix: false, refusal: secret, kind: "secret" as const })),
    ...(protection?.protectedDirs?.() ?? []).filter(Boolean).map((path) => ({ segs: segments(posix.resolve(path)), prefix: true, refusal: secret, kind: "secret" as const })),
    ...roots.map((root) => ({ segs: segments(posix.join(root, ".git")), prefix: true, refusal: synced, kind: "git" as const })),
  ];
  const cwds = [...(typeof options.cwd === "string" ? [options.cwd] : options.cwd ?? []),
    ...(typeof values.resolvedWorkingDirectory === "string" ? [values.resolvedWorkingDirectory] : [])]
    .filter((cwd): cwd is string => typeof cwd === "string" && cwd.startsWith("/")).map((cwd) => posix.resolve(cwd));
  const ctx: Ctx = { roots, targets, cwds, unknownCwd: !cwds.length, stdinExec: false, text: "", depth: 0, vars: new Map(),
    pipeIn: false, pipeOut: false, fedGit: false, feedsGit: false, stdinRisk: false };
  if (shellTools.has(tool)) {
    const command = typeof values.command === "string" ? values.command
      : typeof values.fullCommandText === "string" ? values.fullCommandText : undefined;
    const hit = command === undefined ? null : analyzeScript(command, ctx, true);
    if (hit) return hit;
  }
  const words: Word[] = [];
  for (const key of pathKeys) if (typeof values[key] === "string") words.push(literalWord(values[key], false));
  if (Array.isArray(values.paths)) for (const path of values.paths) if (typeof path === "string") words.push(literalWord(path, false));
  if ((tool === "Glob" || tool === "glob") && typeof values.pattern === "string") {
    const base = typeof values.path === "string" ? values.path : ".";
    words.push(literalWord(values.pattern.startsWith("/") ? values.pattern : `${base.replace(/\/+$/, "")}/${values.pattern}`, true));
  }
  for (const key of ["input", "patch"]) {
    const patch = values[key];
    if (typeof patch !== "string") continue;
    for (const match of patch.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)) words.push(literalWord(match[1]!.trim(), false));
  }
  for (const word of words) {
    const hit = protectedPath(word, ctx, ctx.cwds, ctx.unknownCwd) ?? (writeTools.has(tool) ? configWrite(word, ctx.cwds, ctx.unknownCwd) : null);
    if (hit) return hit;
  }
  // Search tools read every file under their path (the working directory by default), dot directories included.
  if (searchTools.has(tool)) {
    const base = typeof values.path === "string" ? values.path : ".";
    const hit = coveredTarget(literalWord(base, false), ctx, ctx.cwds, ctx.unknownCwd);
    if (hit) return hit;
  }
  return null;
}
