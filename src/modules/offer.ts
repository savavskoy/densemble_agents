import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { createWorkspaceGate, type WorkspaceGate } from "../application/workspace-gate.js";
import { defaultQuietHours, type LoadedConfig } from "../config/index.js";
import type { Scope } from "../domain.js";
import type { SpeechGate } from "../media/speech-gate.js";
import type { CoreOffer } from "./contract.js";

type WakeRunChat = (caller: { id: string }, scope: Scope, root: string, note: string, dedupKey: string) => Promise<boolean>;
type ProtectedPaths = Parameters<CoreOffer["protectPaths"]>[0];

/** Service parts the offer reaches; the late-bound ones return undefined until the application is ready. */
export interface CoreOfferHooks {
  gate?: WorkspaceGate;
  notifyOwner?: () => ((text: string, dedupKey: string) => boolean) | undefined;
  wakeRunChat?: () => WakeRunChat | undefined;
  protectPaths?: (paths: ProtectedPaths) => void;
}

/** The caller-aware wake behind each offer; `moduleCore` binds it to one module. */
const wakes = new WeakMap<CoreOffer, WakeRunChat>();

/** What the core offers modules, from the loaded configuration; tool defaults match voice transcription. */
export function createCoreOffer(loaded: LoadedConfig, speechGate: SpeechGate, hooks: CoreOfferHooks = {}): CoreOffer {
  const config = loaded.config;
  const configDirectory = loaded.paths ? dirname(loaded.paths.configFile) : undefined;
  const gate = hooks.gate ?? createWorkspaceGate({ record: () => undefined });
  const wake: WakeRunChat = async (caller, scope, root, note, dedupKey) => {
    try { return await hooks.wakeRunChat?.()?.(caller, scope, root, note, dedupKey) ?? false; } catch { return false; }
  };
  const offer: CoreOffer = {
    speechGate,
    audio: {
      ffmpegPath: config.audio?.ffmpegPath ?? "ffmpeg",
      ffprobePath: config.audio?.ffprobePath ?? "ffprobe",
      whisperPath: config.audio?.whisperPath ?? "whisper-cli",
      vocabulary: [...config.audio?.vocabulary ?? []],
    },
    ownerWorkspaces: [config.workspacePath, ...(config.workspaces ?? [])
      .filter((workspace) => workspace.ownerUserId === config.ownerId).map((workspace) => workspace.path)],
    managedRoots: [
      ...(loaded.paths ? [loaded.paths.codeRoot, loaded.paths.configFile] : []),
      config.runtimeDataPath, config.runtimeHomePath, config.interactiveHomePath ?? resolve(homedir(), ".copilot"),
      ...(config.claudeCode ? [config.claudeCode.homePath] : []),
      config.secretsPath,
    ],
    resolveFromConfig: (path) => configDirectory === undefined ? resolve(path) : resolve(configDirectory, path),
    quietHours: config.quietHours ?? { ...defaultQuietHours },
    ownerName: config.ownerName,
    workspaces: (config.workspaces ?? []).map(({ id, name, path, ownerUserId }) => ({ id, name, path, ownerUserId })),
    // Only the module side of the gate: runs enter and exit through the application.
    gate: {
      exclusive: (root, signal) => gate.exclusive(root, signal),
      activeRuns: (root) => gate.activeRuns(root),
      onRunEnded: (listener) => gate.onRunEnded(listener),
    },
    notifyOwner: (text, dedupKey) => hooks.notifyOwner?.()?.(text, dedupKey) ?? false,
    canNotifyOwner: config.coordinatorAgentId !== undefined,
    // Unbound offer (prepare, doctor): no module identity, so no wake.
    wakeRunChat: async () => false,
    protectPaths: (paths) => hooks.protectPaths?.(paths),
  };
  wakes.set(offer, wake);
  return offer;
}

/**
 * The offer as seen by one started module: `wakeRunChat` carries its id and only reaches roots this module itself
 * registered through `protectPaths` (`gitRoots`); any other root is refused (false).
 */
export function moduleCore(core: CoreOffer, moduleId: string): CoreOffer {
  const wake = wakes.get(core);
  if (!wake) return core;
  const caller = { id: moduleId };
  let roots = new Set<string>();
  return {
    ...core,
    protectPaths: (paths) => {
      roots = new Set(paths.gitRoots);
      core.protectPaths(paths);
    },
    wakeRunChat: async (scope, root, note, dedupKey) => roots.has(root) ? wake(caller, scope, root, note, dedupKey) : false,
  };
}
