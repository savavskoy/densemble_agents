import { ModuleError, type ModuleCheck } from "../../core-api.js";

/** One clip of a project's main track. Seconds; `at` and `length` are on the timeline. */
export interface TimelineClip {
  at: number;
  length: number;
  /** The file; undefined when the project names one that is not there. */
  media?: string;
  /** Where the clip starts in the file. */
  from: number;
  /** 2 plays twice as fast. */
  speed: number;
  /** A picture, which has no sound to look for. */
  still: boolean;
}

/** A kept piece of the timeline, in its seconds; pieces are placed back to back in this order. */
export interface TimelineRange { from: number; to: number }

/**
 * One editing program. It only reads a project's timeline and writes a cut one: transcription, retakes, pauses and the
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
  /**
   * The timeline to cut, changing nothing. After our own cut it is still the timeline from before it; once the owner
   * has edited the project, it is what the owner made.
   */
  open(project: string): Promise<TimelineClip[]>;
  /** Leaves only `ranges` of the timeline `open` returned, which stays recoverable. */
  write(project: string, ranges: readonly TimelineRange[]): Promise<{ clips: number; durationSeconds: number }>;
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
