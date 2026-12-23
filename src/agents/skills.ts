import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { realpathSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BUILTIN_SKILLS_ID, DEFAULT_WORKSPACE_ID, linkedWorkspaces, type LoadedConfig } from "../config/index.js";
import { RuntimeError } from "./contracts.js";

export interface ServiceSkill { name: string; path: string }
/**
 * One source of a session's skills: a workspace (`own` marks the session's workspace itself) or Densemble's
 * built-in skills (`id` "core"). `directory` is the folder the skills are read from.
 */
export interface WorkspaceSkills { id: string; path: string; directory: string; own: boolean; skills: ServiceSkill[]; skipped: number }

/** The folder a workspace keeps its skills in, next to its agents (spec 016). */
export function workspaceSkillsPath(workspace: string): string {
  return join(workspace, "agent", "skills");
}

function skillName(text: string, fallback: string): string {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0] !== "---") return fallback;
  for (const line of lines.slice(1, lines.indexOf("---", 1))) {
    const match = /^name:\s*["']?([A-Za-z0-9][A-Za-z0-9_.-]*)["']?\s*$/.exec(line);
    if (match) return match[1]!;
  }
  return fallback;
}

/**
 * Densemble's own skills: instructions for its own tools (reminders, file export), shipped in `src/skills` under
 * the code root (the same root from `src/` and `dist/`) and given to every session that has those tools.
 */
export function builtinSkillsPath(codeRoot = fileURLToPath(new URL("../../", import.meta.url))): string {
  // Canonical, so a code root reached through a link is not mistaken for a linked skills folder.
  try { return realpathSync(join(codeRoot, "src", "skills")); } catch { return join(codeRoot, "src", "skills"); }
}

/** Skills of one workspace: see `skillsIn`. */
export function workspaceSkills(workspace: string): Promise<{ skills: ServiceSkill[]; skipped: number }> {
  return skillsIn(workspaceSkillsPath(workspace));
}

/**
 * Skills in a folder: each real subdirectory holding a regular SKILL.md. Links are never followed, neither for
 * the folder itself nor for a skill or its SKILL.md; `skipped` counts them.
 */
export async function skillsIn(directory: string): Promise<{ skills: ServiceSkill[]; skipped: number }> {
  let entries: Dirent[];
  try {
    if (!(await lstat(directory)).isDirectory() || await realpath(directory) !== directory) return { skills: [], skipped: 1 };
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { skills: [], skipped: 0 };
    throw new RuntimeError("SKILLS_UNREADABLE");
  }
  const skills: ServiceSkill[] = [];
  let skipped = 0;
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isSymbolicLink()) { skipped++; continue; }
    if (!entry.isDirectory()) continue;
    const path = join(directory, entry.name);
    const file = join(path, "SKILL.md");
    let text: string;
    try {
      const stat = await lstat(file);
      if (!stat.isFile()) { skipped++; continue; }
      text = await readFile(file, "utf8");
    } catch { continue; }
    const name = skillName(text, entry.name);
    if (skills.some((skill) => skill.name === name)) throw new RuntimeError("CLAUDE_SKILL_DUPLICATE");
    skills.push({ name, path });
  }
  return { skills, skipped };
}

/**
 * The skills a session in `workspace` gets: its own workspace's and those of every workspace it links, own
 * first, then Densemble's built-in skills. Who is talking does not matter, and a linked workspace passes
 * nothing back to the one linking it. `builtin` overrides the built-in folder (tests).
 */
export async function sessionSkills(config: LoadedConfig, workspace: string, builtin = builtinSkillsPath()): Promise<WorkspaceSkills[]> {
  const own = (config.config.workspaces ?? []).find((entry) => entry.path === workspace);
  const reach = [
    { id: own?.id ?? DEFAULT_WORKSPACE_ID, path: workspace, directory: workspaceSkillsPath(workspace), own: true },
    ...linkedWorkspaces(config.config, workspace)
      .map((entry) => ({ id: entry.id, path: entry.path, directory: workspaceSkillsPath(entry.path), own: false })),
    { id: BUILTIN_SKILLS_ID, path: builtin, directory: builtin, own: false },
  ];
  return Promise.all(reach.map(async (entry) => ({ ...entry, ...await skillsIn(entry.directory) })));
}
