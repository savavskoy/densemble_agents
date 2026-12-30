import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createWorkspaceGate, type WorkspaceGate } from "../application/workspace-gate.js";
import { defaultQuietHours, type LoadedConfig } from "../config/index.js";
import type { Scope } from "../domain.js";
import { checkAudioReadiness } from "../media/audio.js";
import { MediaError } from "../media/errors.js";
import type { SpeechGate } from "../media/speech-gate.js";
import { audioSettings } from "../operations/audio-settings.js";
import type { CoreOffer } from "./contract.js";

/** Owner-updatable helper executables, outside the (read-only) image: `<runtimeDataPath>/tools`. */
export const toolsDirectory = (runtimeDataPath: string): string => join(runtimeDataPath, "tools");

type WakeRunChat = (caller: { id: string }, scope: Scope, root: string, note: string, dedupKey: string) => Promise<boolean>;
type ProtectedPaths = Parameters<CoreOffer["protectPaths"]>[0];

/** Service parts the offer reaches; the late-bound ones return undefined until the application is ready. */
export interface CoreOfferHooks {
  gate?: WorkspaceGate;
  notifyOwner?: () => ((text: string, dedupKey: string) => boolean) | undefined;
  notifyAgent?: () => ((agentId: string, text: string, dedupKey: string) => boolean) | undefined;
  wakeRunChat?: () => WakeRunChat | undefined;
  protectPaths?: (paths: ProtectedPaths) => void;
  transcribeRecording?: () => CoreOffer["voice"]["transcribe"] | undefined;
}

/** Secret names are plain keys (no dots), so a lookup can never leave `modules.<id>`. */
const SECRET_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** The caller-aware parts behind each offer; `moduleCore` binds them to one module. */
const bindings = new WeakMap<CoreOffer, {
  wake: WakeRunChat;
  secret: (moduleId: string, name: string) => string | undefined;
  notifyAs: (agentId: string, text: string, dedupKey: string) => boolean;
}>();

/** What the core offers modules, from the loaded configuration; tool defaults match voice transcription. */
export function createCoreOffer(loaded: LoadedConfig, speechGate: SpeechGate, hooks: CoreOfferHooks = {}): CoreOffer {
  const config = loaded.config;
  const configDirectory = loaded.paths ? dirname(loaded.paths.configFile) : undefined;
  const gate = hooks.gate ?? createWorkspaceGate({ record: () => undefined });
  const wake: WakeRunChat = async (caller, scope, root, note, dedupKey) => {
    try { return await hooks.wakeRunChat?.()?.(caller, scope, root, note, dedupKey) ?? false; } catch { return false; }
  };
  // Read on demand, so a rotated key needs no restart; the file is never cached or exposed whole.
  const secret = (moduleId: string, name: string): string | undefined => {
    if (!SECRET_NAME.test(name)) return undefined;
    try {
      const root = (JSON.parse(readFileSync(config.secretsPath, "utf8")) as { modules?: unknown } | null)?.modules;
      const own = typeof root === "object" && root !== null && !Array.isArray(root) && Object.hasOwn(root, moduleId)
        ? (root as Record<string, unknown>)[moduleId] : undefined;
      if (typeof own !== "object" || own === null || Array.isArray(own) || !Object.hasOwn(own, name)) return undefined;
      const value = (own as Record<string, unknown>)[name];
      return typeof value === "string" && value !== "" ? value : undefined;
    } catch { return undefined; }
  };
  const offer: CoreOffer = {
    speechGate,
    audio: {
      ffmpegPath: config.audio?.ffmpegPath ?? "ffmpeg",
      ffprobePath: config.audio?.ffprobePath ?? "ffprobe",
      whisperPath: config.audio?.whisperPath ?? "whisper-cli",
      vocabulary: [...config.audio?.vocabulary ?? []],
    },
    voice: {
      ready: async () => (await checkAudioReadiness(audioSettings(config))).ready,
      transcribe: async (path, signal) => {
        const transcribe = hooks.transcribeRecording?.();
        if (transcribe === undefined) throw new MediaError("MEDIA_AUDIO_FAILED");
        return transcribe(path, signal);
      },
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
    toolsPath: toolsDirectory(config.runtimeDataPath),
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
    // Unbound offer (prepare, doctor): no module identity, so no agents of its own.
    notifyOwnerAs: () => false,
    // Unbound offer (prepare, doctor): no module identity, so no wake.
    wakeRunChat: async () => false,
    // Unbound offer (prepare, doctor): no module identity, so no secrets.
    secrets: { get: () => undefined },
    protectPaths: (paths) => hooks.protectPaths?.(paths),
  };
  const notifyAs = (agentId: string, text: string, dedupKey: string): boolean => {
    try { return hooks.notifyAgent?.()?.(agentId, text, dedupKey) ?? false; } catch { return false; }
  };
  bindings.set(offer, { wake, secret, notifyAs });
  return offer;
}

/**
 * The offer as seen by one started module: `secrets` reads only `modules.<moduleId>` of the secrets file, and `wakeRunChat` carries its id and only reaches roots this module itself
 * registered through `protectPaths` (`gitRoots`); any other root is refused (false). `notifyOwnerAs` reaches only `agents`.
 */
export function moduleCore(core: CoreOffer, moduleId: string, agents: readonly string[] = []): CoreOffer {
  const bound = bindings.get(core);
  if (!bound) return core;
  const { wake, secret, notifyAs } = bound;
  const caller = { id: moduleId };
  let roots = new Set<string>();
  return {
    ...core,
    protectPaths: (paths) => {
      roots = new Set(paths.gitRoots);
      core.protectPaths(paths);
    },
    wakeRunChat: async (scope, root, note, dedupKey) => roots.has(root) ? wake(caller, scope, root, note, dedupKey) : false,
    secrets: { get: (name) => secret(moduleId, name) },
    notifyOwnerAs: (agentId, text, dedupKey) => agents.includes(agentId) ? notifyAs(agentId, text, dedupKey) : false,
  };
}
