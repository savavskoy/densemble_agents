import { createReadStream, createWriteStream } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { once } from "node:events";
import { MediaError, ModuleError, type ProcessControl, type ProcessRunner } from "../core-api.js";
import type { TimelineClip } from "./connectors/contract.js";

const RATE = 16_000;
const BYTES = 2;
const samples = (seconds: number) => Math.round(seconds * RATE);

function wavHeader(dataBytes: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + dataBytes, 4); header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(RATE, 24); header.writeUInt32LE(RATE * BYTES, 28); header.writeUInt16LE(BYTES, 32); header.writeUInt16LE(16, 34);
  header.write("data", 36); header.writeUInt32LE(dataBytes, 40);
  return header;
}

/**
 * The sound of the whole timeline as one WAV, so that everything after it works in timeline seconds and a retake is
 * found whichever file it is in. Each clip takes exactly its length: a missing or short sound becomes silence.
 */
export async function timelineSound(options: {
  clips: readonly TimelineClip[]; target: string; runner: ProcessRunner; ffmpegPath: string; ffprobePath: string; signal: AbortSignal;
  onSpawn: (control: ProcessControl) => void;
}): Promise<void> {
  const { clips, target, runner, signal } = options;
  const total = Math.max(...clips.map((clip) => samples(clip.at + clip.length)));
  const part = `${target}.pcm`;
  const file = createWriteStream(target, { mode: 0o600 });
  const write = async (data: Buffer) => { if (!file.write(data)) await once(file, "drain"); };
  let written = 0;
  const silenceTo = async (end: number) => {
    while (written < end) { const count = Math.min(end - written, RATE * 60); await write(Buffer.alloc(count * BYTES)); written += count; }
  };
  try {
    await write(wavHeader(total * BYTES));
    for (const clip of clips) {
      await silenceTo(samples(clip.at));
      const end = samples(clip.at + clip.length);
      if (!clip.still && clip.media && await hasSound(clip.media, options)) {
        // atempo takes 0.5–100, so a slower clip goes through it twice or more.
        const tempo: number[] = [];
        let speed = clip.speed;
        while (speed < 0.5) { tempo.push(0.5); speed /= 0.5; }
        if (Math.abs(speed - 1) > 0.001) tempo.push(speed);
        await runner(options.ffmpegPath, ["-nostdin", "-hide_banner", "-v", "error", "-ss", clip.from.toFixed(6), "-t", (clip.length * clip.speed).toFixed(6),
          "-protocol_whitelist", "file", "-i", clip.media, "-vn", ...(tempo.length ? ["-af", tempo.map((value) => `atempo=${value}`).join(",")] : []),
          "-ac", "1", "-ar", String(RATE), "-f", "s16le", "-y", part],
        { signal, timeoutMs: Math.max(5 * 60_000, clip.length * 1_000), onSpawn: options.onSpawn });
        const bytes = Math.min((await stat(part)).size, Math.max(0, end - written) * BYTES);
        if (bytes >= BYTES) for await (const chunk of createReadStream(part, { end: bytes - 1 })) await write(chunk as Buffer);
        written += Math.floor(bytes / BYTES);
      }
      await silenceTo(end);
    }
    file.end();
    await once(file, "finish");
  } catch (error) {
    file.destroy();
    await rm(target, { force: true });
    if (signal.aborted) throw new ModuleError("VIDEO_EDITOR_INTERRUPTED");
    throw error instanceof MediaError ? new ModuleError("VIDEO_EDITOR_VIDEO_INVALID") : error;
  } finally { await rm(part, { force: true }); }
}

async function hasSound(media: string, options: { runner: ProcessRunner; ffprobePath: string; signal: AbortSignal }): Promise<boolean> {
  const { stdout } = await options.runner(options.ffprobePath, ["-v", "error", "-protocol_whitelist", "file", "-select_streams", "a",
    "-show_entries", "stream=index", "-of", "csv=p=0", "-i", media], { signal: options.signal, timeoutMs: 30_000 });
  return stdout.trim() !== "";
}
