import { ContentError, describe } from "../model/reasons.js";
import type { Post, PostVersion } from "../model/types.js";
import { VERTICAL } from "../model/video.js";
import type { ModuleJob, ModuleSchedule } from "../../core-api.js";
import { socialCode, type SocialApi, type SocialOutcome, type SocialPostInput } from "../social.js";
import { firstCommentOf, mediaOf, textOf, titleOf, type Board } from "./board.js";
import type { FileStore } from "./files.js";

/** `social` gets the post this long before its time, so its own schedule publishes it on time (FR-020). */
export const HAND_OVER_LEAD_MS = 60_000;
const OUTCOME_POLL_MS = 30_000;
const jobKey = (postId: string): string => `post:${postId}`;

interface Job { postId: string; at: number }

/**
 * Takes a scheduled post out at its time: hands it to `social` when its account has a network there, otherwise marks it
 * due for a person to publish by hand. Uses the core module scheduler, so it survives restarts and reports missed posts
 * instead of publishing late (FR-022).
 */
export class Publisher {
  private timer: NodeJS.Timeout | undefined;
  /** The board is set after construction (the board's hooks call back into the publisher). */
  board!: Board;

  private readonly schedule: ModuleSchedule;
  private readonly files: FileStore;
  private readonly social: () => SocialApi | undefined;
  private readonly record: (code: string) => void;
  private readonly now: () => number;

  constructor(schedule: ModuleSchedule, files: FileStore, social: () => SocialApi | undefined,
    record: (code: string) => void, now: () => number = Date.now) {
    this.schedule = schedule;
    this.files = files;
    this.social = social;
    this.record = record;
    this.now = now;
  }

  /** The module's scheduler handlers route `post:` jobs here (see `owns`). */
  start(run: (task: () => Promise<unknown>) => void): void {
    run(() => this.reconcile());
    this.timer = setInterval(() => run(() => this.pollOutcomes()), OUTCOME_POLL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
  }

  /** Scheduled posts without a job (e.g. after a restore) get one again. */
  private async reconcile(): Promise<void> {
    const keys = new Set(this.schedule.list().map((job) => job.key));
    for (const post of await this.board.waitingPosts()) {
      if (!keys.has(jobKey(post.id))) await this.scheduled(post);
    }
  }

  /**
   * The networks that are on; `network` is "manual" for those published by hand. A vertical video's account names its
   * network even without a connection, so it goes through `social` only when `social` has that account (spec 018 FR-018).
   */
  private async networks(post: Post): Promise<{ account: string; label: string; network: string }[]> {
    const space = await this.board.space(post.spaceId);
    const connected = post.format === VERTICAL ? this.social()?.accounts() ?? [] : [];
    return post.targets.filter((target) => target.on).map((target) => {
      const account = space.accounts.find((item) => item.account === target.account);
      return { account: target.account, label: account?.label ?? target.account,
        network: post.format === VERTICAL && !connected.some((item) => item.id === target.account && item.network === account?.network) ? "manual" : account?.network ?? "manual" };
    });
  }

  private usesSocial(network: string): boolean {
    return network !== "manual" && this.social() !== undefined;
  }

  async scheduled(post: Post): Promise<void> {
    if (post.at === null) return;
    const viaSocial = (await this.networks(post)).some((item) => this.usesSocial(item.network));
    const dueAt = viaSocial ? Math.max(this.now(), post.at - HAND_OVER_LEAD_MS) : post.at;
    this.schedule.at(jobKey(post.id), dueAt, { postId: post.id, at: post.at });
  }

  unscheduled(post: Post): void {
    this.schedule.cancel(jobKey(post.id));
  }

  /** The first comment `social` adds itself for this network (spec 017 FR-014), or "" when it has none or the network cannot. */
  private socialComment(version: PostVersion, account: string): string {
    const comment = firstCommentOf(version, account);
    if (comment.trim() === "") return "";
    return this.social()?.accounts().find((item) => item.id === account)?.firstComment === true ? comment : "";
  }

  /**
   * What `social` gets for one network: that network's text and the shared media, or none for a text-only network
   * (FR-042), and its first comment when `social` adds it there itself (spec 017). A title goes only to a network that has one.
   */
  async input(version: PostVersion, account: string, vertical = false): Promise<SocialPostInput> {
    const media = mediaOf(version, account);
    const materials = await this.board.materialsOf(media.map((ref) => ref.materialId));
    const byId = new Map(materials.map((material) => [material.id, material]));
    const firstComment = this.socialComment(version, account);
    const title = titleOf(version, account);
    return {
      ...(title === "" ? {} : { title }), text: textOf(version, account), formats: [], links: [], ...(firstComment === "" ? {} : { firstComment }),
      media: media.map((ref) => {
        const material = byId.get(ref.materialId);
        if (material === undefined || (material.kind !== "photo" && material.kind !== "video")) throw new ContentError("CONTENT_MEDIA_INVALID");
        return { kind: material.kind, path: this.files.path(material.file), ...(ref.alt === undefined ? {} : { alt: ref.alt }),
          ...(vertical && material.duration !== null && material.duration > 0 ? { durationSeconds: material.duration } : {}) };
      }),
    };
  }

  /** Refuses at scheduling what `social` would refuse on any network (the post stays in the Planning queue with the cause). */
  async check(post: Post, version: PostVersion): Promise<void> {
    const social = this.social();
    if (social === undefined) return;
    for (const item of await this.networks(post)) {
      if (item.network === "manual") continue;
      let result;
      try {
        result = await social.check(item.account, await this.input(version, item.account, post.format === VERTICAL), { workspace: this.files.root });
      } catch (caught) {
        if (caught instanceof ContentError) throw caught;
        throw new ContentError("CONTENT_SOCIAL_REFUSED", `${item.label}: ${socialCode(caught) ?? "SOCIAL_FAILED"}`);
      }
      if (!result.valid) {
        throw new ContentError("CONTENT_SOCIAL_REFUSED", `${item.label}: ${result.violations.map((v) => `${v.message}${v.detail === undefined ? "" : ` (${v.detail})`}`).join("; ")}`);
      }
    }
  }

  private async current(job: ModuleJob): Promise<{ post: Post; job: Job } | undefined> {
    const payload = job.payload as unknown as Job;
    const post = await this.board.postById(payload.postId);
    // A job left over from an earlier time or column is stale.
    if (post === undefined || post.column !== "scheduled" || post.at !== payload.at || !post.targets.some((target) => target.state === "waiting")) return undefined;
    return { post, job: payload };
  }

  owns(job: ModuleJob): boolean {
    return job.key.startsWith("post:");
  }

  /** At its time each network goes to `social`, or becomes due for a person to publish by hand. */
  async due(job: ModuleJob): Promise<void> {
    const found = await this.current(job);
    if (found === undefined) return;
    const { post } = found;
    const space = await this.board.space(post.spaceId);
    const social = this.social();
    const version = await this.board.currentVersion(post);
    const byHand: string[] = [];
    const failed: string[] = [];
    for (const item of await this.networks(post)) {
      if (post.targets.find((target) => target.account === item.account)?.state !== "waiting") continue;
      if (item.network !== "manual" && social !== undefined) {
        try {
          const handed = await social.schedule({
            account: item.account, post: await this.input(version, item.account, post.format === VERTICAL), at: Math.max(post.at ?? 0, this.now() + 5_000),
            by: "content", workspace: this.files.root,
          });
          await this.board.setTargetState(post.id, item.account, "handed", { socialId: handed.id });
        } catch (caught) {
          this.record("CONTENT_SOCIAL_REFUSED");
          await this.board.setTargetState(post.id, item.account, "due", { code: socialCode(caught) ?? "CONTENT_SOCIAL_REFUSED" });
          failed.push(item.label);
        }
        continue;
      }
      await this.board.setTargetState(post.id, item.account, "due", { code: item.network === "manual" ? null : "CONTENT_SOCIAL_UNAVAILABLE" });
      byHand.push(item.label);
    }
    if (failed.length > 0) {
      await this.board.notice(post.spaceId, `content:failed:${post.id}:${post.at}`,
        `Дошка «${space.name}»: «${post.title}» не вдалося передати в social для ${failed.join(", ")}. Опублікуйте вручну на дошці.`);
    }
    if (byHand.length > 0) {
      await this.board.notice(post.spaceId, `content:due:${post.id}:${post.at}`,
        `Дошка «${space.name}»: час публікувати «${post.title}» вручну: ${byHand.join(", ")}. Текст і медіа на дошці.`);
    }
  }

  /** The post's time passed while Densemble was off: not published late, and the owner is told (spec 014 FR-009). */
  async missed(job: ModuleJob): Promise<void> {
    const found = await this.current(job);
    if (found === undefined) return;
    const { post } = found;
    const labels = (await this.networks(post)).filter((item) => post.targets.find((target) => target.account === item.account)?.state === "waiting")
      .map((item) => item.label);
    for (const target of post.targets) {
      if (target.state === "waiting") await this.board.setTargetState(post.id, target.account, "missed", { code: "CONTENT_MISSED" });
    }
    if (labels.length === 0) return;
    const space = await this.board.space(post.spaceId);
    await this.board.notice(post.spaceId, `content:missed:${post.id}:${post.at}`,
      `Дошка «${space.name}»: «${post.title}» не вийшов у ${labels.join(", ")}. ${describe("CONTENT_MISSED")}`);
  }

  /**
   * Follows `social`'s answer for handed networks (published with link, failed with cause). `social` stays quiet about
   * the posts it got from here, so a failure is reported to the owner from here, once (spec 014 FR-009).
   */
  async pollOutcomes(): Promise<void> {
    const social = this.social();
    if (social === undefined) return;
    const handed = await this.board.handedTargets();
    if (handed.length === 0) return;
    const outcomes = new Map(social.outcomes({ ids: handed.map((item) => item.socialId) }).map((item) => [item.id, item]));
    for (const item of handed) {
      const outcome = outcomes.get(item.socialId);
      if (outcome === undefined) continue;
      if (outcome.state === "published") {
        const comment = this.commentOutcome(outcome);
        if (comment !== "wait") await this.board.publishedBySocial(item.postId, item.account, outcome.url, comment);
      } else if (outcome.state === "handed_over") {
        // The video waits in the network's app (TikTok drafts): a person finishes there and marks it published here.
        await this.board.setTargetState(item.postId, item.account, "due", { code: "CONTENT_HANDED_OVER" });
        await this.handedOver(item.postId, item.account, item.socialId);
      } else if (outcome.state === "failed" || outcome.state === "outcome_unknown" || outcome.state === "missed" || outcome.state === "cancelled") {
        await this.board.setTargetState(item.postId, item.account, "failed", { code: outcome.code ?? "CONTENT_SOCIAL_REFUSED" });
        await this.failed(item.postId, item.account, item.socialId, outcome.state, outcome.code);
      }
    }
  }

  /**
   * The first comment `social` was given with the post, as `social` reports it: its outcome, or "wait" while it is being
   * added, so the post is not settled before it (spec 017 FR-014). Null when `social` got none: the manual path of spec 014.
   */
  private commentOutcome(outcome: SocialOutcome): SocialOutcome["comment"] | "wait" {
    return outcome.comment === null || (outcome.comment.state !== "pending" && outcome.comment.state !== "sending") ? outcome.comment : "wait";
  }

  private async handedOver(postId: string, account: string, socialId: string): Promise<void> {
    const post = await this.board.postById(postId);
    if (post === undefined) return;
    const space = await this.board.space(post.spaceId);
    const label = space.accounts.find((item) => item.account === account)?.label ?? account;
    await this.board.notice(post.spaceId, `content:handed-over:${postId}:${account}:${socialId}`,
      `Дошка «${space.name}»: «${post.title}» (${label}). ${describe("CONTENT_HANDED_OVER")}`);
  }

  private async failed(postId: string, account: string, socialId: string, state: string, code: string | null): Promise<void> {
    const post = await this.board.postById(postId);
    if (post === undefined) return;
    const space = await this.board.space(post.spaceId);
    const label = space.accounts.find((item) => item.account === account)?.label ?? account;
    const head = state === "outcome_unknown" ? `невідомо, чи вийшов «${post.title}» у ${label}; повторно не надсилатиму`
      : `«${post.title}» не вийшов у ${label}`;
    const reason = code === null ? describe("CONTENT_SOCIAL_REFUSED") : `${code}.`;
    await this.board.notice(post.spaceId, `content:outcome:${postId}:${account}:${socialId}`,
      `Дошка «${space.name}»: ${head}. ${reason} Опублікуйте вручну на дошці («Опубліковано вручну») або заплануйте знову.`);
  }
}
