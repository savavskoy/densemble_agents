import type { BoardScreen, Comment, Idea, Material, Person, Post, Screen, Space } from "../model/types.js";
import { VERTICAL } from "../model/video.js";
import type { ConversationModels, ConverseActivity, ConverseResult, ModuleAgents, SetModelResult } from "../../core-api.js";
import type { Board, BoardChatRow } from "./board.js";
import { describeBoard, describeScreen } from "./screen.js";

/** The model a vertical video's chat starts with, when the agent's engine offers it (spec 018 FR-030). */
export const VIDEO_MODEL = "claude-opus-5-5";

/** Where the agent is told it talks (core spec 005 FR-028). */
export const POST_CHAT_PLACE = "the chat of a post on the content board";
export const BOARD_CHAT_PLACE = "the chat of the content board";

/** What the agent reads before a voice message's text, as with Telegram's. */
const HEARD = "[Automatic voice transcription]\n";

/** Recognises a voice message; undefined when it gave no text (the message itself then says why). Never rejects. */
type Recognise = (signal: AbortSignal) => Promise<string | undefined>;

/** Short Ukrainian notes for the post's chat when the agent could not answer. */
const FAILED: Readonly<Record<string, string>> = {
  MODULE_NOT_PERMITTED: "Агентові не дозволено цей модуль: додайте його в modules.content.agents і виконайте make restart.",
  MODULE_CONVERSATION_TIMEOUT: "Агент не встиг відповісти за 15 хвилин. Напишіть ще раз, коротше.",
  MODULE_CONVERSATION_STOPPED: "Відповідь перервано: Densemble або модуль зупинився. Напишіть ще раз.",
  MODULE_CONVERSATION_UNAVAILABLE: "Densemble зараз не може запустити агента. Напишіть ще раз трохи згодом.",
};

/**
 * A post's chat with the space's agent (FR-012): each post is its own conversation, independent of Telegram. A
 * person's message goes to the agent, the agent's answer comes back as its comment in the chat, and while the agent
 * works, abilities it calls from this conversation act on that person's word (FR-016).
 */
export class PostChat {
  private readonly board: Board;
  private readonly agents: ModuleAgents;
  private readonly record: (code: string) => void;
  private readonly speakers = new Map<string, Person>();
  private readonly chains = new Map<string, Promise<void>>();
  private readonly waiting = new Map<string, number>();
  /** Posts whose model a person picked; a vertical video's first message never overrides it (FR-030). */
  private readonly picked = new Set<string>();
  /** Per conversation: aborting it stops the running turn and drops the queued ones (`/stop`). */
  private readonly stops = new Map<string, AbortController>();
  /** What the agent is doing in the running turn, per post or idea. */
  private readonly steps = new Map<string, ConverseActivity>();

  constructor(board: Board, agents: ModuleAgents, record: (code: string) => void) {
    this.board = board;
    this.agents = agents;
    this.record = record;
  }

  static key(postId: string): string { return `post:${postId}`; }

  /** The running turn's steps about this post or idea; undefined between turns. */
  activity(id: string): ConverseActivity | undefined { return this.steps.get(id); }

  /** The person whose message the agent answers in this conversation now; undefined between turns. */
  speakerOf(conversation: string): Person | undefined { return this.speakers.get(conversation); }

  /** Resolves when every queued message is answered or has failed. */
  async idle(): Promise<void> {
    while (this.chains.size > 0) await Promise.allSettled([...this.chains.values()]);
  }

  /** True while the agent has a message to answer about this post or idea. */
  thinking(id: string): boolean { return (this.waiting.get(id) ?? 0) > 0; }

  /**
   * Queues the message with what was on the sender's screen when they wrote it (FR-034, FR-036); messages of one post
   * are answered in order. Resolves when this one is answered.
   */
  ask(space: Space, post: Post, comment: Comment, author: Person, screen?: Screen): Promise<void> {
    const key = PostChat.key(post.id);
    const signal = this.stopSignal(key);
    return this.queue(key, post.id, () => this.answer(space, post, comment, author, signal, screen));
  }

  /** A voice message: recognised at once, even while the agent answers an earlier message, then answered in its turn. */
  askVoice(space: Space, post: Post, comment: Comment, author: Person, recognise: Recognise, screen?: Screen): Promise<void> {
    const key = PostChat.key(post.id);
    const signal = this.stopSignal(key);
    const heard = recognise(signal);
    return this.queue(key, post.id, async () => {
      const text = await heard;
      if (text !== undefined) await this.answer(space, post, { ...comment, text: HEARD + text }, author, signal, screen);
    });
  }

  /**
   * Stops the agent in a post's chat (`/stop`): the running answer ends with a short note, queued messages are dropped,
   * and all of them are marked seen so the agent does not pick them up from `content_inbox`. False when nothing ran.
   */
  stop(postId: string): boolean {
    const key = PostChat.key(postId);
    const controller = this.stops.get(key);
    if (controller === undefined || !this.thinking(postId)) return false;
    this.stops.delete(key);
    controller.abort();
    return true;
  }

  private stopSignal(key: string): AbortSignal {
    let controller = this.stops.get(key);
    if (controller === undefined) { controller = new AbortController(); this.stops.set(key, controller); }
    return controller.signal;
  }

  /**
   * A note from a module for this post's conversation (e.g. reels finished a transcript it was asked for there): the
   * agent's own turn, queued like a message, on the word of `author` (whose request started that work); its answer goes
   * into the chat.
   */
  note(space: Space, post: Post, agentId: string, author: Person, note: string): Promise<void> {
    const key = PostChat.key(post.id);
    const signal = this.stopSignal(key);
    return this.queue(key, post.id, async () => {
      if (signal.aborted) return;
      const current = await this.board.postById(post.id);
      if (current === undefined) return;
      const history = (await this.board.postChat(post.id)).filter((earlier) => earlier.text !== "").map((earlier) => ({ speaker: speakerName(earlier.author, author), text: earlier.text }));
      const text = `${note}\n\n[This note arrived in the chat of post ${post.id} "${current.title}" in content space "${space.name}"; ` +
        `nobody wrote it. Continue what was asked there and tell the people in the chat.]`;
      const result = await this.converseAs(key, agentId, text, author, "Densemble", signal, history);
      if (signal.aborted) return;
      await this.board.chatNote(post.id, agentId, result.ok ? result.text.trim() || "(агент нічого не відповів)" : `⚠ ${failure(result.code)}`);
    });
  }

  /** A note from a module for an idea's conversation; the answer goes to the idea. */
  noteIdea(idea: Idea, agentId: string, author: Person, note: string): Promise<void> {
    return this.queue(`idea:${idea.id}`, idea.id, async () => {
      const result = await this.converseAs(`idea:${idea.id}`, agentId, `${note}\n\n[This note arrived for idea ${idea.id} "${idea.title}"; ` +
        `nobody wrote it. Continue what was asked there.]`, author, "Densemble");
      await this.board.ideaNote(idea.id, agentId, result.ok ? result.text.trim() || "Готово." : `⚠ ${failure(result.code)}`);
    });
  }

  /** Asks the space's agent to write drafts from an idea (mockup "Зробити чернетки"); its answer goes to the idea. */
  askIdea(space: Space, idea: Idea, author: Person, text: string): Promise<void> {
    return this.queue(`idea:${idea.id}`, idea.id, async () => {
      const agentId = space.agents[0];
      if (agentId === undefined) {
        await this.board.ideaNote(idea.id, null, "У просторі немає агента: додайте його в налаштуваннях простору.");
        return;
      }
      const accounts = space.accounts.map((account) => `${account.account} (${account.network})`).join(", ");
      const request = `${text}\n\n[Idea ${idea.id} "${idea.title}" in content space "${space.name}", open on ${author.name}'s screen. Read it with content_get. ` +
        `Write post drafts from it with content_post_write: one post per angle, with a text for each fitting network ` +
        `of the space (${accounts || "no accounts yet"}).]`;
      const result = await this.converse(`idea:${idea.id}`, agentId, request, author);
      await this.board.ideaNote(idea.id, agentId, result.ok ? result.text.trim() || "Готово." : `⚠ ${failure(result.code)}`);
    });
  }

  private queue(key: string, waitId: string, work: () => Promise<void>): Promise<void> {
    this.waiting.set(waitId, (this.waiting.get(waitId) ?? 0) + 1);
    const run = (this.chains.get(key) ?? Promise.resolve()).then(work)
      .catch(() => this.record("CONTENT_CHAT_FAILED"))
      .finally(() => {
        const left = (this.waiting.get(waitId) ?? 1) - 1;
        if (left > 0) this.waiting.set(waitId, left); else this.waiting.delete(waitId);
        if (this.chains.get(key) === run) { this.chains.delete(key); this.stops.delete(key); }
      });
    this.chains.set(key, run);
    return run;
  }

  private converse(key: string, agentId: string, text: string, author: Person, signal?: AbortSignal,
    history?: readonly { speaker: string; text: string }[]): Promise<ConverseResult> {
    return this.converseAs(key, agentId, text, author, author.name, signal, history);
  }

  /** A turn on `author`'s word, told to the agent as written by `speaker` (a person's name, or "Densemble" for a note). */
  private async converseAs(key: string, agentId: string, text: string, author: Person, speaker: string, signal?: AbortSignal,
    history?: readonly { speaker: string; text: string }[]): Promise<ConverseResult> {
    const id = key.slice(key.indexOf(":") + 1);
    this.speakers.set(key, author);
    this.steps.set(id, { startedAt: Date.now(), steps: [] });
    try {
      const result = await this.agents.converse({ agentId, conversation: key, text, speaker, place: POST_CHAT_PLACE,
        ...(history?.length ? { history } : {}) }, signal, (activity) => this.steps.set(id, activity));
      if (!result.ok && !signal?.aborted) this.record("CONTENT_CHAT_FAILED");
      return result;
    } finally { this.speakers.delete(key); this.steps.delete(id); }
  }

  /** The model the post's agent answers with in the post's chat, and the models it may switch to (FR-029). */
  async model(space: Space, post: Post): Promise<ConversationModels & { agentId?: string }> {
    const agentId = await this.agentFor(space, post);
    if (agentId === undefined) return { ok: false, code: "CONTENT_NO_AGENT" };
    if (post.format === VERTICAL && await this.board.messagesToAgent(post.id) === 0) await this.startVideoModel(agentId, post);
    return { ...(await this.agents.models(agentId, PostChat.key(post.id))), agentId };
  }

  /** Switches the model of the post's conversation from its next message; other posts and Telegram keep theirs. */
  async setModel(space: Space, post: Post, model: string): Promise<SetModelResult> {
    const agentId = await this.agentFor(space, post);
    if (agentId === undefined) return { ok: false, code: "CONTENT_NO_AGENT" };
    const result = await this.agents.setModel(agentId, PostChat.key(post.id), model);
    if (!result.ok) this.record("CONTENT_MODEL_FAILED");
    else this.picked.add(post.id);
    return result;
  }

  /**
   * A vertical video's chat starts with Opus 5.5 when the engine offers it (FR-030): set when the chat is first shown or
   * gets its first message, unless the owner picked a model already; the owner changes it with the picker or `/model`.
   */
  private async startVideoModel(agentId: string, post: Post): Promise<void> {
    if (this.picked.has(post.id)) return;
    const key = PostChat.key(post.id);
    const found = await this.agents.models(agentId, key);
    if (!found.ok || found.current === VIDEO_MODEL || !found.models.some((model) => model.id === VIDEO_MODEL)) return;
    const result = await this.agents.setModel(agentId, key, VIDEO_MODEL);
    if (!result.ok) this.record("CONTENT_MODEL_FAILED");
  }

  /** The agent of the post: the last agent that wrote a version of it, while still permitted, else the space's first. */
  private async agentFor(space: Space, post: Post): Promise<string | undefined> {
    const authors = (await this.board.versionsOf(post.id)).map((version) => version.author).reverse();
    const writer = authors.find((author) => author.startsWith("agent:") && space.agents.includes(author.slice(6)));
    return writer === undefined ? space.agents[0] : writer.slice(6);
  }

  private async answer(space: Space, post: Post, comment: Comment, author: Person, signal: AbortSignal, screen?: Screen): Promise<void> {
    if (signal.aborted) { await this.board.markSeen(comment.id); return; }
    const agentId = await this.agentFor(space, post);
    if (agentId === undefined) {
      await this.board.chatNote(post.id, null, "У просторі немає агента: додайте його в налаштуваннях простору.");
      return;
    }
    const current = await this.board.postById(post.id);
    if (current === undefined) return;
    if (current.format === VERTICAL && await this.board.messagesToAgent(post.id) <= 1) await this.startVideoModel(agentId, current);
    const nets = current.targets.filter((target) => target.on).map((target) => target.account).join(", ");
    const text = `${comment.text}\n\n[Post ${post.id} "${current.title}" for ${nets} in content space "${space.name}", ` +
      `column ${current.column}, version ${current.version}. Read it with content_get.\n` +
      `${await describeScreen(this.board, space, current, author, screen)}${await attached(this.board, comment.attachments)}]`;
    // The chat before this message, for an engine that does not keep conversations (`persistSessions: false`).
    const history = (await this.board.postChat(post.id)).filter((earlier) => earlier.id !== comment.id && earlier.createdAt <= comment.createdAt && earlier.text !== "")
      .map((earlier) => ({ speaker: speakerName(earlier.author, author), text: earlier.text }));
    const result = await this.converse(PostChat.key(post.id), agentId, text, author, signal, history);
    if (signal.aborted) {
      await this.board.chatNote(post.id, agentId, "⏹ Зупинено.");
      await this.board.markSeen(comment.id);
    } else if (result.ok) {
      await this.board.chatNote(post.id, agentId, result.text.trim() || "(агент нічого не відповів)");
      await this.board.markSeen(comment.id);
    } else {
      await this.board.chatNote(post.id, agentId, `⚠ ${failure(result.code)}`);
    }
  }
}

/**
 * A person's board chat with the space's first agent (spec 019): one continuing conversation per person per space, like
 * a Telegram chat, until `/new` starts the next session under a new key (FR-006, FR-007). Messages of one chat are
 * answered in order, and abilities called from it act on that person's word (FR-010).
 */
export class BoardChat {
  private readonly board: Board;
  private readonly agents: ModuleAgents;
  private readonly record: (code: string) => void;
  private readonly speakers = new Map<string, Person>();
  /** Per chat (not per key), so `/new` never runs a turn beside the one it stops. */
  private readonly chains = new Map<string, Promise<void>>();
  private readonly waiting = new Map<string, number>();
  private readonly stops = new Map<string, AbortController>();
  private readonly steps = new Map<string, ConverseActivity>();

  constructor(board: Board, agents: ModuleAgents, record: (code: string) => void) {
    this.board = board;
    this.agents = agents;
    this.record = record;
  }

  static key(chat: BoardChatRow): string { return `board:${chat.id}:${chat.session}`; }

  /** The running turn's steps in this chat; undefined between turns. */
  activity(chatId: string): ConverseActivity | undefined { return this.steps.get(chatId); }

  speakerOf(conversation: string): Person | undefined { return this.speakers.get(conversation); }

  async idle(): Promise<void> {
    while (this.chains.size > 0) await Promise.allSettled([...this.chains.values()]);
  }

  thinking(chatId: string): boolean { return (this.waiting.get(chatId) ?? 0) > 0; }

  /**
   * Keeps the person's message in the chat and queues the agent's answer. Resolves once the message is kept and the
   * agent counts as writing, so the page shows both at once; `idle()` waits for the answer.
   */
  async ask(space: Space, chat: BoardChatRow, author: Person, text: string, screen?: BoardScreen, attachments: readonly string[] = []): Promise<void> {
    await this.board.boardMessage(chat.id, chat.session, `person:${author.email}`, text, attachments);
    this.enqueue(chat, (signal) => this.answer(space, chat, author, text, signal, screen, attachments));
  }

  /** A voice message kept in the chat already: recognised at once, then answered in its turn. */
  askVoice(space: Space, chat: BoardChatRow, author: Person, voiceId: string, recognise: Recognise, screen?: BoardScreen): void {
    let heard: Promise<string | undefined> | undefined;
    this.enqueue(chat, async (signal) => {
      const text = await heard;
      if (text !== undefined) await this.answer(space, chat, author, HEARD + text, signal, screen, [], voiceId);
    }, (signal) => { heard = recognise(signal); });
  }

  /**
   * A note from a module for this chat's conversation (e.g. reels finished a transcript asked for here): the agent's own
   * turn, queued like a message, on the chat person's word; its answer appears in the chat.
   */
  note(space: Space, chat: BoardChatRow, agentId: string, author: Person, note: string): void {
    this.enqueue(chat, async (signal) => {
      if (signal.aborted || await this.board.boardSession(chat.id) !== chat.session) return;
      const { messages } = await this.board.boardChat(author, space.id);
      const history = messages.filter((message) => message.text !== "").map((message) => ({ speaker: speakerName(message.author, author), text: message.text }));
      const request = `${note}\n\n[This note arrived in ${author.name}'s board chat of content space "${space.name}"; nobody wrote it. ` +
        `Continue what was asked there and tell ${author.name}.]`;
      await this.turn(chat, agentId, author, "Densemble", request, history, signal);
    });
  }

  private enqueue(chat: BoardChatRow, work: (signal: AbortSignal) => Promise<void>, now?: (signal: AbortSignal) => void): void {
    let controller = this.stops.get(chat.id);
    if (controller === undefined) { controller = new AbortController(); this.stops.set(chat.id, controller); }
    const signal = controller.signal;
    now?.(signal);
    this.waiting.set(chat.id, (this.waiting.get(chat.id) ?? 0) + 1);
    const run = (this.chains.get(chat.id) ?? Promise.resolve()).then(() => work(signal))
      .catch(() => this.record("CONTENT_CHAT_FAILED"))
      .finally(() => {
        const left = (this.waiting.get(chat.id) ?? 1) - 1;
        if (left > 0) this.waiting.set(chat.id, left); else this.waiting.delete(chat.id);
        if (this.chains.get(chat.id) === run) { this.chains.delete(chat.id); this.stops.delete(chat.id); }
      });
    this.chains.set(chat.id, run);
  }

  /** `/stop`: the running answer ends with a short note and queued messages are dropped. False when nothing ran. */
  stop(chatId: string): boolean {
    const controller = this.stops.get(chatId);
    if (controller === undefined || !this.thinking(chatId)) return false;
    this.stops.delete(chatId);
    controller.abort();
    return true;
  }

  /**
   * `/new` (FR-007): stops a running answer (its note stays in the old session), then starts the next session with the
   * model the chat had, as Telegram's `/new` keeps the bot's model.
   */
  async newSession(space: Space, chat: BoardChatRow): Promise<BoardChatRow> {
    this.stop(chat.id);
    await this.chains.get(chat.id);
    const before = await this.model(space, chat);
    const next = { ...chat, session: await this.board.newBoardSession(chat.id) };
    const agentId = space.agents[0];
    if (agentId !== undefined && before.ok) {
      const fresh = await this.agents.models(agentId, BoardChat.key(next));
      if (fresh.ok && fresh.current !== before.current) {
        const result = await this.agents.setModel(agentId, BoardChat.key(next), before.current);
        if (!result.ok) this.record("CONTENT_MODEL_FAILED");
      }
    }
    return next;
  }

  /** The model the space's agent answers with in this chat, and the models it may switch to (012 FR-029). */
  async model(space: Space, chat: BoardChatRow): Promise<ConversationModels & { agentId?: string }> {
    const agentId = space.agents[0];
    if (agentId === undefined) return { ok: false, code: "CONTENT_NO_AGENT" };
    return { ...(await this.agents.models(agentId, BoardChat.key(chat))), agentId };
  }

  async setModel(space: Space, chat: BoardChatRow, model: string): Promise<SetModelResult> {
    const agentId = space.agents[0];
    if (agentId === undefined) return { ok: false, code: "CONTENT_NO_AGENT" };
    const result = await this.agents.setModel(agentId, BoardChat.key(chat), model);
    if (!result.ok) this.record("CONTENT_MODEL_FAILED");
    return result;
  }

  private async answer(space: Space, chat: BoardChatRow, author: Person, text: string, signal: AbortSignal, screen?: BoardScreen,
    attachments: readonly string[] = [], voiceId?: string): Promise<void> {
    // A message that raced `/new` belongs to a session nobody sees any more: never answer it with the old context.
    if (signal.aborted || await this.board.boardSession(chat.id) !== chat.session) return;
    const agentId = space.agents[0];
    if (agentId === undefined) {
      await this.board.boardMessage(chat.id, chat.session, "content", "У просторі немає агента: додайте його в налаштуваннях простору.");
      return;
    }
    const request = `${text}\n\n[${await describeBoard(this.board, space, author, screen)}${await attached(this.board, attachments)}]`;
    // The session before this message (kept by `ask`), for an engine that does not keep conversations.
    const { messages } = await this.board.boardChat(author, space.id);
    const own = messages.findLastIndex((message) => voiceId !== undefined ? message.voice === voiceId : message.author === `person:${author.email}` && message.text === text);
    const history = (own < 0 ? messages : messages.slice(0, own)).filter((message) => message.text !== "").map((message) => ({ speaker: speakerName(message.author, author), text: message.text }));
    await this.turn(chat, agentId, author, author.name, request, history, signal);
  }

  /** One turn of the chat's conversation on `author`'s word; its answer (or why there is none) goes into the chat. */
  private async turn(chat: BoardChatRow, agentId: string, author: Person, speaker: string, request: string,
    history: readonly { speaker: string; text: string }[], signal: AbortSignal): Promise<void> {
    const key = BoardChat.key(chat);
    this.speakers.set(key, author);
    this.steps.set(chat.id, { startedAt: Date.now(), steps: [] });
    let result: ConverseResult;
    try {
      result = await this.agents.converse({ agentId, conversation: key, text: request, speaker, place: BOARD_CHAT_PLACE,
        ...(history.length ? { history } : {}) }, signal, (activity) => this.steps.set(chat.id, activity));
    } finally { this.speakers.delete(key); this.steps.delete(chat.id); }
    const note = signal.aborted ? "⏹ Зупинено." : result.ok ? result.text.trim() || "(агент нічого не відповів)" : `⚠ ${failure(result.code)}`;
    if (!result.ok && !signal.aborted) this.record("CONTENT_CHAT_FAILED");
    await this.board.boardMessage(chat.id, chat.session, `agent:${agentId}`, note);
  }
}

/** Who wrote a stored chat message, as the agent is told: the person writing now by name, an agent by id. */
function speakerName(stored: string, current: Person): string {
  if (stored === `person:${current.email}`) return current.name;
  if (stored.startsWith("agent:")) return stored.slice(6);
  if (stored.startsWith("person:")) return stored.slice(7).split("@")[0] || "person";
  return "Densemble";
}

const norm = (value: string): string => value.toLowerCase().replace(/[\s._-]+/g, "");

/**
 * The model `/model <query>` means: an exact id, else an id or name equal up to case, spaces, dots and dashes, else the
 * only one containing the query ("opus" → `claude-opus-5-5`). `matches` lists the candidates when it is ambiguous.
 */
export function pickModel(query: string, models: readonly { id: string; name: string }[]): { id?: string; matches: { id: string; name: string }[] } {
  const exact = models.find((model) => model.id === query.trim());
  if (exact) return { id: exact.id, matches: [exact] };
  const wanted = norm(query);
  if (wanted === "") return { matches: [] };
  const same = models.filter((model) => norm(model.id) === wanted || norm(model.name) === wanted);
  if (same.length === 1) return { id: same[0]!.id, matches: same };
  const partial = models.filter((model) => norm(model.id).includes(wanted) || norm(model.name).includes(wanted));
  return partial.length === 1 ? { id: partial[0]!.id, matches: partial } : { matches: partial };
}

/** What the agent is told about files sent with a message (spec 021 FR-042). */
async function attached(board: Board, ids: readonly string[]): Promise<string> {
  if (ids.length === 0) return "";
  const list = (await board.materialsOf(ids)).map((material: Material) => `${material.id} "${material.name}" (${material.kind}, ${material.bytes} bytes)`);
  return `\nAttached: ${list.join("; ")}. Get them with content_material_fetch; keep one in an elephant with content_file_add only when asked.`;
}

const failure = (code: string): string => FAILED[code] ?? `Агент не відповів (${code}). Напишіть ще раз.`;
