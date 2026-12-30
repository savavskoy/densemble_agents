import { describe, reasons } from "../model/reasons.js";
import { columnsOf, commentLimit, DONE_FILES_DAYS, type Voice, type Actor, type Direction, type Elephant, type Idea, type Material, type Post, type PostVersion,
  type Space } from "../model/types.js";
import { VERTICAL, videoNetwork, videoWarnings } from "../model/video.js";
import { firstCommentOf, textOf, titleOf, type Board, type PostDetail, type Role } from "./board.js";
import type { ConverseActivity } from "../../core-api.js";

/** What an untitled post or idea is called until its first text names it. */
const UNTITLED = "Без назви";

/** Read models of the board for the web page and for agents (docs/http-api.md). */
export class Views {
  private readonly board: Board;
  private readonly ownerEmail: string;
  private readonly ownerName: string;
  private readonly thinking: (postId: string) => boolean;
  private readonly addsComment: (account: string) => boolean;
  private readonly rendering: (variantId: string) => number | undefined;
  /** Spec 021: a freed file is being downloaded back from its source. */
  fetching: (materialId: string) => boolean = () => false;
  /** What the agent is doing now about a post or idea (its running turn's steps); set by the module. */
  activity: (id: string) => ConverseActivity | undefined = () => undefined;

  /**
   * `addsComment`: `social` adds the account's first comment itself (spec 017); `rendering`: the percent of a variant
   * being rendered (spec 018).
   */
  constructor(board: Board, ownerEmail: string, ownerName: string, thinking: (postId: string) => boolean = () => false,
    addsComment: (account: string) => boolean = () => false, rendering: (variantId: string) => number | undefined = () => undefined) {
    this.board = board;
    this.ownerEmail = ownerEmail;
    this.ownerName = ownerName;
    this.thinking = thinking;
    this.addsComment = addsComment;
    this.rendering = rendering;
  }

  nameOf(author: string, space?: Space): string {
    if (author.startsWith("agent:")) return author.slice(6);
    if (author === "social") return "social";
    if (author === "content") return "Дошка";
    const email = author.startsWith("person:") ? author.slice(7) : author;
    if (email === this.ownerEmail) return this.ownerName;
    return space?.members.find((member) => member.email === email)?.name ?? email;
  }

  space(space: Space, role: Role) {
    return { ...space, role, columns: columnsOf(space.kind) };
  }

  /** `elephants`: the idea's elephant ids, main first, when already loaded (the board loads them for all ideas at once). */
  async idea(idea: Idea, space: Space, elephants?: readonly string[]) {
    const items = await this.board.itemsOfIdea(idea.id);
    const posts = await this.board.listPosts(idea.spaceId, { ideaId: idea.id });
    return {
      id: idea.id, title: idea.title || UNTITLED, body: idea.body, source: idea.source, author: idea.author, authorName: this.nameOf(idea.author, space),
      state: idea.state, proposed: idea.proposed, createdAt: idea.createdAt, openItems: items.filter((item) => !item.done).length, posts: posts.length,
      thinking: this.thinking(idea.id), ...withActivity(this.activity(idea.id)),
      elephants: [...(elephants ?? (await this.board.ideaElephants([idea.id])).get(idea.id) ?? [])],
    };
  }

  /** A space's directions and elephants for the page (spec 015). */
  zoo(zoo: { directions: readonly Direction[]; elephants: readonly Elephant[] }) {
    return {
      directions: zoo.directions.map((direction) => ({ id: direction.id, name: direction.name, color: direction.color, position: direction.position })),
      elephants: zoo.elephants.map((elephant) => this.elephant(elephant)),
    };
  }

  elephant(elephant: Elephant) {
    return { id: elephant.id, name: elephant.name, direction: elephant.directionId, archived: elephant.archived, favourite: elephant.favourite,
      createdAt: elephant.createdAt, updatedAt: elephant.updatedAt };
  }

  /**
   * The networks of a post with their account and publishing state; `text` and `firstComment` only when a version is
   * given. `comment` is the first comment's state once the network is out (spec 014): owed, added or null; `commentAuto`,
   * that `social` adds it itself (spec 017).
   */
  nets(post: Post, space: Space, version?: PostVersion) {
    return post.targets.map((target) => {
      const account = space.accounts.find((item) => item.account === target.account);
      const network = account?.network ?? "manual";
      return {
        account: target.account, label: account?.label ?? target.account, network, on: target.on,
        state: target.state, code: target.code, cause: target.code === null ? null : reasons[target.code]?.cause ?? target.code, url: target.url,
        comment: target.comment,
        ...(version === undefined ? {} : { text: textOf(version, target.account), textOnly: version.textOnly.includes(target.account),
          firstComment: firstCommentOf(version, target.account), commentLimit: commentLimit(network),
          commentAuto: network !== "manual" && this.addsComment(target.account),
          // Spec 018: a vertical video network's title (YouTube Shorts) and limits.
          title: titleOf(version, target.account), video: videoNetwork(network) ?? null }),
      };
    });
  }

  /** `elephants`: those of the post's idea, main first, when already loaded. */
  async card(post: Post, space: Space, actor: Actor, role: Role, ideaTitle?: string, elephants?: readonly string[]) {
    const version = await this.board.currentVersion(post);
    const [cover] = version.media;
    const coverMaterial = cover === undefined ? undefined : (await this.board.materialsOf([cover.materialId]))[0];
    const approvals = await this.board.currentApprovals(post);
    const code = post.code;
    const missing = await this.board.openItemsOf(post);
    return {
      id: post.id, ideaId: post.ideaId, ideaTitle: (ideaTitle ?? (await this.board.idea(actor, post.ideaId)).idea.title) || UNTITLED,
      title: post.title || UNTITLED, why: post.why, format: post.format, column: post.column, version: post.version,
      nets: this.nets(post, space),
      cover: coverMaterial === undefined || coverMaterial.freedAt !== null || (coverMaterial.kind !== "photo" && coverMaterial.kind !== "video") ? null
        : { materialId: coverMaterial.id, kind: coverMaterial.kind, url: `/files/${coverMaterial.id}` },
      mediaCount: version.media.length,
      noVideo: post.format === VERTICAL && version.media.length === 0,
      missing: missing.map((item) => ({ id: item.id, description: item.description, assignee: item.assignee, expects: item.expects })),
      at: post.at, publishState: post.publishState, code, cause: code === null ? null : reasons[code]?.cause ?? code,
      url: post.targets.find((target) => target.url !== null)?.url ?? null,
      approvals: approvals.map((item) => ({ step: item.step, by: item.by, byName: this.nameOf(item.by, space), via: item.via, version: item.version, at: item.at })),
      comments: (await this.board.commentCount(post.id)),
      commentsOwed: post.targets.filter((target) => target.on && target.comment === "owed").length,
      thinking: this.thinking(post.id),
      waits: await this.board.waitsOn(post, actor, space, role),
      updatedAt: post.updatedAt,
      publishedAt: post.publishedAt ?? post.targets.reduce<number | null>((latest, target) =>
        target.publishedAt === null || (latest !== null && latest >= target.publishedAt) ? latest : target.publishedAt, null),
      elephants: [...(elephants ?? (await this.board.ideaElephants([post.ideaId])).get(post.ideaId) ?? [])],
    };
  }

  /** Spec 021: `source`, and `freed` once its content left the disk (`fetching` while it comes back from the source). */
  material(material: Material, space: Space) {
    return {
      id: material.id, name: material.name, mime: material.mime, kind: material.kind, bytes: material.bytes,
      addedBy: material.addedBy, addedByName: this.nameOf(material.addedBy, space), createdAt: material.createdAt, url: `/files/${material.id}`,
      width: material.width, height: material.height, duration: material.duration,
      source: material.source, freed: material.freedAt !== null, ...(this.fetching(material.id) ? { fetching: true } : {}),
    };
  }

  /** A voice message for the page: `cause` says why it has no text; the text itself is the message's. */
  voice(voice: Voice | undefined): { voice?: Record<string, unknown> } {
    return voice === undefined ? {} : { voice: { id: voice.id, url: `/voices/${voice.id}`, duration: voice.duration, peaks: voice.peaks,
      state: voice.state, cause: voice.code === null ? null : reasons[voice.code]?.cause ?? voice.code } };
  }

  /**
   * What happens to a post's files (spec 021 FR-080): `removeAt` while a done post's files wait to go, `gone` once they
   * went, `keep` when a person pressed «Залишити файли». Null while the post is not done.
   */
  async files(post: Post, idea: Idea, materials: readonly Material[]) {
    if (post.column !== "published" || post.doneAt === null) return null;
    const posts = await this.board.listPosts(post.spaceId, { ideaId: idea.id });
    const done = posts.every((item) => item.column === "published" && item.doneAt !== null);
    const last = Math.max(...posts.map((item) => item.doneAt ?? 0));
    const own = materials.filter((material) => material.ideaId === idea.id);
    return { keep: idea.keepFiles, gone: own.length > 0 && own.every((material) => material.freedAt !== null),
      removeAt: done && !idea.keepFiles && own.some((material) => material.freedAt === null) ? last + DONE_FILES_DAYS * 86_400_000 : null };
  }

  async board_(spaceId: string, actor: Actor) {
    const { space, role } = await this.board.readSpace(spaceId, actor);
    const ideas = await this.board.listIdeas(spaceId, "open");
    const titles = new Map((await this.board.listIdeas(spaceId, null)).map((idea) => [idea.id, idea.title]));
    const posts = await this.board.listPosts(spaceId);
    const elephants = await this.board.ideaElephants([...titles.keys()]);
    return {
      space: this.space(space, role),
      ideas: await Promise.all(ideas.map((idea) => this.idea(idea, space, elephants.get(idea.id) ?? []))),
      posts: await Promise.all(posts.map((post) => this.card(post, space, actor, role, titles.get(post.ideaId), elephants.get(post.ideaId) ?? []))),
      ...this.zoo(await this.board.zoo(spaceId)),
    };
  }

  /** What the actor may do with the post now; the board re-checks every action. */
  allowed(detail: PostDetail, actor: Actor, role: Role) {
    const { post, space } = detail;
    const ownerSay = role === "owner" || (actor.kind === "agent" && actor.ownerWord);
    const named = actor.kind === "person" && space.members.some((member) => member.email === actor.email && member.approver);
    const approver = space.kind === "team" && post.column === "ready" && (ownerSay || (role === "member" && named));
    const scheduler = space.kind === "simple" ? ownerSay : role === "member" || ownerSay;
    const notHanded = !post.targets.some((target) => target.state === "handed" || target.state === "published");
    return {
      edit: post.column === "work", work: post.column === "drafts", drafts: post.column === "work",
      ready: post.column === "work" && (space.kind === "team" || ownerSay),
      approve: approver, send_back: approver,
      schedule: scheduler && (post.column === "approved" || (post.column === "scheduled" && notHanded)),
      unschedule: scheduler && post.column === "scheduled" && notHanded,
      published: scheduler && post.column === "scheduled" && post.targets.some((target) => target.on && target.state !== "published" && target.state !== "handed"),
      // Spec 014 FR-006: every person of the space adds first comments; the board re-checks agents' word.
      comment_added: (post.column === "scheduled" || post.column === "comment") && post.targets.some((target) => target.on && target.comment !== null),
      delete: post.column === "drafts" || post.column === "work",
      rename: post.column !== "published",
      // Spec 018: people edit the script In work, and a vertical video's checklist and materials once it is out of Drafts.
      script: post.format === VERTICAL && post.column === "work",
      checklist: post.format !== VERTICAL || post.column !== "drafts",
      choose: post.format === VERTICAL && post.column === "work",
    };
  }

  async post(postId: string, actor: Actor) {
    const detail = await this.board.post(actor, postId);
    const voices = await this.board.voicesOf(detail.comments.map((comment) => comment.voice));
    const role = (await this.board.role(detail.space.id, actor)) as Role;
    const space = detail.space;
    const version = (v: PostDetail["current"]) => ({ n: v.n, texts: v.texts, media: v.media, textOnly: v.textOnly, firstComments: v.firstComments, titles: v.titles, author: v.author, authorName: this.nameOf(v.author, space),
      note: v.note, createdAt: v.createdAt });
    const byId = new Map(detail.materials.map((material) => [material.id, material]));
    const vertical = detail.post.format === VERTICAL;
    const [video] = vertical ? detail.current.media.flatMap((ref) => byId.get(ref.materialId) ?? []) : [];
    // Variants and every video that was once in the slot are the post's videos, not materials people edit from.
    const variantFiles = new Set([...detail.variants.flatMap((variant) => variant.materialId === null ? [] : [variant.materialId]),
      ...(vertical ? detail.versions.flatMap((item) => item.media.map((ref) => ref.materialId)) : [])]);
    const network = (account: string) => space.accounts.find((item) => item.account === account)?.network ?? "manual";
    return {
      post: await this.card(detail.post, space, actor, role, detail.idea.title),
      idea: await this.idea(detail.idea, space),
      space: this.space(space, role),
      nets: this.nets(detail.post, space, detail.current),
      media: detail.current.media.flatMap((ref) => {
        const material = byId.get(ref.materialId);
        return material === undefined ? [] : [{ ...this.material(material, space), alt: ref.alt ?? null,
          item: detail.checklist.find((item) => item.materialId === material.id)?.id ?? null }];
      }),
      memes: detail.post.memes.flatMap((ref) => {
        const material = byId.get(ref.materialId);
        return material === undefined ? [] : [{ ...this.material(material, space), template: ref.template ?? null,
          inMedia: detail.current.media.some((item) => item.materialId === ref.materialId) }];
      }),
      current: version(detail.current),
      versions: detail.versions.map(version),
      checklist: detail.checklist.map((item) => ({ ...item, assigneeName: item.assignee === null ? null : this.nameOf(item.assignee, space) })),
      materials: detail.materials.filter((material) => !vertical || !variantFiles.has(material.id)).map((material) => this.material(material, space)),
      ...(vertical ? {
        script: detail.post.script,
        video: video === undefined ? null : { ...this.material(video, space),
          warnings: videoWarnings(video, detail.post.targets.filter((target) => target.on).map((target) => network(target.account))) },
        variants: detail.variants.map((variant) => {
          const material = variant.materialId === null ? undefined : byId.get(variant.materialId);
          const request = variant.request as { segments?: unknown } | null;
          return { id: variant.id, n: variant.n, state: variant.state, percent: variant.state === "rendering" ? this.rendering(variant.id) ?? 0 : null,
            material: material === undefined ? null : this.material(material, space), chosen: video !== undefined && video.id === variant.materialId,
            code: variant.code, cause: variant.code === null ? null : reasons[variant.code]?.cause ?? variant.code, note: variant.note,
            segments: request?.segments ?? [], author: variant.author, authorName: this.nameOf(variant.author, space),
            createdAt: variant.createdAt, doneAt: variant.doneAt };
        }),
      } : {}),
      approvals: detail.approvals.filter((item) => item.clearedAt === null)
        .map((item) => ({ step: item.step, by: item.by, byName: this.nameOf(item.by, space), via: item.via, version: item.version, at: item.at })),
      comments: detail.comments.map((comment) => ({ id: comment.id, author: comment.author, authorName: this.nameOf(comment.author, space),
        text: comment.text, forAgent: comment.forAgent, createdAt: comment.createdAt, ...this.voice(voices.get(comment.voice ?? "")),
        attachments: comment.attachments.flatMap((materialId) => { const material = byId.get(materialId);
          return material === undefined ? [] : [this.material(material, space)]; }) })),
      files: await this.files(detail.post, detail.idea, detail.materials),
      allowed: this.allowed(detail, actor, role),
      agentThinking: this.thinking(detail.post.id),
      ...withActivity(this.activity(detail.post.id)),
    };
  }

  message(code: string): string {
    return describe(code);
  }
}

/** A running turn's steps for the page, with the server's clock so the page counts times from its own. */
export function withActivity(activity: ConverseActivity | undefined): { agentActivity?: ConverseActivity & { now: number } } {
  return activity === undefined ? {} : { agentActivity: { ...activity, now: Date.now() } };
}
