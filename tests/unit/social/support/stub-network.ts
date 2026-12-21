import type { Connector, ConnectorFactory, HealthReport, PublishOutcome, RenderedPost } from "../../../../src/modules/social/connectors/contract.js";
import type { NetworkCapabilities, Post, PublishablePost, Violation } from "../../../../src/modules/social/model/types.js";

export const STUB_CAPS: NetworkCapabilities = {
  network: "stubnet",
  text: { maxChars: 200, formats: ["bold", "italic"], links: true },
  media: {
    maxItems: 3, maxPhotos: 3, maxVideos: 1, allowMix: false,
    photoMimeTypes: ["image/jpeg", "image/png"], videoMimeTypes: ["video/mp4"],
    maxPhotoBytes: 1_000_000, maxVideoBytes: 5_000_000, maxVideoSeconds: 60, needsPublicUrl: false,
  },
  history: "network",
  stats: { source: "none", metrics: [] },
};

/** A fourth network, implemented only against the connector contract (SC-006). Remote state is in memory. */
export class StubConnector implements Connector {
  readonly network = "stubnet";
  readonly remote = new Map<string, { id: string; text: string }>();
  publishCalls = 0;
  capabilities(): NetworkCapabilities { return STUB_CAPS; }
  validate(post: Post): Violation[] {
    return post.text.includes("forbidden") ? [{ code: "SOCIAL_PUBLISH_REJECTED", message: "x" }] : [];
  }
  render(post: Post): RenderedPost {
    const dropsStrike = post.formats.length > 0 ? [] : [];
    return { text: post.text, formats: post.formats, links: post.links, media: post.media, notes: dropsStrike };
  }
  async publish(post: PublishablePost, idempotencyKey: string): Promise<PublishOutcome> {
    this.publishCalls += 1;
    const known = this.remote.get(idempotencyKey);
    if (known !== undefined) return { status: "published", remoteId: known.id, url: `https://stub.example/${known.id}` };
    const id = `r${this.remote.size + 1}`;
    this.remote.set(idempotencyKey, { id, text: post.text });
    return { status: "published", remoteId: id, url: `https://stub.example/${id}` };
  }
  async readHistory(): Promise<[]> { return []; }
  async health(): Promise<HealthReport> { return { capabilities: { publishing: { state: "ready", code: "SOCIAL_READY" }, history: { state: "ready", code: "SOCIAL_READY" } } }; }
}

export const stubFactory: ConnectorFactory = () => new StubConnector();
