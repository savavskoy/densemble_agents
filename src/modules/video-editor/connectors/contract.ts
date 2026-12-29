import { ModuleError, type ModuleCheck } from "../../core-api.js";

/** A project of an editing program that holds one whole source video. */
export interface EditorProject {
  /** Length of the source video as the program knows it. */
  durationSeconds: number;
  /** The source file, when the project names one that exists. */
  media?: string;
}

/** A kept piece of the source, in seconds; pieces are placed back to back in this order. */
export interface TimelineRange { from: number; to: number }

/**
 * One editing program. It only opens a project and writes a cut list into it: transcription, retakes, pauses and the
 * report are the same for every program. Refusals are `ModuleError`s with a `VIDEO_EDITOR_*` code.
 */
export interface EditorConnector {
  /** Id used by the abilities and the settings, e.g. `capcut`. */
  readonly editor: string;
  /** The program's own folders, where a project may keep its media. */
  readonly mediaRoots: readonly string[];
  checks(): Promise<ModuleCheck[]>;
  /** Project names, newest first. */
  projects(): Promise<string[]>;
  /** Checks that the project can be cut now; changes nothing. `replace` allows discarding the owner's later edits. */
  open(project: string, options: { replace: boolean }): Promise<EditorProject>;
  /** Replaces the project's timeline; the timeline before the first write stays recoverable. */
  write(project: string, ranges: readonly TimelineRange[], options: { replace: boolean }): Promise<{ clips: number; durationSeconds: number }>;
}

/** The configured programs by id. */
export class EditorRegistry {
  private readonly connectors = new Map<string, EditorConnector>();
  register(connector: EditorConnector): void { this.connectors.set(connector.editor, connector); }
  editors(): EditorConnector[] { return [...this.connectors.values()]; }
  /** Without an id: the only configured program. */
  get(editor?: string): EditorConnector {
    const found = editor === undefined ? (this.connectors.size === 1 ? this.editors()[0] : undefined) : this.connectors.get(editor);
    if (!found) throw new ModuleError("VIDEO_EDITOR_EDITOR_UNKNOWN");
    return found;
  }
}
