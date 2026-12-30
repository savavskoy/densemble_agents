import { describe, expect, it } from "vitest";
import type { Connector } from "../../../../src/modules/social/connectors/contract.js";
import { checkAgainst } from "../../../../src/modules/social/core/check.js";
import type { Post } from "../../../../src/modules/social/model/types.js";

const FIXED = /^[A-Z][A-Z0-9_]{0,95}$/;

export interface ContractOptions {
  /** Strings that must never appear in anything the connector returns (credential values used in the test). */
  secretValues?: readonly string[];
  /** The connector passes the idempotency key to its network, so repeating a key creates no second post. */
  idempotentRepeat?: boolean;
  /** Codes the network's own `validate` may give a plain text post (Instagram needs media). */
  textOnlyViolations?: readonly string[];
  /** The network requires a title (YouTube). */
  titled?: boolean;
}

/** Every connector must pass this suite (FR-002, FR-003, SC-006). */
export function connectorContract(name: string, make: () => Connector, options: ContractOptions = {}): void {
  const textPost = (text: string): Post => ({ ...(options.titled === true ? { title: "Title" } : {}), text, formats: [], links: [], media: [] });
  describe(`connector contract: ${name}`, () => {
    it("declares capabilities for its own network", () => {
      const connector = make();
      const caps = connector.capabilities();
      expect(caps.network).toBe(connector.network);
      expect(caps.text.maxChars).toBeGreaterThan(0);
      expect(caps.media.maxItems).toBeGreaterThanOrEqual(0);
      expect(["network", "reader-account", "export-file", "none"]).toContain(caps.history);
      expect(["network", "reader-account", "export-file", "none"]).toContain(caps.stats.source);
    });

    it("accepts a plain short text post and flags text over its limit", () => {
      const connector = make();
      const caps = connector.capabilities();
      expect(checkAgainst(textPost("hello"), caps)).toEqual([]);
      expect(connector.validate(textPost("hello")).map((v) => v.code)).toEqual(options.textOnlyViolations ?? []);
      expect(checkAgainst(textPost("x".repeat(caps.text.maxChars + 1)), caps).map((v) => v.code)).toContain("SOCIAL_TEXT_TOO_LONG");
    });

    it("renders the post text and keeps media order", () => {
      const connector = make();
      const post: Post = { text: "hello", formats: [], links: [], media: [
        { kind: "photo", path: "/a.jpg", mimeType: "image/jpeg", bytes: 1 },
        { kind: "photo", path: "/b.jpg", mimeType: "image/jpeg", bytes: 1 },
      ] };
      const rendered = connector.render(post);
      expect(rendered.text).toContain("hello");
      expect(rendered.media.map((item) => item.path)).toEqual(["/a.jpg", "/b.jpg"]);
      expect(Array.isArray(rendered.notes)).toBe(true);
    });

    it("publishes with a typed outcome and fixed codes", async () => {
      const connector = make();
      const outcome = await connector.publish({ ...textPost("hello"), media: [] }, "key-1");
      expect(["published", "rejected", "unknown"]).toContain(outcome.status);
      if (outcome.status === "published") expect(outcome.remoteId).not.toBe("");
      else expect(outcome.code).toMatch(FIXED);
    });

    if (options.idempotentRepeat === true) {
      it("does not create a second remote post for a repeated idempotency key", async () => {
        const connector = make();
        const first = await connector.publish({ ...textPost("same"), media: [] }, "key-2");
        const second = await connector.publish({ ...textPost("same"), media: [] }, "key-2");
        expect(first).toEqual(second);
      });
    }

    it("only implements optional methods its capabilities declare", () => {
      const connector = make();
      const caps = connector.capabilities();
      if (caps.history === "none") expect(connector.readHistory).toBeUndefined();
      if (caps.stats.source === "none") expect(connector.readStats).toBeUndefined();
    });

    it("health, when implemented, reports declared states with fixed codes and no secrets", async () => {
      const connector = make();
      if (connector.health === undefined) return;
      const report = await connector.health();
      for (const state of Object.values(report.capabilities)) {
        expect(["ready", "degraded", "unavailable", "not_configured"]).toContain(state.state);
        expect(state.code).toMatch(FIXED);
      }
      const text = JSON.stringify(report);
      for (const secret of options.secretValues ?? []) expect(text).not.toContain(secret);
    });

    it("leaks no secret in a publish outcome", async () => {
      const connector = make();
      const text = JSON.stringify(await connector.publish({ ...textPost("hello"), media: [] }, "key-3"));
      for (const secret of options.secretValues ?? []) expect(text).not.toContain(secret);
    });
  });
}
