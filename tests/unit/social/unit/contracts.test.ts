import { describe, expect, it } from "vitest";
import { MemoryMediaStore } from "../../../../src/modules/social/media/memory.js";
import { NetworkRegistry } from "../../../../src/modules/social/connectors/contract.js";
import { mediaStoreContract } from "../support/media-store-contract.js";
import { connectorContract } from "../support/connector-contract.js";
import { StubConnector, stubFactory } from "../support/stub-network.js";
import { createHarness, FakeConnector, T0 } from "../support/harness.js";
import { SocialService } from "../../../../src/modules/social/core/service.js";

connectorContract("stub fourth network", () => new StubConnector(), { idempotentRepeat: true });
connectorContract("fake connector", () => new FakeConnector());
mediaStoreContract("in-memory stub", () => new MemoryMediaStore());

describe("registries", () => {
  it("a media store kind and a network are looked up by name; duplicates are refused", () => {
    const registry = new NetworkRegistry().register("stubnet", stubFactory);
    expect(registry.networks()).toEqual(["stubnet"]);
    expect(() => registry.register("stubnet", stubFactory)).toThrow();
  });

  it("memory store links expire by ttl and vanish on remove", async () => {
    let now = T0;
    const store = new MemoryMediaStore(() => now);
    const stored = await store.put({ path: "/a.jpg", mimeType: "image/jpeg" }, 10);
    expect(store.isLive(stored.url)).toBe(true);
    now += 11_000;
    expect(store.isLive(stored.url)).toBe(false);
    const second = await store.put({ path: "/a.jpg", mimeType: "image/jpeg" }, 10);
    await store.remove(second.handle);
    expect(store.isLive(second.url)).toBe(false);
  });
});

describe("SC-006: a fourth network needs no change in abilities or other connectors", () => {
  it("schedules, publishes, previews and reports health through the unchanged abilities", async () => {
    const h = createHarness({
      accounts: [{ id: "extra", network: "stubnet", displayName: "Extra", permittedAgents: ["writer"] }],
      extraNetworks: (registry) => { registry.register("stubnet", stubFactory); },
    });
    expect(h.service).toBeInstanceOf(SocialService);
    const preview = await h.invoke("social_preview", { account: "extra", post: { text: "hello" } });
    expect(preview).toMatchObject({ ok: true, valid: true });
    const scheduled = await h.invoke("social_schedule", { account: "extra", post: { text: "hello" }, at: h.inMinutes(1) });
    expect(scheduled.ok).toBe(true);
    await h.schedule.advance(61_000);
    const posts = await h.invoke("social_posts", {});
    expect(posts).toMatchObject({ ok: true, posts: [{ state: "published", url: "https://stub.example/r1" }] });
    const health = await h.invoke("social_health", {});
    expect(health).toMatchObject({ ok: true, accounts: [{ id: "extra", state: "ready" }] });
    const accounts = await h.invoke("social_accounts", {});
    expect(JSON.stringify(accounts)).toContain("stubnet");
  });
});
