import { readFileSync, realpathSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createHarness } from "../support/harness.js";
import { renderPreviewHtml, textToHtml } from "../../../../src/modules/social/preview/render.js";
import { FAKE_CAPS } from "../support/harness.js";

describe("preview and check", () => {
  it("writes one self-contained HTML file with limits and violations, no scripts or buttons", async () => {
    const h = createHarness();
    h.writeFile("pic.png", 2000); // over maxPhotoBytes 1000
    const result = await h.invoke("social_preview", {
      account: "main",
      post: { text: "<b>hi</b> there " + "x".repeat(100), formats: [{ start: 0, end: 3, type: "bold" }, { start: 0, end: 2, type: "strike" }],
        links: [{ start: 4, end: 8, url: "javascript:alert(1)" }], media: [{ kind: "photo", path: "pic.png" }] },
      at: h.inMinutes(30),
    }) as { ok: true; path: string; valid: boolean; violations: { code: string }[] };
    expect(result.ok).toBe(true);
    expect(result.valid).toBe(false);
    const codes = result.violations.map((v) => v.code);
    expect(codes).toEqual(expect.arrayContaining(["SOCIAL_TEXT_TOO_LONG", "SOCIAL_FORMAT_UNSUPPORTED", "SOCIAL_LINK_URL_INVALID", "SOCIAL_MEDIA_TOO_LARGE"]));
    expect(result.path.startsWith(realpathSync(h.workspace))).toBe(true);
    const html = readFileSync(result.path, "utf8");
    expect(html).not.toMatch(/<script|<button|<form|onclick/i);
    expect(html).toContain("hi&lt;/b&gt; there");
    expect(html).not.toContain("<b>");
    expect(html).toContain("SOCIAL_TEXT_TOO_LONG");
    expect(html).toContain("Ліміти мережі");
    expect(html).not.toContain('href="javascript');
    expect(html).toMatch(/_files\/1\.png/);
    expect(h.service.list({ limit: 5 })).toHaveLength(0); // nothing scheduled
    expect(h.schedule.jobs.size).toBe(1); // only the health job
  });

  it("valid post: no violations; formatting and links are rendered", () => {
    const html = renderPreviewHtml({ accountName: "A", network: "fake", caps: FAKE_CAPS, violations: [], mediaFiles: [],
      rendered: { text: "bold link", formats: [{ start: 0, end: 4, type: "bold" }], links: [{ start: 5, end: 9, url: "https://example.com/a?b=1&c=2" }], media: [], notes: [] } });
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain('<a href="https://example.com/a?b=1&amp;c=2"');
    expect(html).toContain("Порушень немає");
    expect(textToHtml({ text: "a\nb", formats: [], links: [], media: [], notes: [] })).toBe("a<br>b");
  });

  it("check is exposed without side effects", async () => {
    const h = createHarness();
    const result = await h.service.check("main", { text: "ok", formats: [], links: [], media: [] }, h.workspace);
    expect(result.valid).toBe(true);
    expect(result.limits.network).toBe("fake");
  });
});

describe("health", () => {
  it("states, expiry warnings and unknown networks", async () => {
    const h = createHarness({
      accounts: [
        { id: "a", network: "fake", displayName: "A", permittedAgents: ["writer"] },
        { id: "b", network: "fake", displayName: "B", permittedAgents: ["writer"] },
        { id: "c", network: "ghost", displayName: "C", permittedAgents: ["writer"] },
      ],
      behaviours: {
        a: { health: async () => ({ capabilities: {}, expiresAt: Date.UTC(2026, 11, 8) }) },
        b: { health: async () => ({ capabilities: { publishing: { state: "degraded", code: "SOCIAL_NETWORK_UNREACHABLE" } } }) },
      },
    });
    const health = await h.invoke("social_health", {}) as { accounts: { id: string; state: string; capabilities: { code: string; cause?: string; fix?: string }[] }[]; notConfigured: unknown[] };
    const by = (id: string) => health.accounts.find((x) => x.id === id)!;
    expect(by("a")).toMatchObject({ state: "degraded" });
    expect(by("a").capabilities[0]).toMatchObject({ code: "SOCIAL_CREDENTIALS_EXPIRING" });
    expect(by("a").capabilities[0]!.cause).toMatch(/[а-я]/);
    expect(by("b").capabilities[0]!.code).toBe("SOCIAL_NETWORK_UNREACHABLE");
    expect(by("c")).toMatchObject({ state: "not_configured", capabilities: [{ code: "SOCIAL_NETWORK_UNKNOWN" }] });
    h.clock.t = Date.UTC(2026, 11, 9);
    const later = await h.invoke("social_health", { account: "a" }) as { accounts: { state: string; capabilities: { code: string }[] }[] };
    expect(later.accounts[0]).toMatchObject({ state: "unavailable" });
    expect(later.accounts[0]!.capabilities[0]!.code).toBe("SOCIAL_CREDENTIALS_EXPIRED");
  });

  it("a link-fetching network without a media store is degraded for the missing dependency", async () => {
    const h = createHarness({ behaviours: { main: { caps: { media: { ...{ maxItems: 1, maxPhotos: 1, maxVideos: 0, allowMix: false, photoMimeTypes: [], videoMimeTypes: [], maxPhotoBytes: 1, maxVideoBytes: 0 }, needsPublicUrl: true } } } } });
    const health = await h.invoke("social_health", {}) as { accounts: { state: string; capabilities: { code: string }[] }[] };
    expect(health.accounts[0]).toMatchObject({ state: "degraded" });
    expect(health.accounts[0]!.capabilities[0]!.code).toBe("SOCIAL_MEDIA_STORE_MISSING");
  });

  it("the periodic check runs on the core scheduler, re-arms itself and notifies each new problem once", async () => {
    const h = createHarness({ accounts: [{ id: "a", network: "ghost", displayName: "A", permittedAgents: [] }] });
    expect(h.schedule.jobs.has("health")).toBe(true);
    await h.schedule.advance(61_000);
    expect(h.notices.filter((n) => n.key.startsWith("social-health"))).toHaveLength(1);
    expect(h.notices[0]!.text).toContain("A");
    expect(h.schedule.jobs.has("health")).toBe(true);
    await h.schedule.advance(6 * 3600_000 + 1000);
    await h.schedule.advance(6 * 3600_000 + 1000);
    expect(h.notices.filter((n) => n.key.startsWith("social-health"))).toHaveLength(1); // no nagging
  });

  it("a problem that was resolved and returns is announced again", async () => {
    let broken = true;
    const h = createHarness({ behaviours: { main: { health: async () => ({ capabilities: { publishing: broken ? { state: "unavailable", code: "SOCIAL_CREDENTIALS_EXPIRED" } : { state: "ready", code: "SOCIAL_READY" } } }) } } });
    await h.service.runHealth({ notify: true });
    await h.service.runHealth({ notify: true });
    broken = false;
    h.clock.t += 1000;
    await h.service.runHealth({ notify: true });
    broken = true;
    h.clock.t += 1000;
    await h.service.runHealth({ notify: true });
    expect(h.notices.filter((n) => n.key.startsWith("social-health"))).toHaveLength(2);
  });

  it("restart keeps one health job and does not stack another", async () => {
    const h = createHarness();
    h.restart();
    h.restart();
    expect([...h.schedule.jobs.keys()].filter((k) => k === "health")).toHaveLength(1);
  });
});

describe("no credentials anywhere", () => {
  it("secrets never reach results, notices or the database file", async () => {
    const h = createHarness({ secrets: { main_token: "TOP-SECRET-VALUE" }, behaviours: { main: { publish: async () => { throw new Error("TOP-SECRET-VALUE leaked"); } } } });
    await h.invoke("social_schedule", { account: "main", post: { text: "hi" }, at: h.inMinutes(1) });
    await h.schedule.advance(61_000);
    const out = JSON.stringify([await h.invoke("social_posts", {}), await h.invoke("social_health", {}), await h.invoke("social_accounts", {}), h.notices, h.chat]);
    expect(out).not.toContain("TOP-SECRET-VALUE");
    const { readdirSync, readFileSync: read } = await import("node:fs");
    for (const name of readdirSync(h.dataPath)) if (name.startsWith("social.sqlite")) expect(read(`${h.dataPath}/${name}`).includes("TOP-SECRET-VALUE")).toBe(false);
  });
});
