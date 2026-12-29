/**
 * The only core surface a module may import (FR-012). Anything else a module needs is added here
 * explicitly, so core internals can change without breaking modules.
 */
export { SpeechGate, type PausableProcess } from "../media/speech-gate.js";
export { runManagedProcess, type ProcessControl, type ProcessOptions, type ProcessResult, type ProcessRunner } from "../media/process.js";
export { checkVadModel, checkWhisperModel, vocabularyPrompt, whisperArgs, whisperDtwPreset, type VadSettings, type WhisperModelCode } from "../media/whisper.js";
export { MediaError } from "../media/errors.js";
export { isQuietHours } from "../scheduling/quiet-hours.js";
/** Reads at most `max` bytes of a file. */
export { readBounded } from "../media/paths.js";
/** Synchronous path rules used by config: throw an error with a fixed `code` (see `errorCode`). */
export { assertDisjoint, checkedPath, isWithin } from "../config/paths.js";
/** The running platform (`os`: `darwin` | `linux`); throws `PLATFORM_UNSUPPORTED` elsewhere. */
export { currentPlatform, type PlatformOs } from "../platform/index.js";
/** Background jobs of a module: one at a time, kept over a restart. */
export { createJobQueue, type QueuedView } from "./job-queue.js";
export type { DiagnosticSink } from "../ports.js";
export type { Json, Scope } from "../domain.js";
export {
  errorCode, FIXED_CODE, ModuleError, withActivity,
  type AbilityCall, type AbilityResult, type AbilitySpec, type CoreOffer, type ModuleCheck, type ModuleContext,
  type ModuleDefinition, type ModuleInstance, type ModuleJob, type ModuleReason, type ModuleSchedule, type PrepareResult,
} from "./contract.js";
export type {
  ConversationInbox, ConversationModels, ConverseActivity, ConversationTarget, ConverseRequest, ConverseResult, ModuleAgents, ModuleChat, SetModelResult,
} from "./contract.js";
export type { EndedRun, RunActivity, WorkspaceGate } from "../application/workspace-gate.js";
