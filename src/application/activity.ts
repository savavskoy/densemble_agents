import { basename } from "node:path";
import type { RuntimeEvent } from "../domain.js";

/** One tool call of a turn as people see it: a short Ukrainian label, never raw arguments. */
export interface ActivityStep {
  label: string;
  state: "running" | "done" | "failed";
  startedAt: number;
  endedAt?: number;
}
/** What the agent has done so far in the current turn, newest step last. */
export interface TurnActivity {
  startedAt: number;
  steps: ActivityStep[];
}
/** A module ability's own label (`AbilitySpec.activity`) for its arguments; undefined when it is not a module ability. */
export type AbilityLabel = (ability: string, input: Record<string, unknown>) => string | undefined;

const MAX_STEPS = 40;
const DETAIL = 60;

function clip(value: string, max = DETAIL): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
function text(input: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}
/** Only a file's name: paths may name private folders, and a team board shows the steps to everyone. */
function file(input: Record<string, unknown>): string {
  const path = text(input, "file_path", "path", "filePath", "notebook_path", "target_file");
  return path ? ` ${clip(basename(path), 40)}` : "";
}
function host(input: Record<string, unknown>): string {
  const url = text(input, "url");
  if (!url) return "";
  try { return ` ${new URL(url).host}`; } catch { return ""; }
}
/** Only the program of a shell command: its arguments may carry secrets. */
function program(input: Record<string, unknown>): string {
  const command = text(input, "command", "cmd");
  const first = command?.trim().split(/\s+/)[0];
  return first ? `: ${clip(basename(first), 24)}` : "";
}

/**
 * The label of a tool call, across engines (Claude Code, Copilot and Cursor names): module abilities by their own label,
 * known tools by what they do («Шукаю в інтернеті: …»), anything else by its name.
 */
export function describeTool(tool: string, input: unknown, ability?: AbilityLabel): string {
  const args = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
  let name = tool;
  // Cursor reports every MCP tool as `mcp` with the tool's own name in its arguments.
  if (name === "mcp") name = text(args, "toolName", "name", "tool") ?? name;
  const mcp = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(name);
  if (mcp && mcp[1] === "densemble") name = mcp[2]!;
  const own = ability?.(name, (args.args && typeof args.args === "object" ? args.args : args) as Record<string, unknown>);
  if (own) return clip(own, 90);
  switch (name) {
    case "WebSearch": case "web_search": case "webSearch":
      return `Шукаю в інтернеті${text(args, "query", "search_term") ? `: «${clip(text(args, "query", "search_term")!)}»` : ""}`;
    case "WebFetch": case "web_fetch": case "fetch":
      return `Читаю сторінку${host(args)}`;
    case "Read": case "view": case "read": case "NotebookRead":
      return `Читаю файл${file(args)}`;
    case "Write": case "create": case "write":
      return `Створюю файл${file(args)}`;
    case "Edit": case "MultiEdit": case "NotebookEdit": case "edit": case "str_replace": case "str_replace_editor":
      return `Редагую файл${file(args)}`;
    case "delete":
      return `Видаляю файл${file(args)}`;
    case "Bash": case "bash": case "shell": case "powershell":
      return `Виконую команду${program(args)}`;
    case "Grep": case "Glob": case "grep": case "glob": case "search": case "LS": case "ls":
      return "Шукаю у файлах";
    case "Task": case "Agent": case "task":
      return `Доручаю підзадачу${text(args, "description") ? `: ${clip(text(args, "description")!)}` : ""}`;
    case "TodoWrite": case "update_todo":
      return "Планую кроки";
    case "Skill": case "skill":
      return `Беру навичку${text(args, "skill", "name") ? ` ${clip(text(args, "skill", "name")!, 40)}` : ""}`;
    case "densemble_export_file":
      return `Готую файл для надсилання${file(args)}`;
    case "densemble_manage_proactivity":
      return "Налаштовую нагадування";
    default:
      if (mcp) return `Викликаю ${clip(mcp[1]!, 24)}: ${clip(mcp[2]!, 40)}`;
      return `Інструмент ${clip(name, 40)}`;
  }
}

/** Folds a turn's `activity` events into steps; keeps the newest `MAX_STEPS`. */
export class ActivityLog {
  private readonly ability: AbilityLabel | undefined;
  private readonly now: () => number;
  private readonly calls = new Map<string, ActivityStep>();
  readonly activity: TurnActivity;

  constructor(options: { ability?: AbilityLabel | undefined; now?: () => number } = {}) {
    this.ability = options.ability;
    this.now = options.now ?? Date.now;
    this.activity = { startedAt: this.now(), steps: [] };
  }

  /** True when the event changed what people see. */
  apply(event: Extract<RuntimeEvent, { kind: "activity" }>): boolean {
    if (event.phase === "start") {
      if (this.calls.has(event.call)) return false;
      const step: ActivityStep = { label: describeTool(event.tool, event.input, this.ability), state: "running", startedAt: this.now() };
      this.calls.set(event.call, step);
      this.activity.steps.push(step);
      if (this.activity.steps.length > MAX_STEPS) this.activity.steps.splice(0, this.activity.steps.length - MAX_STEPS);
      return true;
    }
    const step = this.calls.get(event.call);
    if (!step || step.state !== "running") return false;
    step.state = event.ok === false ? "failed" : "done";
    step.endedAt = this.now();
    return true;
  }

  snapshot(): TurnActivity {
    return structuredClone(this.activity);
  }
}

/** `m:ss`, or `h:mm:ss` from an hour. */
export function duration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

/**
 * The live progress text of a turn (Telegram's progress message): how long it runs, the newest steps with their times,
 * the running one marked, and the start of the answer when the agent is writing it.
 */
export function renderActivity(activity: TurnActivity, now: number, answer = "", maxSteps = 8): string {
  const lines = [`Працюю ${duration(now - activity.startedAt)}`];
  const shown = activity.steps.slice(-maxSteps);
  const hidden = activity.steps.length - shown.length;
  if (hidden > 0) lines.push(`… ще ${hidden} крок(ів) раніше`);
  for (const step of shown) {
    const mark = step.state === "running" ? "▸" : step.state === "done" ? "✓" : "✗";
    lines.push(`${mark} ${step.label} · ${duration((step.endedAt ?? now) - step.startedAt)}`);
  }
  if (!activity.steps.length && !answer) lines.push("Думаю…");
  const tail = answer.trim();
  if (tail) lines.push("", tail.length > 1500 ? `…${tail.slice(-1500)}` : tail);
  return lines.join("\n");
}
