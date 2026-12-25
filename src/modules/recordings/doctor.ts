import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { basename, delimiter, join } from "node:path";
import { checkVadModel, checkWhisperModel, type ModuleCheck } from "../core-api.js";
import { checkSpeakerModels } from "./speakers/index.js";
import type { RecordingSettings } from "./settings.js";
import { vadToolPath } from "./transcribe.js";

/** An executable path, or a bare name found on `PATH` (as the process runner resolves it). */
async function executable(path: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const candidates = path.includes("/") ? [path] : (env.PATH ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, path));
  for (const candidate of candidates) { try { await access(candidate, constants.X_OK); return true; } catch { /* next */ } }
  return false;
}

export interface RecordingDetails {
  recordingsFolder?: string; recordingsModel?: string; recordingsRetryModel?: string; recordingsVadModel?: string;
  recordingsVadTool?: string; recordingsSpeakers?: string;
}

/** Recording transcription readiness (FR-024, FR-025): folder, models, VAD model and tool, speaker models. */
export async function recordingChecks(settings: RecordingSettings): Promise<{
  checks: { component: string; ready: boolean; code: string }[]; details: RecordingDetails;
}> {
  let readable = true;
  try { await access(settings.path, constants.R_OK | constants.W_OK | constants.X_OK); } catch { readable = false; }
  const model = await checkWhisperModel(settings.modelPath);
  const retryModel = settings.retry.modelPath === settings.modelPath ? model : await checkWhisperModel(settings.retry.modelPath);
  const vad = await checkVadModel(settings.vadModelPath);
  // Chunking needs `whisper-vad-speech-segments` next to `whisper-cli` (spec 020, D1): without it every transcription fails.
  const vadTool = vadToolPath(settings.whisperPath);
  const vadToolReady = await executable(vadTool);
  // Speaker separation is optional at runtime (transcripts fall back to "Speaker"), but doctor reports missing models.
  const speakers = settings.speakers ? await checkSpeakerModels(settings.speakers) : "SPEAKERS_DISABLED";
  return {
    checks: [
      { component: "recordings", ready: true, code: "RECORDINGS_ENABLED" },
      { component: "recordings-folder", ready: readable, code: readable ? "RECORDINGS_FOLDER_READY" : "RECORDINGS_FOLDER_UNREADABLE" },
      { component: "recordings-model", ready: model === "MEDIA_AUDIO_READY", code: model },
      { component: "recordings-retry-model", ready: retryModel === "MEDIA_AUDIO_READY", code: retryModel },
      { component: "recordings-vad", ready: vad === "MEDIA_AUDIO_READY", code: vad },
      { component: "recordings-vad-tool", ready: vadToolReady, code: vadToolReady ? "RECORDINGS_VAD_TOOL_READY" : "RECORDINGS_VAD_TOOL_MISSING" },
      { component: "recordings-speakers", ready: speakers === "SPEAKERS_READY" || speakers === "SPEAKERS_DISABLED", code: speakers },
    ],
    details: { recordingsFolder: settings.path, recordingsModel: basename(settings.modelPath),
      recordingsRetryModel: basename(settings.retry.modelPath), recordingsVadModel: basename(settings.vadModelPath), recordingsVadTool: vadTool,
      ...(settings.speakers ? { recordingsSpeakers: `${basename(settings.speakers.segmentationModelPath)}, ${basename(settings.speakers.embeddingModelPath)}` } : {}) },
  };
}

/** Doctor lines with the owner-local names as `detail` (never logged). */
export async function recordingDoctor(settings: RecordingSettings): Promise<ModuleCheck[]> {
  const { checks, details } = await recordingChecks(settings);
  const detail: Record<string, string | undefined> = {
    "recordings-folder": details.recordingsFolder, "recordings-model": details.recordingsModel,
    "recordings-retry-model": details.recordingsRetryModel, "recordings-vad": details.recordingsVadModel,
    "recordings-vad-tool": details.recordingsVadTool,
    "recordings-speakers": details.recordingsSpeakers,
  };
  return checks.map((check) => {
    const name = detail[check.component];
    return name === undefined ? check : { ...check, detail: name };
  });
}
