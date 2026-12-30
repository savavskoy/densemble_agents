import { copyFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { errorCode, voiceContainer, type CoreOffer } from "../../core-api.js";
import { ContentError } from "../model/reasons.js";
import { VOICE_SECONDS, type Actor, type BoardScreen, type Person, type Screen, type Voice } from "../model/types.js";
import type { Board } from "./board.js";
import type { BoardChat, PostChat } from "./chat.js";
import type { FileStore } from "./files.js";

/** Why a voice message has no text, for the people in the chat; anything else is `CONTENT_VOICE_FAILED`. */
const CODES: Readonly<Record<string, string>> = {
  MEDIA_EMPTY: "CONTENT_VOICE_EMPTY",
  MEDIA_AUDIO_TOO_LONG: "CONTENT_VOICE_TOO_LONG",
  MEDIA_ABORTED: "CONTENT_VOICE_INTERRUPTED",
  MEDIA_AUDIO_TOOLS_MISSING: "CONTENT_VOICE_UNAVAILABLE",
  MEDIA_AUDIO_MODEL_MISSING: "CONTENT_VOICE_UNAVAILABLE",
  MEDIA_AUDIO_MODEL_ENGLISH_ONLY: "CONTENT_VOICE_UNAVAILABLE",
  MEDIA_AUDIO_MODEL_UNSUPPORTED: "CONTENT_VOICE_UNAVAILABLE",
  MEDIA_AUDIO_VAD_MODEL_INVALID: "CONTENT_VOICE_UNAVAILABLE",
};

export interface Recording {
  audio: Buffer;
  /** Seconds, as the page measured them. */
  duration: number;
  /** Loudness over the recording, 0–100, for the bubble's bars. */
  peaks: readonly number[];
}

export interface VoicesOptions {
  board: Board;
  files: FileStore;
  chat: Pick<PostChat, "askVoice">;
  boardChat: Pick<BoardChat, "askVoice">;
  /** The core's recognition, shared with Telegram voice messages. */
  core: CoreOffer["voice"];
  /** Aborted when the module stops. */
  signal: AbortSignal;
  record(code: string): void;
}

/**
 * Voice messages in the chats of the board, as in Telegram: the message appears at once with its sound, its text comes from
 * the core's recognition, and then the agent answers it like a typed one. Messages after it wait for it.
 */
export class Voices {
  private readonly options: VoicesOptions;

  constructor(options: VoicesOptions) {
    this.options = options;
  }

  /** Whether this Densemble can recognise speech; the page shows the microphone only then. */
  ready(): Promise<boolean> { return this.options.core.ready().catch(() => false); }

  async toPost(actor: Person, postId: string, recording: Recording, screen?: Screen): Promise<void> {
    const { post } = await this.options.board.post(actor, postId);
    const voice = await this.keep(post.spaceId, recording, (stored) => this.options.board.addVoice(actor, { spaceId: post.spaceId, postId: post.id, ...stored }));
    await this.answerPost(actor, voice, screen);
  }

  async toBoard(actor: Person, spaceId: string, recording: Recording, screen?: BoardScreen): Promise<void> {
    const { chat } = await this.options.board.boardChat(actor, spaceId);
    const voice = await this.keep(chat.spaceId, recording, (stored) =>
      this.options.board.addVoice(actor, { spaceId: chat.spaceId, chat, ...stored }));
    await this.answerBoard(actor, voice, screen);
  }

  /** Recognises a voice message again after a failure; the agent answers it on the word of the person who recorded it. */
  async retry(actor: Actor, voiceId: string): Promise<void> {
    if (actor.kind !== "person") throw new ContentError("CONTENT_ROLE_REQUIRED");
    const voice = await this.options.board.retryVoice(actor, voiceId);
    if (voice.postId !== null) await this.answerPost(actor, voice); else await this.answerBoard(actor, voice);
  }

  private async answerPost(author: Person, voice: Voice, screen?: Screen): Promise<void> {
    const { board, chat } = this.options;
    const comment = await board.voiceComment(voice.id);
    const post = comment?.postId == null ? undefined : await board.postById(comment.postId);
    if (comment === undefined || post === undefined) throw new ContentError("CONTENT_NOT_FOUND");
    void chat.askVoice(await board.space(post.spaceId), post, comment, author, (signal) => this.recognise(voice, signal), screen);
  }

  private async answerBoard(author: Person, voice: Voice, screen?: BoardScreen): Promise<void> {
    const { board, boardChat } = this.options;
    const { chat } = await board.boardChat(author, voice.spaceId);
    boardChat.askVoice(await board.space(voice.spaceId), chat, author, voice.id, (signal) => this.recognise(voice, signal), screen);
  }

  private async keep(spaceId: string, recording: Recording, add: (stored: { file: string; mime: string; bytes: number; duration: number;
    peaks: number[] }) => Promise<Voice>): Promise<Voice> {
    const { files } = this.options;
    const container = voiceContainer(recording.audio);
    if (container === undefined) throw new ContentError("CONTENT_MEDIA_INVALID");
    // The page stops recording at the limit; the second more is its rounding.
    if (recording.duration > VOICE_SECONDS + 1) throw new ContentError("CONTENT_VOICE_TOO_LONG");
    const stored = await files.write(spaceId, `voice${container.extension}`, Readable.from([recording.audio]));
    try {
      return await add({ file: stored.file, mime: container.mimeType, bytes: stored.bytes, duration: recording.duration, peaks: [...recording.peaks] });
    } catch (caught) {
      await files.remove(stored.file).catch(() => undefined);
      throw caught;
    }
  }

  /** The text of a voice message, kept with it; undefined when there is none, and then the message says why. Never throws. */
  private async recognise(voice: Voice, stop: AbortSignal): Promise<string | undefined> {
    const { board, files, core, record } = this.options;
    const signal = AbortSignal.any([stop, this.options.signal]);
    let folder: string | undefined;
    try {
      folder = await files.scratch(voice.spaceId);
      const path = join(folder, "voice");
      await copyFile(files.path(voice.file), path);
      const text = await core.transcribe(path, signal);
      await board.voiceHeard(voice.id, text);
      return text;
    } catch (caught) {
      const code = signal.aborted ? "CONTENT_VOICE_INTERRUPTED" : CODES[errorCode(caught, "")] ?? "CONTENT_VOICE_FAILED";
      if (code === "CONTENT_VOICE_FAILED" || code === "CONTENT_VOICE_UNAVAILABLE") record(code);
      await board.voiceFailed(voice.id, code).catch(() => record("CONTENT_STORAGE_FAILED"));
      return undefined;
    } finally {
      if (folder !== undefined) await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
