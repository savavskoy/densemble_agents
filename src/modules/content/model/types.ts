export type SpaceKind = "simple" | "team";
/** `approved` is the Planning queue: posts that may be scheduled. */
export type Column = "drafts" | "work" | "ready" | "approved" | "scheduled" | "comment" | "published";
export type PublishState = "waiting" | "handed" | "due" | "missed" | "failed";
export type Expects = "video" | "photo" | "audio" | "file";
export type MaterialKind = "video" | "photo" | "audio" | "file";

export const COLUMNS: readonly Column[] = ["drafts", "work", "ready", "approved", "scheduled", "comment", "published"];

/** Columns of a space kind; Ready (approval) exists only in a team space: a simple space goes from In work to the queue. */
export function columnsOf(kind: SpaceKind): Column[] {
  return COLUMNS.filter((column) => column !== "ready" || kind === "team");
}

export interface Person { kind: "person"; email: string; name: string }

/**
 * Who acts. A person is known by email; an agent by its persona id. In a post's chat on the board the agent acts on
 * the word of `speaker`, the person who wrote to it; elsewhere (the owner's own chat) `ownerWord` stands for the owner.
 */
export type Actor = Person | { kind: "agent"; agentId: string; ownerWord: boolean; speaker?: Person };

export const actorId = (actor: Actor): string => actor.kind === "person" ? `person:${actor.email}` : `agent:${actor.agentId}`;

export interface Space {
  id: string; name: string; kind: SpaceKind; createdAt: number;
  /** `approver`: may approve posts in Ready of a team space (FR-002a). */
  members: { email: string; name: string; approver: boolean }[];
  agents: string[];
  accounts: { account: string; label: string; network: string }[];
  commands: SpaceCommands;
}

/** Quick commands of a space (FR-044): a shared set for every network and sets for single network kinds. */
export interface SpaceCommands { all: string[]; networks: Record<string, string[]> }

/** What a space shows until its commands are first changed (FR-048). */
export const DEFAULT_COMMANDS: readonly string[] = ["Адаптуй під інші соцмережі", "Додай необхідні посилання"];

export interface ChecklistItem {
  id: string; ideaId: string; postId: string | null; description: string; assignee: string | null;
  expects: Expects | null; slot: number | null; done: boolean; materialId: string | null; position: number;
}

export interface Idea {
  id: string; spaceId: string; title: string; body: string; source: string; author: string;
  state: "open" | "set_aside" | "done"; proposed: { account: string; format: string }[];
  createdAt: number; updatedAt: number;
  /** A person pressed «Залишити файли» (spec 021): its files stay after its posts are done. */
  keepFiles: boolean;
}

/** Colours of directions (spec 015 FR-001), in the order a new direction takes them; an elephant without one is grey. */
export const PALETTE: readonly string[] = ["#7A5C9E", "#548A83", "#3F6E9E", "#B8613D", "#4E8A5A", "#C3962C", "#A0466B"];
export const NO_DIRECTION = "#80878A";

/** A group of a space's elephants (spec 015); it carries the colour. */
export interface Direction { id: string; spaceId: string; name: string; color: string; position: number; createdAt: number }

/**
 * A theme of a space shown from many angles (spec 015). `favourite` is its place among the space's favourites, null
 * when it is not one; an archived elephant is never a favourite.
 */
export interface Elephant {
  id: string; spaceId: string; name: string; directionId: string | null; archived: boolean; favourite: number | null;
  createdAt: number; updatedAt: number;
}

export type ElephantState = "favourite" | "active" | "archived";

/**
 * A stored file. `width`, `height` and `duration` (seconds) of a video, from `reels` when it ran on upload (spec 018); null
 * when unknown. Spec 021: it belongs to exactly one of an idea, an elephant, the space's shelf (`library`) or a board chat
 * (`chatId`, an attachment); `source` is the link it came from; `freedAt`, when its content left the disk.
 */
export interface Material {
  id: string; spaceId: string; ideaId: string | null; name: string; mime: string; kind: MaterialKind; bytes: number;
  sha256: string; file: string; addedBy: string; createdAt: number;
  width: number | null; height: number | null; duration: number | null;
  elephantId: string | null; library: boolean; chatId: string | null; source: string; freedAt: number | null; usedAt: number | null;
}

/** How long files live (spec 021): a done post's files, and a board chat's attachments kept nowhere. */
export const DONE_FILES_DAYS = 7;
export const CHAT_FILES_DAYS = 30;

export interface MediaRef { materialId: string; alt?: string }

/** A meme an agent suggests for a post (spec 012, FR-031): a photo material and, optionally, its template on a meme site. */
export interface MemeRef { materialId: string; template?: string }

/**
 * A version holds the text of every network of the post (by account id) and the media they share; `textOnly` networks go out without media.
 * `firstComments` (spec 014): the optional first comment of a network, added under the post once it is out.
 */
export interface PostVersion {
  n: number; texts: Record<string, string>; media: MediaRef[]; textOnly: string[]; firstComments: Record<string, string>;
  /** The title of a network that has one, by account (YouTube Shorts in a vertical video, spec 018). */
  titles: Record<string, string>;
  author: string; note: string; createdAt: number;
}

/** The first comment of a published network (spec 014): owed until a person adds it under the post and marks it added. */
export type CommentState = "owed" | "added";

/** How long a first comment may be on a network (spec 014 FR-003); other networks get a Telegram message's length. */
export const COMMENT_LIMITS: Readonly<Record<string, number>> = { threads: 500, linkedin: 1_250, telegram: 4_096, instagram: 2_200 };
export const commentLimit = (network: string): number => COMMENT_LIMITS[network] ?? 4_096;

/**
 * What a person had open on the board when writing to an agent (spec 012, FR-034–FR-036), as the page sends it: the open
 * network, texts typed but not saved (by account), and in draft review the draft's place in the row. Kept only for that
 * message, never stored.
 */
export interface Screen {
  network?: string | undefined; unsaved?: Record<string, string> | undefined; review?: { position: number; total: number } | undefined;
  /** A vertical video's script and titles typed but not saved (spec 018 FR-020). */
  script?: string | undefined; titles?: Record<string, string> | undefined;
}

/** What the board showed when a person wrote in its chat (spec 019 FR-004); sent by the page, fitted, never stored. */
export interface BoardScreen {
  view?: "board" | "mine" | "calendar" | undefined;
  /** The elephant filter: an elephant id, `dir:<direction id>` or `none` (posts without an elephant). */
  filter?: string | undefined;
}

export interface Approval { id: string; version: number; step: "team" | "owner"; by: string; via: string | null; at: number; clearedAt: number | null }

/** The longest voice message, as in Telegram (the core's recognition limit). */
export const VOICE_SECONDS = 600;

/**
 * A voice message in a chat of the board: its sound (`file`, kept `CHAT_FILES_DAYS`) and how its recognition goes. Its text is
 * the message's text, empty until heard. It belongs to a post's chat or to a person's board chat.
 */
export interface Voice {
  id: string; spaceId: string; postId: string | null; chatId: string | null; file: string; mime: string; bytes: number;
  /** Seconds. */
  duration: number;
  /** Loudness over the recording, 0–100. */
  peaks: number[];
  state: "recognising" | "ready" | "failed"; code: string | null; author: string; createdAt: number;
}

/** `attachments`: material ids sent with the message (spec 021); `voice`: the voice message it is, by id. */
export interface Comment {
  id: string; postId: string | null; ideaId: string | null; author: string; text: string; forAgent: boolean; seenAt: number | null; createdAt: number;
  attachments: string[]; voice: string | null;
}

export type TargetState = "waiting" | "handed" | "due" | "missed" | "failed" | "published";

/** One network of a post (mockup: a tab with its own text); `on: false` keeps its text but does not publish it. */
export interface PostTarget {
  account: string; on: boolean; position: number; state: TargetState | null; socialId: string | null; code: string | null;
  url: string | null; publishedAt: number | null; publishedBy: string | null;
  /** Its first comment once the network is out; null when none is owed (spec 014). */
  comment: CommentState | null;
}

/** One post for one or more networks of a space: shared media, checklist, approvals and time (mockup). */
export interface Post {
  id: string; spaceId: string; ideaId: string; title: string; why: string; format: string; column: Column; version: number;
  targets: PostTarget[];
  /** The time all its networks go out. */
  at: number | null;
  /** Summary of its networks' states while scheduled: the most urgent one. */
  publishState: PublishState | null;
  code: string | null; publishedAt: number | null; createdAt: number; updatedAt: number;
  /** When it reached Published (spec 021): its files go `DONE_FILES_DAYS` later. */
  doneAt: number | null;
  /** Memes suggested by an agent; never published, and not part of the post's versions. */
  memes: MemeRef[];
  /** A vertical video's script (spec 018): a brief for people, never published and not part of the versions. */
  script: string;
}

export type VariantState = "rendering" | "ready" | "failed";

/**
 * A video the agent edited for a vertical video post (spec 018 FR-026–FR-028): shown in the post's chat, never a version
 * until a person chooses it. `n` is its number within the post; `material` is the rendered file once ready.
 */
export interface Variant {
  id: string; postId: string; n: number; state: VariantState; materialId: string | null; code: string | null;
  request: unknown; note: string; author: string; createdAt: number; doneAt: number | null;
}
