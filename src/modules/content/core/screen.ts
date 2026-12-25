import type { BoardScreen, MediaRef, Person, Post, PostVersion, Screen, Space } from "../model/types.js";
import { VERTICAL } from "../model/video.js";
import type { Board } from "./board.js";

/** Longest unsaved text of one network handed to the agent, as a version holds it. */
const TEXT_LIMIT = 100_000;

/**
 * What the page sent, kept to what fits the post (FR-034, FR-037): a network of the post, unsaved texts only for its
 * networks and only when they differ from the saved text. Anything else is dropped, never trusted.
 */
export function fitScreen(post: Post, saved: Record<string, string>, screen: Screen | undefined,
  savedTitles: Record<string, string> = {}): Screen {
  const accounts = new Set(post.targets.map((target) => target.account));
  const fitted: Screen = {};
  if (screen?.network !== undefined && accounts.has(screen.network)) fitted.network = screen.network;
  const unsaved = Object.entries(screen?.unsaved ?? {})
    .filter(([account, text]) => accounts.has(account) && text !== (saved[account] ?? ""))
    .map(([account, text]) => [account, text.slice(0, TEXT_LIMIT)] as const);
  if (unsaved.length > 0) fitted.unsaved = Object.fromEntries(unsaved);
  const review = screen?.review;
  if (review !== undefined && review.position >= 1 && review.position <= review.total) fitted.review = review;
  if (post.format === VERTICAL) {
    if (screen?.script !== undefined && screen.script !== post.script) fitted.script = screen.script.slice(0, TEXT_LIMIT);
    const titles = Object.entries(screen?.titles ?? {}).filter(([account, title]) => accounts.has(account) && title !== (savedTitles[account] ?? ""))
      .map(([account, title]) => [account, title.slice(0, 1_000)] as const);
    if (titles.length > 0) fitted.titles = Object.fromEntries(titles);
  }
  return fitted;
}

const sameMedia = (a: MediaRef[], b: MediaRef[]): boolean => a.map((ref) => ref.materialId).join() === b.map((ref) => ref.materialId).join();

/** The last version written by an agent; undefined when people wrote every version. */
const lastByAgent = (versions: PostVersion[]): PostVersion | undefined => [...versions].reverse().find((version) => version.author.startsWith("agent:"));

/** "changed by people since the last agent version" or "the agent's version, untouched", per text or media. */
function touched(changed: boolean, base: PostVersion | undefined): string {
  if (base === undefined) return "written by people";
  return changed ? `changed by people since the last agent version (v${base.n})` : "the agent's version, untouched";
}

/**
 * The block the agent gets after a person's message in a post's chat (FR-034–FR-036, FR-039): the post as it is on the
 * sender's screen. Read with the sender's own rights, so it holds nothing they could not see.
 */
export async function describeScreen(board: Board, space: Space, post: Post, author: Person, screen: Screen | undefined): Promise<string> {
  const detail = await board.post(author, post.id);
  const current = detail.current;
  const fitted = fitScreen(detail.post, current.texts, screen, current.titles);
  const base = lastByAgent(detail.versions);
  const targets = detail.post.targets;
  const open = targets.find((target) => target.account === fitted.network) ?? targets.find((target) => target.on) ?? targets[0];
  const network = (account: string) => space.accounts.find((entry) => entry.account === account)?.network ?? "manual";
  const lines = [`On ${author.name}'s screen when they wrote this; "this post", "the text", "the picture" and the like mean this, ` +
    `unless they name something else:`];
  if (fitted.review !== undefined) lines.push(`Draft review: this is draft ${fitted.review.position} of ${fitted.review.total}.`);
  if (open !== undefined) lines.push(`Open network: ${open.account} (${network(open.account)}). A request without a network is for this one.`);
  lines.push(`Networks: ${targets.map((target) => {
    const saved = current.texts[target.account] ?? "";
    const state = fitted.unsaved?.[target.account] !== undefined ? "has unsaved edits"
      : touched(base !== undefined && saved !== (base.texts[target.account] ?? ""), base);
    return `${target.account}${target.on ? "" : " (off)"}: ${state}`;
  }).join("; ")}.`);
  for (const [account, text] of Object.entries(fitted.unsaved ?? {})) {
    lines.push(`Text of ${account} on the screen, NOT SAVED yet. If you write a new version, start from it so ${author.name}'s ` +
      `edits are kept; do not repeat it to anyone else:\n"""\n${text}\n"""`);
  }
  for (const [account, title] of Object.entries(fitted.titles ?? {})) {
    lines.push(`Title of ${account} on the screen, NOT SAVED yet; start from it in a new version:\n"""\n${title}\n"""`);
  }
  if (detail.post.format === VERTICAL) {
    // FR-020: "the script" means the script; it is not published and not part of a version.
    lines.push(fitted.script !== undefined
      ? `Script on the screen, NOT SAVED yet. If you change the script, start from it:\n"""\n${fitted.script}\n"""`
      : `Script: ${detail.post.script.trim() === "" ? "empty" : "as saved (read it with content_get)"}.`);
    const [video] = current.media;
    const material = video === undefined ? undefined : detail.materials.find((item) => item.id === video.materialId);
    lines.push(material === undefined ? "Video: none yet (the slot is empty)."
      : `Video: ${material.name}${material.width === null ? "" : `, ${material.width}×${material.height}`}` +
        `${material.duration === null ? "" : `, ${Math.round(material.duration)} s`}, ${touched(base !== undefined && !sameMedia(current.media, base.media), base)}.`);
    if (detail.variants.length > 0) {
      lines.push(`Variants in the chat: ${detail.variants.map((variant) => `${variant.n} (${variant.state}` +
        `${variant.materialId !== null && video?.materialId === variant.materialId ? ", chosen" : ""})`).join(", ")}.`);
    }
  } else {
    lines.push(current.media.length === 0 ? "Media: none." : `Media: ${current.media.length} file(s), ${touched(base !== undefined && !sameMedia(current.media, base.media), base)}.`);
  }
  const openItems = detail.checklist.filter((item) => !item.done);
  if (openItems.length > 0) lines.push(`Still needed from people: ${openItems.map((item) => `"${item.description}"`).join(", ")}.`);
  if (detail.post.memes.length > 0) lines.push(`Meme suggestions: ${detail.post.memes.length}.`);
  const others = (await board.idea(author, detail.post.ideaId)).posts.filter((other) => other.id !== post.id);
  if (others.length > 0) {
    const states = await Promise.all(others.map(async (other) => {
      const versions = await board.versionsOf(other.id);
      const last = versions[versions.length - 1];
      const by = last === undefined ? "" : last.author.startsWith("agent:") ? ", the agent's version, untouched" : ", changed by people";
      return `${other.id} "${other.title}" (${other.column}${by})`;
    }));
    lines.push(`Other posts of this idea: ${states.join("; ")}.`);
  }
  return lines.join("\n");
}

/**
 * The block the agent gets after a person's message in the board chat (spec 019 FR-004): the space and what its board
 * showed. The page's view and filter are kept only when they are known ones of the space, never trusted.
 */
export async function describeBoard(board: Board, space: Space, author: Person, screen: BoardScreen | undefined): Promise<string> {
  const lines = [`On ${author.name}'s screen when they wrote this: the board of content space "${space.name}" (${space.kind}), ` +
    `no post or idea open; "the board", "here" and the like mean this space. Find items with content_list and read them with content_get.`];
  if (screen?.view === "calendar") lines.push("Shown: the calendar of scheduled and published posts.");
  else if (screen?.view === "mine" && space.kind === "team") lines.push(`Shown: only posts waiting on ${author.name}.`);
  const filter = screen?.filter;
  if (filter !== undefined) {
    const zoo = await board.zoo(space.id);
    const direction = filter.startsWith("dir:") ? zoo.directions.find((item) => item.id === filter.slice(4)) : undefined;
    const elephant = zoo.elephants.find((item) => item.id === filter);
    if (filter === "none") lines.push("Filter: only items without an elephant.");
    else if (direction !== undefined) lines.push(`Filter: only items of direction "${direction.name}".`);
    else if (elephant !== undefined) lines.push(`Filter: only items of elephant "${elephant.name}" (${elephant.id}).`);
  }
  return lines.join("\n");
}
