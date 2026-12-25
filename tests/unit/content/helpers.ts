import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../../../src/modules/content/core/board.js";
import { PostChat } from "../../../src/modules/content/core/chat.js";
import { FileStore } from "../../../src/modules/content/core/files.js";
import { Notices } from "../../../src/modules/content/core/notices.js";
import { Publisher } from "../../../src/modules/content/core/publisher.js";
import { Views } from "../../../src/modules/content/core/views.js";
import { openEmbedded, type Db } from "../../../src/modules/content/db/db.js";
import { migrate } from "../../../src/modules/content/db/schema.js";
import type { Actor, Person } from "../../../src/modules/content/model/types.js";
import type { ConversationModels, ConverseRequest, ConverseResult, ModuleAgents, ModuleJob, ModuleSchedule,
  SetModelResult } from "../../../src/modules/core-api.js";
import type { SocialAccount, SocialApi, SocialCheck, SocialOutcome, SocialPostInput } from "../../../src/modules/content/social.js";

export const OWNER: Person = { kind: "person", email: "owner@example.com", name: "Owner" };
export const SASHA: Person = { kind: "person", email: "sasha@example.com", name: "Sasha" };
export const STRANGER: Person = { kind: "person", email: "nobody@example.com", name: "Nobody" };
export const agent = (agentId: string, ownerWord = false): Actor => ({ kind: "agent", agentId, ownerWord });
/** An agent answering `speaker` in a post's chat on the board. */
export const answering = (agentId: string, speaker: Actor): Actor =>
  ({ kind: "agent", agentId, ownerWord: false, speaker: speaker as Extract<Actor, { kind: "person" }> });

export class FakeSchedule implements ModuleSchedule {
  jobs = new Map<string, ModuleJob>();
  at(key: string, dueAt: number, payload: ModuleJob["payload"]): void { this.jobs.set(key, { key, dueAt, payload }); }
  cancel(key: string): boolean { return this.jobs.delete(key); }
  list(): ModuleJob[] { return [...this.jobs.values()]; }
  onDue(): void {}
  onMissed(): void {}
  take(key: string): ModuleJob {
    const job = this.jobs.get(key);
    if (job === undefined) throw new Error(`no job ${key}`);
    this.jobs.delete(key);
    return job;
  }
}

/** `content` never reads a check's network limits. */
const LIMITS = {} as SocialCheck["limits"];

export class FakeSocial implements SocialApi {
  refuse = false;
  scheduled: { account: string; at: number; text: string; media: number; firstComment?: string }[] = [];
  outcomesById = new Map<string, SocialOutcome>();
  /** What `accounts()` lists, e.g. an Instagram account that adds its first comment itself (spec 017). */
  accountList: SocialAccount[] = [];
  /** Every post input checked, by account. */
  checked: { account: string; post: SocialPostInput }[] = [];
  async check(account: string, post: SocialPostInput): Promise<SocialCheck> {
    this.checked.push({ account, post });
    return this.refuse ? { valid: false, violations: [{ code: "SOCIAL_TEXT_TOO_LONG", message: "Задовгий текст." }], limits: LIMITS }
      : { valid: true, violations: [], limits: LIMITS };
  }
  async preview(): Promise<never> { throw new Error("no preview"); }
  async schedule(request: Parameters<SocialApi["schedule"]>[0]) {
    const id = `sp-${this.scheduled.length + 1}`;
    this.scheduled.push({ account: request.account, at: request.at, text: request.post.text, media: request.post.media.length,
      ...(request.post.firstComment === undefined ? {} : { firstComment: request.post.firstComment }) });
    this.outcomesById.set(id, { id, account: request.account, network: "telegram", state: "scheduled", at: request.at, url: null, code: null,
      scheduledBy: `module:${request.by}`, comment: request.post.firstComment === undefined ? null : { state: "pending", code: null } });
    return { id, state: "scheduled" as const, duplicate: false, warnings: [] };
  }
  accounts() { return this.accountList; }
  outcomes(filter: { ids?: readonly string[] } = {}) {
    return (filter.ids ?? []).flatMap((id) => this.outcomesById.get(id) ?? []);
  }
}

/** The core's module conversations: records each message and answers with `reply`. */
export class FakeAgents implements ModuleAgents {
  asked: ConverseRequest[] = [];
  /** When set, turns wait for `release()` or an abort. */
  hold = false;
  release: () => void = () => undefined;
  /** The model each message was answered with. */
  answeredWith: string[] = [];
  reply: (request: ConverseRequest) => ConverseResult | Promise<ConverseResult> = () => ({ ok: true, text: "Зроблено." });
  async converse(request: ConverseRequest, signal?: AbortSignal): Promise<ConverseResult> {
    if (signal?.aborted) return { ok: false, code: "MODULE_CONVERSATION_UNAVAILABLE" };
    this.asked.push(request);
    if (this.hold) {
      // Like the core: the turn waits for its answer and ends as stopped when the module's signal is aborted.
      return new Promise((resolve) => {
        this.release = () => resolve(this.reply(request) as ConverseResult);
        signal?.addEventListener("abort", () => resolve({ ok: false, code: "MODULE_CONVERSATION_STOPPED" }), { once: true });
      });
    }
    this.answeredWith.push(this.modelOf.get(`${request.agentId} ${request.conversation}`) ?? "model-default");
    return this.reply(request);
  }
  offered = [{ id: "model-default", name: "Default" }, { id: "model-strong", name: "Strong" }];
  /** The model of each `agent conversation`, as the core keeps it. */
  modelOf = new Map<string, string>();
  async models(agentId: string, conversation: string): Promise<ConversationModels> {
    return { ok: true, current: this.modelOf.get(`${agentId} ${conversation}`) ?? "model-default", models: this.offered };
  }
  async setModel(agentId: string, conversation: string, model: string): Promise<SetModelResult> {
    if (!this.offered.some((entry) => entry.id === model)) return { ok: false, code: "MODEL_UNAVAILABLE" };
    this.modelOf.set(`${agentId} ${conversation}`, model);
    return { ok: true, model };
  }
}

export interface Harness {
  db: Db; board: Board; views: Views; files: FileStore; publisher: Publisher; schedule: FakeSchedule; social: FakeSocial;
  socialOn: { value: boolean }; notices: string[]; agents: FakeAgents; chat: PostChat; clock: { now: number }; dir: string;
  /** Every notice delivered, with the agent it came from (null: the coordinator). */
  sent: { agent: string | null; text: string; key: string }[];
  /** Whether the core takes notices now. */
  delivery: { ok: boolean };
  outbox: Notices;
  /** Waits for queued notices to be delivered. */
  deliver(): Promise<void>;
}

export async function harness(): Promise<Harness> {
  const db = await openEmbedded();
  await migrate(db);
  const dir = await mkdtemp(join(tmpdir(), "content-test-"));
  const clock = { now: Date.parse("2026-12-12T10:00:00Z") };
  const schedule = new FakeSchedule();
  const social = new FakeSocial();
  const socialOn = { value: true };
  const notices: string[] = [];
  const sent: Harness["sent"] = [];
  const delivery = { ok: true };
  const agents = new FakeAgents();
  const files = new FileStore(join(dir, "files"), 50 * 1024 * 1024);
  const publisher = new Publisher(schedule, files, () => socialOn.value ? social : undefined, () => undefined, () => clock.now);
  const board = new Board(db, "owner@example.com", {
    scheduled: (post) => publisher.scheduled(post),
    unscheduled: (post) => publisher.unscheduled(post),
    check: (post, version) => publisher.check(post, version),
    commentForAgents: (space, post, comment, author, screen) => { void chat.ask(space, post, comment, author, screen); },
    noticed: () => { void outbox.flush(); },
  }, () => clock.now);
  const outbox = new Notices(board, (agent, text, key) => {
    if (!delivery.ok) return false;
    sent.push({ agent, text, key });
    notices.push(text);
    return true;
  });
  const chat = new PostChat(board, agents, () => undefined);
  publisher.board = board;
  const views = new Views(board, "owner@example.com", "Owner", (postId) => chat.thinking(postId));
  return { db, board, views, files, publisher, schedule, social, socialOn, notices, agents, chat, clock, dir, sent, delivery, outbox,
    deliver: () => outbox.flush() };
}

/** Owner's YouTube (simple) and Vernadsky (team) spaces: Sasha (an approver) in Vernadsky, `smm` agent in Vernadsky, `beast` in YouTube. */
export async function twoSpaces(h: Harness) {
  const youtube = await h.board.createSpace(OWNER, { name: "YouTube", kind: "simple" });
  const vernadsky = await h.board.createSpace(OWNER, { name: "Vernadsky", kind: "team" });
  await h.board.setMember(OWNER, vernadsky.id, SASHA.kind === "person" ? SASHA.email : "", "Sasha", true);
  await h.board.setAgent(OWNER, vernadsky.id, "smm", true);
  await h.board.setAgent(OWNER, youtube.id, "beast", true);
  await h.board.setAccount(OWNER, youtube.id, "tg-main", { label: "Telegram", network: "telegram" });
  await h.board.setAccount(OWNER, vernadsky.id, "fb-nbuv", { label: "Facebook NBUV", network: "manual" });
  return { youtube, vernadsky };
}
