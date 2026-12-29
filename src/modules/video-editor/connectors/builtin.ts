import type { ProcessRunner } from "../../core-api.js";
import type { VideoEditorConfig } from "../settings.js";
import { createCapCut } from "./capcut/index.js";
import { EditorRegistry } from "./contract.js";

/** Programs with settings in `modules.video-editor.settings`. A new one: its folder here, its settings and this line. */
export function builtinEditors(settings: VideoEditorConfig, runner: ProcessRunner): EditorRegistry {
  const registry = new EditorRegistry();
  if (settings.capcut) registry.register(createCapCut({ projects: settings.capcut.projects, runner }));
  return registry;
}
