import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { errorCode, MediaError, ModuleError, type Json, type ProcessControl, type ProcessRunner } from "../core-api.js";
import type { TimelineRange } from "./connectors/contract.js";

/** The scripts stay in `src/`: the TypeScript build does not copy them to `dist/`. */
export function pipelineDirectory(): string {
  return join(fileURLToPath(new URL("../../..", import.meta.url)), "src", "modules", "video-editor", "pipeline");
}

export type Pauses = "keep" | "trim";
export interface Cut { segments: TimelineRange[]; report: string; pending: { windows: number; candidates: number } }
export interface PendingWindow { id: string; start: number; end: number; text_hash: string; phrases: { id: number; text: string }[] }
export interface Pending { windows: PendingWindow[]; candidates: { [key: string]: Json }[] }
export interface Answers { windows?: unknown[] | undefined; candidates?: unknown[] | undefined }

/** Runs `pipeline/run.py`: it decides what to cut and knows no editing program. */
export function createPipeline(options: { python: string; runner: ProcessRunner; signal: AbortSignal; onSpawn(): { spawned(control: ProcessControl): void; done(): void } }) {
  const directory = pipelineDirectory();
  async function run<T>(args: string[]): Promise<T> {
    const errors: string[] = [];
    const paused = options.onSpawn();
    try {
      const { stdout } = await options.runner(options.python, ["-B", join(directory, "run.py"), ...args], { signal: options.signal,
        timeoutMs: 15 * 60_000, cwd: directory, maxOutputBytes: 20_000_000, onSpawn: paused.spawned, onStderrLine: (line) => { errors.push(line); } });
      return JSON.parse(stdout) as T;
    } catch (error) {
      if (error instanceof MediaError && error.code === "MEDIA_AUDIO_TOOLS_MISSING") throw new ModuleError("VIDEO_EDITOR_PYTHON_MISSING");
      if (error instanceof MediaError && error.code === "MEDIA_ABORTED") throw new ModuleError("VIDEO_EDITOR_INTERRUPTED");
      const last = errors.at(-1)?.trim() ?? "";
      if (last === "NO_SPEECH") throw new ModuleError("VIDEO_EDITOR_NO_SPEECH");
      if (last === "NOTHING_LEFT") throw new ModuleError("VIDEO_EDITOR_NOTHING_LEFT");
      throw new ModuleError(error instanceof MediaError && error.code === "MEDIA_TIMEOUT" ? errorCode(error, "") : "VIDEO_EDITOR_STEP_FAILED");
    } finally { paused.done(); }
  }
  return {
    detect: (folder: string) => run<{ sentences: number; language: string }>(["detect", folder]),
    build: (folder: string, pauses: Pauses) => run<Cut>(["build", folder, "--pauses", pauses]),
    range: (folder: string, kind: "drop" | "restore", from: number, to: number) =>
      run<{ start: number; end: number }>(["range", folder, kind, String(from), String(to)]),
    pending: (folder: string) => run<Pending>(["pending", folder]),
    async decide(folder: string, answers: Answers): Promise<{ accepted: number; problems: string[] }> {
      const file = join(folder, `answers-${randomUUID()}.json`);
      await writeFile(file, JSON.stringify(answers), { mode: 0o600 });
      try { return await run(["decide", folder, file]); } finally { await rm(file, { force: true }); }
    },
  };
}
export type Pipeline = ReturnType<typeof createPipeline>;
