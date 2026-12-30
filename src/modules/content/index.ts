import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { abilities, invokeAbility } from "./abilities.js";
import { backup } from "./core/backup.js";
import { Board } from "./core/board.js";
import { BoardChat, PostChat } from "./core/chat.js";
import { ContentInbox } from "./core/inbox.js";
import { Editor } from "./core/editor.js";
import { FileStore } from "./core/files.js";
import { Notices } from "./core/notices.js";
import { Publisher } from "./core/publisher.js";
import { Storage } from "./core/storage.js";
import { Views } from "./core/views.js";
import { Voices } from "./core/voice.js";
import { openEmbedded, openServer, type Db } from "./db/db.js";
import { migrate } from "./db/schema.js";
import { ContentError, reasons } from "./model/reasons.js";
import type { Person } from "./model/types.js";
import type { ModuleContext, ModuleDefinition, ModuleInstance, ModuleJob } from "../core-api.js";
import { contentSettingsSchema, type ContentSettings } from "./settings.js";
import type { ReelsApi } from "./reels.js";
import type { SocialApi } from "./social.js";
import { GoogleSignIn } from "./web/google.js";
import { WebServer } from "./web/server.js";

/** The board page stays in `src/` (tsc does not copy it); the code root is the same from `src/` and `dist/`. */
const UI_PATH = "../../../src/modules/content/web/ui.html";
const BACKUP_JOB = "backup";
const DAY_MS = 86_400_000;

async function boardKey(dataPath: string, name = "board.key"): Promise<string> {
  const path = join(dataPath, name);
  try {
    const key = (await readFile(path, "utf8")).trim();
    if (/^[A-Za-z0-9_-]{32,}$/.test(key)) return key;
  } catch { /* first start */ }
  const key = randomBytes(32).toString("base64url");
  await writeFile(path, `${key}\n`, { mode: 0o600 });
  return key;
}

async function openDb(context: ModuleContext<ContentSettings>): Promise<Db> {
  try {
    if (context.settings.database.kind === "server") {
      const url = context.core.secrets.get("databaseUrl");
      if (url === undefined) throw new ContentError("CONTENT_DATABASE_UNAVAILABLE");
      return await openServer(url);
    }
    return await openEmbedded(join(context.dataPath, "db"));
  } catch {
    throw new ContentError("CONTENT_DATABASE_UNAVAILABLE");
  }
}

export const module: ModuleDefinition<ContentSettings, undefined> = {
  id: "content",
  version: "0.1.0",
  settings: contentSettingsSchema,
  abilities,
  instructions: true,
  // `reels` edits and probes vertical videos (spec 018); without it a finished video is uploaded by hand.
  optionalRequires: ["social", "reels"],
  reasons,
  async start(context: ModuleContext<ContentSettings>): Promise<ModuleInstance<undefined>> {
    const { settings } = context;
    const record = (code: string) => context.diagnostics.record(code);
    const db = await openDb(context);
    await migrate(db);
    const owner: Person = { kind: "person", email: settings.owner.email, name: settings.owner.name ?? context.core.ownerName ?? "Owner" };
    const files = new FileStore(join(context.dataPath, "files"), settings.maxUploadMegabytes * 1024 * 1024);
    const publisher = new Publisher(context.schedule, files, () => context.optional<SocialApi>("social"), record);
    const board = new Board(db, owner.email, {
      scheduled: (post) => publisher.scheduled(post),
      unscheduled: (post) => publisher.unscheduled(post),
      check: (post, version) => publisher.check(post, version),
      // FR-012: the post's own conversation with the space's agent, never a Telegram chat; the answer lands in its chat.
      commentForAgents: (space, post, comment, author, screen) => { void chat.ask(space, post, comment, author, screen); },
      noticed: () => { context.run(() => notices.flush()); },
    });
    const chat = new PostChat(board, context.agents, record);
    // Spec 019: a person's chat with the space's agent about the board as a whole, until `/new`.
    const boardChat = new BoardChat(board, context.agents, record);
    const editor = new Editor(board, files, () => context.optional<ReelsApi>("reels"), context.dataPath, record);
    // A variant rendering when the service stopped is failed, never silently gone (spec 018 Edge Cases).
    await board.interruptVariants();
    await board.interruptVoices();
    const voices = new Voices({ board, files, chat, boardChat, core: context.core.voice, signal: context.signal, record });
    // Spec 014 FR-010: from the space's agent in the owner's own chat with it; the coordinator when that chat is out of reach.
    const notices = new Notices(board, (agent, text, key) =>
      (agent !== null && context.core.notifyOwnerAs?.(agent, text, key) === true) || context.core.notifyOwner(text, key));
    publisher.board = board;
    const views = new Views(board, owner.email, owner.name, (postId) => chat.thinking(postId),
      (account) => context.optional<SocialApi>("social")?.accounts?.().some((item) => item.id === account && item.firstComment) === true,
      (variantId) => editor.percent(variantId));
    // Spec 021: one stored copy per content, done posts' files removed, files with a source freed when the disk runs low.
    const storage = new Storage({ board, files, reels: () => context.optional<ReelsApi>("reels"), root: context.dataPath,
      freeBelow: settings.freeDiskPercent / 100, record });
    views.fetching = (materialId) => storage.fetchingNow(materialId);
    views.activity = (id) => chat.activity(id);
    const key = await boardKey(context.dataPath);
    const { auth, web: { publicUrl } } = settings;
    let signIn;
    if (auth.mode === "google" && publicUrl !== undefined) {
      const clientSecret = context.core.secrets.get("googleClientSecret");
      if (clientSecret === undefined) throw new ContentError("CONTENT_GOOGLE_SECRET_MISSING");
      // Sign-in has its own key: the board key may sit in old keyed links, which must never make an owner session.
      const signInKey = await boardKey(context.dataPath, "signin.key");
      signIn = { client: new GoogleSignIn({ clientId: auth.clientId, clientSecret, redirectUri: `${publicUrl}/auth/callback`, key: signInKey }),
        sessionDays: auth.sessionDays, key: signInKey };
    }
    const web = new WebServer({
      host: settings.web.host, port: settings.web.port, owner, key, publicUrl, signIn, db, board, views, files, publisher,
      uiPath: fileURLToPath(new URL(UI_PATH, import.meta.url)), record,
      askIdea: (space, idea, author, text) => { void chat.askIdea(space, idea, author, text); },
      postModel: (space, post) => chat.model(space, post),
      setPostModel: (space, post, model) => chat.setModel(space, post, model),
      stopPost: (postId) => chat.stop(postId),
      cancelEdits: (postId) => editor.cancelPost(postId),
      probe: (file) => editor.probe(file),
      boardChat,
      storage,
      voices,
    });
    await web.start();

    const nextBackup = () => {
      if (settings.backup.directory !== undefined) context.schedule.at(BACKUP_JOB, Date.now() + DAY_MS, {});
    };
    const runBackup = async () => {
      const directory = settings.backup.directory;
      if (directory === undefined) return;
      try { await backup(db, files.root, context.core.resolveFromConfig(directory), settings.backup.keepDays); }
      catch { record("CONTENT_BACKUP_FAILED"); }
      nextBackup();
    };
    const route = (missed: boolean) => async (job: ModuleJob) => {
      if (publisher.owns(job)) await (missed ? publisher.missed(job) : publisher.due(job));
      else if (job.key === BACKUP_JOB) await runBackup();
    };
    context.schedule.onDue(route(false));
    context.schedule.onMissed(route(true));
    if (settings.backup.directory !== undefined && !context.schedule.list().some((job) => job.key === BACKUP_JOB)) {
      context.run(runBackup);
    }
    publisher.start((task) => context.run(task));
    notices.start((task) => context.run(task));
    storage.start((task) => context.run(task));

    // Notes, texts and files other modules send to a board, post or idea conversation (reels: transcript ready, cut reels).
    const inbox = new ContentInbox({ board, chat, boardChat, files, owner, record,
      person: (email, space) => ({ kind: "person", email, name: views.nameOf(`person:${email}`, space) }),
      keepOne: (spaceId, stored) => storage.keepOne(spaceId, stored), probe: (file) => editor.probe(file) });

    return {
      conversation: inbox,
      invoke: (name, args, call) => invokeAbility({ db, board, views, files, storage, link: () => web.link(), editor, probe: (file) => editor.probe(file),
        socialAccounts: () => context.optional<SocialApi>("social")?.accounts?.(),
        speakerOf: (conversation) => chat.speakerOf(conversation) ?? boardChat.speakerOf(conversation) }, name, args, call),
      status: () => `board at ${web.origin}`,
      async stop() {
        publisher.stop();
        notices.stop();
        storage.stop();
        await web.stop();
        // The host has aborted the module's signal, so running turns end now; their notes land before the database closes.
        await Promise.all([chat.idle(), boardChat.idle()]);
        await db.close();
      },
    };
  },
};
