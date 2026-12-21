import { describe, expect, it } from "vitest";
import type { MediaStore } from "../../../../src/modules/social/media/store.js";

const FILE = { path: "/tmp/x.jpg", mimeType: "image/jpeg" };

/** Every `MediaStore` implementation must pass this suite (D10). */
export function mediaStoreContract(name: string, make: () => MediaStore): void {
  describe(`media store contract: ${name}`, () => {
    it("put returns a URL and a handle; the URL does not reveal the file", async () => {
      const store = make();
      const stored = await store.put(FILE, 60);
      expect(stored.url).toMatch(/^[a-z][a-z0-9+.-]*:\/\//);
      expect(stored.handle).not.toBe("");
      expect(stored.url).not.toContain("x.jpg");
      expect(stored.url).not.toContain("/tmp");
    });

    it("gives every put a different, not guessable URL", async () => {
      const store = make();
      const first = await store.put(FILE, 60);
      const second = await store.put(FILE, 60);
      expect(second.url).not.toBe(first.url);
      expect(second.handle).not.toBe(first.handle);
    });

    it("rejects a non-positive ttl", async () => {
      await expect(make().put(FILE, 0)).rejects.toThrow();
    });

    it("remove is idempotent and never throws for unknown handles", async () => {
      const store = make();
      const stored = await store.put(FILE, 60);
      await store.remove(stored.handle);
      await store.remove(stored.handle);
      await store.remove("unknown-handle");
    });

    it("check never throws and reports ok or a fixed code", async () => {
      const result = await make().check();
      expect(typeof result.ok).toBe("boolean");
      if (!result.ok) expect(result.code).toMatch(/^[A-Z][A-Z0-9_]*$/);
    });

    it("declares its kind", () => {
      expect(make().kind).toMatch(/^[a-z][a-z0-9-]*$/);
    });
  });
}
