import type { ConversationInbox, ConversationTarget } from "../../core-api.js";
import type { Person, Space } from "../model/types.js";
import type { Board, BoardChatRow } from "./board.js";
import type { BoardChat, PostChat } from "./chat.js";
import type { FileStore, StoredFile } from "./files.js";

export interface InboxDeps {
  board: Board;
  chat: PostChat;
  boardChat: BoardChat;
  files: FileStore;
  owner: Person;
  /** The person behind an email in a space, by the name the board shows. */
  person(email: string, space: Space): Person;
  keepOne?(spaceId: string, stored: StoredFile): Promise<StoredFile>;
  probe?(file: string): Promise<{ width: number; height: number; duration: number } | undefined>;
  record(code: string): void;
}

type Place =
  | { kind: "board"; chatId: string }
  | { kind: "post"; postId: string }
  | { kind: "idea"; ideaId: string };

/** The place of a conversation key of this module: `board:<chat>:<session>`, `post:<id>` or `idea:<id>`. */
export function placeOf(key: string): Place | undefined {
  const board = /^board:([a-z0-9-]+):\d+$/.exec(key);
  if (board) return { kind: "board", chatId: board[1]! };
  const post = /^post:([a-z0-9-]+)$/.exec(key);
  if (post) return { kind: "post", postId: post[1]! };
  const idea = /^idea:([a-z0-9-]+)$/.exec(key);
  if (idea) return { kind: "idea", ideaId: idea[1]! };
  return undefined;
}

/**
 * What other modules send to a conversation of the board (core `ConversationInbox`): reels' "the transcript is ready",
 * its cut reels, a compose result. Each lands where the conversation lives: the person's board chat (its current
 * session, also after `/new`), a post's chat or an idea; a note becomes the agent's own turn there.
 */
export class ContentInbox implements ConversationInbox {
  private readonly deps: InboxDeps;

  constructor(deps: InboxDeps) { this.deps = deps; }

  async wake(target: ConversationTarget, note: string): Promise<boolean> {
    const { board, chat, boardChat } = this.deps;
    const place = placeOf(target.key);
    if (place?.kind === "board") {
      const found = await this.boardPlace(place.chatId);
      if (found === undefined) return false;
      boardChat.note(found.space, found.chat, target.agentId, found.person, note);
      return true;
    }
    if (place?.kind === "post") {
      const post = await board.postById(place.postId);
      if (post === undefined) return false;
      const space = await board.space(post.spaceId);
      void chat.note(space, post, target.agentId, await this.lastWriter(place.postId, space), note);
      return true;
    }
    if (place?.kind === "idea") {
      const idea = await board.ideaById(place.ideaId);
      if (idea === undefined) return false;
      void chat.noteIdea(idea, target.agentId, this.deps.owner, note);
      return true;
    }
    return false;
  }

  async send(target: ConversationTarget, text: string): Promise<boolean> {
    return this.post(target, text, []);
  }

  async sendFile(target: ConversationTarget, path: string, caption?: string): Promise<boolean> {
    const { board, files } = this.deps;
    const place = placeOf(target.key);
    const spaceId = place?.kind === "board" ? (await board.boardChatById(place.chatId))?.spaceId
      : place?.kind === "post" ? (await board.postById(place.postId))?.spaceId
        : place?.kind === "idea" ? (await board.ideaById(place.ideaId))?.spaceId : undefined;
    if (place === undefined || spaceId === undefined) return false;
    let stored = await files.copyFromWorkspace(spaceId, target.workspace, path);
    if (this.deps.keepOne) stored = await this.deps.keepOne(spaceId, stored);
    const shape = stored.kind === "video" ? await this.deps.probe?.(stored.file) : undefined;
    const actor = { kind: "agent" as const, agentId: target.agentId, ownerWord: false };
    let material: string;
    if (place.kind === "board") {
      material = (await board.addFile(this.deps.owner, { spaceId, chatId: place.chatId, ...stored, ...(shape === undefined ? {} : { shape }) })).material.id;
    } else {
      const ideaId = place.kind === "idea" ? place.ideaId : (await board.postById(place.postId))!.ideaId;
      material = (await board.addMaterial(actor, { ideaId, ...stored, attachment: true, ...(shape === undefined ? {} : { shape }) })).id;
    }
    return this.post(target, caption?.trim() || stored.name, [material]);
  }

  /** A message from the agent's side where the conversation lives. */
  private async post(target: ConversationTarget, text: string, attachments: readonly string[]): Promise<boolean> {
    const { board } = this.deps;
    const place = placeOf(target.key);
    if (place?.kind === "board") {
      const current = await board.boardChatById(place.chatId);
      if (current === undefined) return false;
      await board.boardMessage(current.id, current.session, `agent:${target.agentId}`, text, attachments);
      return true;
    }
    if (place?.kind === "post") {
      if (await board.postById(place.postId) === undefined) return false;
      await board.chatNote(place.postId, target.agentId, text, attachments);
      return true;
    }
    if (place?.kind === "idea") {
      if (await board.ideaById(place.ideaId) === undefined) return false;
      await board.ideaNote(place.ideaId, target.agentId, text);
      return true;
    }
    return false;
  }

  private async boardPlace(chatId: string): Promise<{ chat: BoardChatRow; space: Space; person: Person } | undefined> {
    const chat = await this.deps.board.boardChatById(chatId);
    if (chat === undefined) return undefined;
    const space = await this.deps.board.space(chat.spaceId);
    return { chat, space, person: this.deps.person(chat.person, space) };
  }

  /** Whose word a post's note continues: the last person who wrote to its agent, else the owner. */
  private async lastWriter(postId: string, space: Space): Promise<Person> {
    const last = (await this.deps.board.postChat(postId)).filter((comment) => comment.forAgent && comment.author.startsWith("person:")).at(-1);
    return last === undefined ? this.deps.owner : this.deps.person(last.author.slice(7), space);
  }
}
