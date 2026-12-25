import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NetworkRegistry, type Connector, type ConnectorFactory, type HealthReport, type PublishOutcome, type RenderedPost } from "../../../../src/modules/social/connectors/contract.js";
import { SocialService } from "../../../../src/modules/social/core/service.js";
import { SocialError } from "../../../../src/modules/social/model/reasons.js";
import type { NetworkCapabilities, Post, PublishablePost, Violation } from "../../../../src/modules/social/model/types.js";
import { MediaStoreRegistry, type MediaStoreFactory } from "../../../../src/modules/social/media/store.js";
import { memoryMediaStoreFactory } from "../../../../src/modules/social/media/memory.js";
import type { AbilityCall, Json, ModuleJob, ModuleSchedule, Scope } from "../../../../src/modules/core-api.js";
import { socialSettingsSchema, type SocialSettings } from "../../../../src/modules/social/settings.js";
import { invokeAbility } from "../../../../src/modules/social/abilities.js";
import type { TrackedLinks } from "../../../../src/modules/social/api.js";

export const T0 = Date.UTC(2026, 11, 5, 12, 0, 0);

export class FakeClock { t = T0; now = (): number => this.t; }

/** The core scheduler as documented: a fired job is removed before its handler runs (at most once). */
export class FakeSchedule implements ModuleSchedule {
  readonly jobs = new Map<string, ModuleJob>();
  private due: ((job: ModuleJob) => void | Promise<void>) | undefined;
  private missed: ((job: ModuleJob) => void | Promise<void>) | undefined;
  private readonly clock: FakeClock;
  constructor(clock: FakeClock) { this.clock = clock; }
  at(key: string, dueAt: number, payload: Json): void { this.jobs.set(key, { key, dueAt, payload }); }
  cancel(key: string): boolean { return this.jobs.delete(key); }
  list(): ModuleJob[] { return [...this.jobs.values()]; }
  onDue(handler: (job: ModuleJob) => void | Promise<void>): void { this.due = handler; }
  onMissed(handler: (job: ModuleJob) => void | Promise<void>): void { this.missed = handler; }
  /** Moves time and fires what is due, like the 15 s poll. */
  async advance(ms: number): Promise<void> {
    this.clock.t += ms;
    await this.poll();
  }
  async poll(): Promise<void> {
    for (const job of [...this.jobs.values()].filter((item) => item.dueAt <= this.clock.t).sort((a, b) => a.dueAt - b.dueAt)) {
      if (!this.jobs.delete(job.key)) continue;
      await this.due?.(job);
    }
  }
  /** Service start: jobs overdue by more than 120 s go to onMissed. */
  async startup(): Promise<void> {
    for (const job of [...this.jobs.values()].filter((item) => item.dueAt < this.clock.t - 120_000)) {
      this.jobs.delete(job.key);
      await this.missed?.(job);
    }
  }
}

export interface FakeBehaviour {
  publish?: (post: PublishablePost, key: string) => Promise<PublishOutcome>;
  health?: () => Promise<HealthReport>;
  /** Adds the first comment (spec 017); declare `caps.firstComment` too. */
  comment?: (remoteId: string, text: string, key: string) => Promise<PublishOutcome>;
  caps?: Partial<NetworkCapabilities>;
}

export const FAKE_CAPS: NetworkCapabilities = {
  network: "fake",
  text: { maxChars: 100, formats: ["bold", "italic"], links: true },
  media: { maxItems: 2, maxPhotos: 2, maxVideos: 0, allowMix: false, photoMimeTypes: ["image/png", "image/jpeg"], videoMimeTypes: [],
    maxPhotoBytes: 1000, maxVideoBytes: 0, needsPublicUrl: false },
  history: "none",
  stats: { source: "none", metrics: [] },
};

export class FakeConnector implements Connector {
  readonly network = "fake";
  publishCalls: { key: string; post: PublishablePost }[] = [];
  commentCalls: { remoteId: string; text: string; key: string }[] = [];
  /** Bytes of media at publish time, kept by the fake because the copies are deleted afterwards. */
  copies: Buffer[] = [];
  behaviour: FakeBehaviour;
  constructor(behaviour: FakeBehaviour = {}) { this.behaviour = behaviour; }
  capabilities(): NetworkCapabilities { return { ...FAKE_CAPS, ...this.behaviour.caps }; }
  validate(_post: Post): Violation[] { return []; }
  render(post: Post): RenderedPost { return { text: post.text, formats: post.formats, links: post.links, media: post.media, notes: ["note"] }; }
  async publish(post: PublishablePost, key: string): Promise<PublishOutcome> {
    this.publishCalls.push({ key, post });
    for (const item of post.media) this.copies.push(readFileSync(item.path));
    return this.behaviour.publish ? this.behaviour.publish(post, key) : { status: "published", remoteId: `r${this.publishCalls.length}`, url: `https://fake.example/${this.publishCalls.length}` };
  }
  async health(): Promise<HealthReport> { return this.behaviour.health ? this.behaviour.health() : { capabilities: {} }; }
  async comment(remoteId: string, text: string, key: string): Promise<PublishOutcome> {
    this.commentCalls.push({ remoteId, text, key });
    return this.behaviour.comment ? this.behaviour.comment(remoteId, text, key) : { status: "published", remoteId: `c${this.commentCalls.length}` };
  }
}

export const fakeCall = (agentId: string, workspace: string, owner = true): AbilityCall => ({
  scope: { ownerId: 1, botId: "b", chatId: 2, topicId: null } satisfies Scope, agentId, userId: 1, owner, workspace,
  signal: new AbortController().signal,
});

export interface HarnessOptions {
  accounts?: { id: string; network: string; displayName: string; permittedAgents?: string[] }[];
  mediaStore?: { kind: string };
  secrets?: Record<string, string>;
  behaviours?: Record<string, FakeBehaviour>;
  brokenFactory?: Set<string>;
  extraNetworks?: (registry: NetworkRegistry) => void;
  timeouts?: { healthMs?: number; publishMs?: number };
  trackedLinks?: () => TrackedLinks | undefined;
  mediaStoreFactory?: MediaStoreFactory;
}

export function createHarness(options: HarnessOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), "social-test-"));
  const dataPath = join(root, "data");
  const workspace = join(root, "ws");
  mkdirSync(workspace, { recursive: true });
  const clock = new FakeClock();
  const schedule = new FakeSchedule(clock);
  const notices: { text: string; key: string }[] = [];
  const chat: { scope: Scope; text: string }[] = [];
  const diagnostics: string[] = [];
  const seen = new Set<string>();
  const control = { ready: true, coordinator: true, chatRefuses: false };
  const secrets = options.secrets ?? {};
  const connectors = new Map<string, FakeConnector>();
  const registry = new NetworkRegistry();
  const factory: ConnectorFactory = (env) => {
    if (options.brokenFactory?.has(env.account.id)) throw new SocialError("SOCIAL_CREDENTIALS_MISSING");
    let connector = connectors.get(env.account.id);
    if (connector === undefined) { connector = new FakeConnector(options.behaviours?.[env.account.id]); connectors.set(env.account.id, connector); }
    return connector;
  };
  registry.register("fake", factory);
  options.extraNetworks?.(registry);
  const stores = new MediaStoreRegistry().register("memory", options.mediaStoreFactory ?? memoryMediaStoreFactory);
  const settings: SocialSettings = socialSettingsSchema.parse({
    accounts: (options.accounts ?? [{ id: "main", network: "fake", displayName: "Main", permittedAgents: ["writer"] }]),
    ...(options.mediaStore === undefined ? {} : { mediaStore: options.mediaStore }),
  });
  let service: SocialService;
  const build = (): SocialService => {
    service = new SocialService({
      settings, dataPath, schedule, networks: registry, mediaStores: stores, now: clock.now,
      ...(options.timeouts === undefined ? {} : { timeouts: options.timeouts }),
      ...(options.trackedLinks === undefined ? {} : { trackedLinks: options.trackedLinks }),
      core: { notifyOwner: (text, key) => { if (!control.ready) return false; if (seen.has(key)) return true; seen.add(key); notices.push({ text, key }); return true; },
        get canNotifyOwner() { return control.coordinator; }, secrets: { get: (name) => secrets[name] } },
      chat: { send: (scope, text) => { if (!control.ready || control.chatRefuses) return false; chat.push({ scope, text }); return true; },
        sendFile: async () => false, wake: async () => false },
      diagnostics: { record: (code) => { diagnostics.push(code); } },
      deadline: (ms) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), ms);
        timer.unref();
        return { signal: controller.signal, cancel: () => clearTimeout(timer) };
      },
    });
    service.start();
    return service;
  };
  build();
  return {
    root, dataPath, workspace, clock, schedule, notices, chat, connectors, settings, control, diagnostics,
    get service(): SocialService { return service; },
    /** Simulates a service restart on the same data and the same core scheduler store. */
    restart(): SocialService { service.stop(); return build(); },
    /** The agent chat refuses messages until the returned function is called. */
    chatRefuse(): () => void { control.chatRefuses = true; return () => { control.chatRefuses = false; }; },
    writeFile(name: string, size = 10): string { const path = join(workspace, name); writeFileSync(path, Buffer.alloc(size, 1)); return path; },
    call: (agentId: string) => fakeCall(agentId, workspace),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    invoke: (name: string, args: unknown, agentId = "writer", owner = true): Promise<any> => invokeAbility(service, name, args, fakeCall(agentId, workspace, owner)),
    inMinutes: (minutes: number): string => new Date(clock.t + minutes * 60_000).toISOString(),
  };
}
