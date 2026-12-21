import { describe, expect, it } from "vitest";
import { fileExportStore, memoryExportStore, type ExportStore, type LinkedInOptions } from "../../../../src/modules/social/connectors/linkedin/index.js";
import { ACCOUNT, PROFILE_CSV, SHARES_CSV, fakeFetch, make as makeConnector, tmpDir, writeFile, xlsxBuffer, zipBuffer } from "./helpers.js";
import { join } from "node:path";
import { utimesSync } from "node:fs";
import { createHash } from "node:crypto";
import { openZip } from "../../../../src/modules/social/connectors/linkedin/zip.js";
import { writeFile as replaceFile } from "node:fs/promises";

const net = fakeFetch([]).fetch;
const archive = (files: Record<string, string> = { "Shares.csv": SHARES_CSV, "Profile.csv": PROFILE_CSV }, method: 0 | 8 = 8) => zipBuffer(files, method);
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const make = (options: LinkedInOptions, secrets: Record<string, string> = {}, store: ExportStore = memoryExportStore(), extra: Buffer[] = []) =>
  makeConnector(options, secrets, store, { trustedExportSha256: [archive(), archive(undefined, 0), ...extra].map(digest) });
const ANALYTICS = [["Post URL", "Post publish date", "Impressions", "Engagements"],
  ["https://www.linkedin.com/feed/update/urn:li:activity:111", "2026-11-01", 500, 40],
  ["https://www.linkedin.com/feed/update/urn:li:activity:222", "2026-11-10", 900, 70]];
const period = { from: 0, to: Date.UTC(2027, 0, 1) };

describe("linkedin history import", () => {
  it("imports Shares.csv from the data archive (deflate and stored) and serves history from it", async () => {
    for (const method of [8, 0] as const) {
      const c = make({ fetch: net });
      const file = writeFile(tmpDir(), "a.zip", archive(undefined, method));
      expect(await c.importExport!(file)).toEqual({ imported: 2 });
      const history = await c.readHistory!(period);
      expect(history.map((h) => h.remoteId)).toEqual(["urn:li:share:111", "urn:li:share:222"]);
      expect(history[0]!.text).toBe('Hello, "world"\nsecond line');
      expect(history[0]!.publishedAt).toBe(Date.UTC(2026, 10, 1, 9, 30));
      expect(history[1]!.media).toEqual([{ kind: "media" }]);
    }
  });

  it("filters history by period and says so when nothing was imported", async () => {
    const c = make({ fetch: net });
    await expect(c.readHistory!(period)).rejects.toMatchObject({ code: "LINKEDIN_EXPORT_NOT_IMPORTED" });
    await c.importExport!(writeFile(tmpDir(), "a.zip", archive()));
    expect(await c.readHistory!({ from: Date.UTC(2026, 10, 5), to: period.to })).toHaveLength(1);
  });

  it("rejects wrong types with fixed codes and leaves stored data intact", async () => {
    const store = memoryExportStore(); const c = make({ fetch: net }, {}, store);
    await c.importExport!(writeFile(tmpDir(), "ok.zip", archive()));
    const before = await store.load();
    const dir = tmpDir();
    const cases: [string, Buffer | string, string][] = [
      ["plain.csv", "not,linkedin\n1,2", "LINKEDIN_EXPORT_WRONG_TYPE"],
      ["junk.zip", Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.alloc(40)]), "LINKEDIN_EXPORT_UNREADABLE"],
      ["other.zip", archive({ "Connections.csv": "a,b\n1,2\n", "Profile.csv": PROFILE_CSV }), "LINKEDIN_EXPORT_WRONG_TYPE"],
      ["badcols.zip", archive({ "Shares.csv": "A,B\n1,2\n", "Profile.csv": PROFILE_CSV }), "LINKEDIN_EXPORT_WRONG_TYPE"],
      ["noprofile.zip", archive({ "Shares.csv": SHARES_CSV }), "LINKEDIN_EXPORT_ACCOUNT_MISMATCH"],
      ["other-person.zip", archive({ "Shares.csv": SHARES_CSV, "Profile.csv": "First Name,Last Name\nJane,Doe\n" }), "LINKEDIN_EXPORT_ACCOUNT_MISMATCH"],
    ];
    for (const [name, content, code] of cases) {
      const importer = make({ fetch: net }, {}, store, Buffer.isBuffer(content) ? [content] : []);
      await expect(importer.importExport!(writeFile(dir, name, content))).rejects.toMatchObject({ code });
    }
    await expect(c.importExport!(join(dir, "missing.zip"))).rejects.toMatchObject({ code: "LINKEDIN_EXPORT_UNREADABLE" });
    expect(await store.load()).toEqual(before);
  });

  it("merges a second import and never loses earlier posts; reports a store failure", async () => {
    const later = "Date,ShareLink,ShareCommentary\n2026-12-01 08:00:00,https://www.linkedin.com/feed/update/urn:li:share:333,New\n";
    const laterArchive = archive({ "Shares.csv": later, "Profile.csv": PROFILE_CSV });
    const store = memoryExportStore(); const c = make({ fetch: net }, {}, store, [laterArchive]);
    await c.importExport!(writeFile(tmpDir(), "a.zip", archive()));
    await c.importExport!(writeFile(tmpDir(), "b.zip", laterArchive));
    expect(Object.keys((await store.load()).posts)).toHaveLength(3);
    const broken = make({ fetch: net }, {}, { load: async () => (await store.load()), save: async () => { throw new Error("disk"); } });
    await expect(broken.importExport!(writeFile(tmpDir(), "c.zip", archive()))).rejects.toMatchObject({ code: "LINKEDIN_EXPORT_STORE_FAILED" });
    expect(Object.keys((await store.load()).posts)).toHaveLength(3);
  });

  it("persists through the file store", async () => {
    const path = join(tmpDir(), "d", "li.json");
    await make({ fetch: net }, {}, fileExportStore(path)).importExport!(writeFile(tmpDir(), "a.zip", archive()));
    expect(await make({ fetch: net }, {}, fileExportStore(path)).readHistory!(period)).toHaveLength(2);
  });

  it("keeps owner imports and history usable without publishing credentials", async () => {
    const c = make({ fetch: net }, { access_token: "", person_id: "" });
    await c.importExport!(writeFile(tmpDir(), "a.zip", archive()));
    expect(await c.readHistory!(period)).toHaveLength(2);
    const health = await c.health!();
    expect(health.capabilities.publishing?.code).toBe("SOCIAL_CREDENTIALS_MISSING");
    expect(health.capabilities.history?.state).toBe("ready");
  });

  it("rejects malformed rows, invalid dates and substring name matches atomically", async () => {
    const store = memoryExportStore(); const c = make({ fetch: net }, {}, store);
    await c.importExport!(writeFile(tmpDir(), "ok.zip", archive()));
    const before = await store.load();
    for (const shares of [
      SHARES_CSV + '2026-12-01,https://www.linkedin.com/feed/update/urn:li:share:333,"unterminated',
      SHARES_CSV.replace("2026-11-10", "2026-02-30"),
      SHARES_CSV.replace("https://www.linkedin.com/feed/update/urn:li:share:222", "https://other.example/urn:li:share:222"),
    ]) {
      const bytes = archive({ "Profile.csv": PROFILE_CSV, "Shares.csv": shares });
      await expect(make({ fetch: net }, {}, store, [bytes]).importExport!(writeFile(tmpDir(), "bad.zip", bytes))).rejects.toThrow();
    }
    const wrongName = archive({ "Profile.csv": "First Name,Last Name\nTes,Pers\n", "Shares.csv": SHARES_CSV });
    await expect(make({ fetch: net }, {}, store, [wrongName]).importExport!(writeFile(tmpDir(), "name.zip", wrongName))).rejects.toMatchObject({ code: "LINKEDIN_EXPORT_ACCOUNT_MISMATCH" });
    expect(await store.load()).toEqual(before);
  });

  it("validates CRC and rejects corrupt ZIPs without changing existing data", async () => {
    const store = memoryExportStore(); const c = make({ fetch: net }, {}, store);
    await c.importExport!(writeFile(tmpDir(), "ok.zip", archive()));
    const before = await store.load();
    const corrupt = archive(undefined, 0);
    const offset = 30 + Buffer.byteLength("Shares.csv") + 10;
    corrupt[offset] = corrupt[offset]! ^ 1;
    await expect(make({ fetch: net }, {}, store, [corrupt]).importExport!(writeFile(tmpDir(), "bad.zip", corrupt))).rejects.toMatchObject({ code: "LINKEDIN_EXPORT_UNREADABLE" });
    expect(await store.load()).toEqual(before);
  });

  it("accepts CSV only after all post identities are anchored by the profile archive", async () => {
    const c = make({ fetch: net });
    const csv = writeFile(tmpDir(), "Shares.csv", SHARES_CSV);
    await expect(c.importExport!(csv)).rejects.toMatchObject({ code: "LINKEDIN_EXPORT_HISTORY_REQUIRED" });
    await c.importExport!(writeFile(tmpDir(), "ok.zip", archive()));
    expect(await c.importExport!(csv)).toEqual({ imported: 2 });
    expect(await c.importExport!(writeFile(tmpDir(), "analytics.csv", "Post URL,Impressions\nhttps://www.linkedin.com/feed/update/urn:li:activity:111,500\n"))).toEqual({ imported: 1 });
    await expect(c.importExport!(writeFile(tmpDir(), "foreign.csv", SHARES_CSV.replaceAll(":222", ":999")))).rejects.toMatchObject({ code: "LINKEDIN_EXPORT_ACCOUNT_MISMATCH" });
  });

  it("serializes concurrent imports into the same store without losing posts", async () => {
    const later = archive({ "Profile.csv": PROFILE_CSV, "Shares.csv": SHARES_CSV.replaceAll(":111", ":333") });
    const store = memoryExportStore(); const c = make({ fetch: net }, {}, store, [later]);
    const a = writeFile(tmpDir(), "a.zip", archive());
    const b = writeFile(tmpDir(), "b.zip", later);
    await Promise.all([c.importExport!(a), c.importExport!(b)]);
    expect(Object.keys((await store.load()).posts)).toHaveLength(3);
  });
});

describe("linkedin archive attestation", () => {
  it("rejects name-only bootstrap and an unlisted archive without changing storage", async () => {
    const bytes = archive();
    const file = writeFile(tmpDir(), "owner.zip", bytes);
    for (const trustedExportSha256 of [undefined, [], ["0".repeat(64)]]) {
      const store = memoryExportStore();
      const c = makeConnector({ fetch: net }, {}, store, trustedExportSha256 === undefined ? {} : { trustedExportSha256 });
      await expect(c.importExport!(file)).rejects.toMatchObject({ code: "LINKEDIN_EXPORT_UNTRUSTED" });
      expect(Object.keys((await store.load()).posts)).toHaveLength(0);
    }
    const c = makeConnector({ fetch: net }, {}, memoryExportStore(), { trustedExportSha256: [digest(bytes)] });
    expect(await c.importExport!(file)).toEqual({ imported: 2 });
  });

  it("requires a fresh attestation for altered bytes even when names and post IDs match", async () => {
    const store = memoryExportStore(); const c = make({ fetch: net }, {}, store);
    await c.importExport!(writeFile(tmpDir(), "original.zip", archive()));
    const before = await store.load();
    const changed = archive({ "Profile.csv": PROFILE_CSV, "Shares.csv": SHARES_CSV.replace("Photo post", "Altered text") });
    await expect(c.importExport!(writeFile(tmpDir(), "changed.zip", changed))).rejects.toMatchObject({ code: "LINKEDIN_EXPORT_UNTRUSTED" });
    expect(await store.load()).toEqual(before);
  });

  it("rejects malformed configuration instead of silently ignoring invalid hashes", () => {
    for (const trustedExportSha256 of ["a".repeat(64), ["A".repeat(64)], ["g".repeat(64)], ["a".repeat(63)], [null]]) {
      expect(() => makeConnector({ fetch: net }, {}, memoryExportStore(), { trustedExportSha256 })).toThrow("LINKEDIN_OPTIONS_INVALID");
    }
  });

  it("does not promote legacy name-only rows or revoked attestations into trusted history", async () => {
    const store = memoryExportStore();
    const c = make({ fetch: net }, {}, store);
    const file = writeFile(tmpDir(), "owner.zip", archive());
    await c.importExport!(file);
    const data = await store.load();
    for (const post of Object.values(data.posts)) delete post.sourceArchiveSha256;
    await store.save(data);
    await expect(c.readHistory!(period)).rejects.toMatchObject({ code: "LINKEDIN_EXPORT_NOT_IMPORTED" });
    await expect(c.importExport!(writeFile(tmpDir(), "analytics.xlsx", xlsxBuffer({ X: ANALYTICS })))).rejects.toMatchObject({ code: "LINKEDIN_EXPORT_HISTORY_REQUIRED" });
    await c.importExport!(file);
    const revoked = makeConnector({ fetch: net }, {}, store, { trustedExportSha256: [] });
    await expect(revoked.readHistory!(period)).rejects.toMatchObject({ code: "LINKEDIN_EXPORT_NOT_IMPORTED" });
    expect(Object.keys((await store.load()).posts)).toHaveLength(2);
  });

  it("hashes the same open archive handle and detects subsequent mutation", async () => {
    const bytes = archive();
    const file = writeFile(tmpDir(), "owner.zip", bytes);
    const zip = await openZip(file);
    try {
      expect(await zip.sha256()).toBe(digest(bytes));
      await replaceFile(file, Buffer.concat([bytes, Buffer.from("changed")]));
      await expect(zip.assertUnchanged()).rejects.toThrow("ZIP_UNREADABLE");
    } finally { await zip.close(); }
  });
});

describe("linkedin analytics import", () => {
  it("needs the history archive first", async () => {
    const c = make({ fetch: net });
    await expect(c.importExport!(writeFile(tmpDir(), "s.xlsx", xlsxBuffer({ "TOP POSTS": ANALYTICS })))).rejects.toMatchObject({ code: "LINKEDIN_EXPORT_HISTORY_REQUIRED" });
  });

  it("imports metrics as of the export date and ties them to history ids", async () => {
    const c = make({ fetch: net });
    await c.importExport!(writeFile(tmpDir(), "a.zip", archive()));
    const file = writeFile(tmpDir(), "s.xlsx", xlsxBuffer({ Info: [["Date range", "x"]], "TOP POSTS": ANALYTICS }));
    const exportedAt = new Date(Date.UTC(2026, 11, 4, 10, 0, 0));
    utimesSync(file, exportedAt, exportedAt);
    expect(await c.importExport!(file)).toEqual({ imported: 2 });
    const stats = await c.readStats!(period);
    expect(stats).toEqual([
      { remoteId: "urn:li:share:111", takenAt: exportedAt.getTime(), metrics: { impressions: 500, engagements: 40 } },
      { remoteId: "urn:li:share:222", takenAt: exportedAt.getTime(), metrics: { impressions: 900, engagements: 70 } },
    ]);
    const h = await c.health!();
    expect(h.capabilities.statistics?.state).toBe("ready");
  });

  it("rejects an analytics file of another profile and a sheet without posts", async () => {
    const c = make({ fetch: net });
    await c.importExport!(writeFile(tmpDir(), "a.zip", archive()));
    const foreign = [["Post URL", "Impressions"], ["https://www.linkedin.com/feed/update/urn:li:activity:999", 5]];
    await expect(c.importExport!(writeFile(tmpDir(), "f.xlsx", xlsxBuffer({ X: foreign })))).rejects.toMatchObject({ code: "LINKEDIN_EXPORT_ACCOUNT_MISMATCH" });
    await expect(c.importExport!(writeFile(tmpDir(), "g.xlsx", xlsxBuffer({ X: [["Date", "Followers"], ["2026-01-01", 5]] })))).rejects.toMatchObject({ code: "LINKEDIN_EXPORT_WRONG_TYPE" });
    await expect(c.readStats!(period)).rejects.toMatchObject({ code: "LINKEDIN_EXPORT_NOT_IMPORTED" });
  });

  it("declares export-file as the only history and statistics source and uses no browser", () => {
    const caps = make({ fetch: net }).capabilities();
    expect([caps.history, caps.stats.source]).toEqual(["export-file", "export-file"]);
    expect(ACCOUNT.displayName).toBeTruthy();
  });

  it("rejects mixed-owner analytics even when one post matches, preserving previous snapshots", async () => {
    const store = memoryExportStore(); const c = make({ fetch: net }, {}, store);
    await c.importExport!(writeFile(tmpDir(), "a.zip", archive()));
    await c.importExport!(writeFile(tmpDir(), "ok.xlsx", xlsxBuffer({ X: ANALYTICS })));
    const before = await store.load();
    const mixed = [...ANALYTICS, ["https://www.linkedin.com/feed/update/urn:li:activity:999", "2026-11-10", 40, 5]];
    await expect(c.importExport!(writeFile(tmpDir(), "bad.xlsx", xlsxBuffer({ X: mixed })))).rejects.toMatchObject({ code: "LINKEDIN_EXPORT_ACCOUNT_MISMATCH" });
    expect(await store.load()).toEqual(before);
  });

  it("rejects malformed XLSX instead of committing partially parsed rows", async () => {
    const store = memoryExportStore(); const c = make({ fetch: net }, {}, store);
    await c.importExport!(writeFile(tmpDir(), "a.zip", archive()));
    const before = await store.load();
    const files = {
      "[Content_Types].xml": "<Types/>",
      "xl/workbook.xml": '<workbook><sheets><sheet name="X" r:id="r1"/></sheets></workbook>',
      "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="r1" Target="worksheets/sheet.xml"/></Relationships>',
      "xl/worksheets/sheet.xml": '<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>Post URL</t></is></c></row><row>',
    };
    await expect(c.importExport!(writeFile(tmpDir(), "bad.xlsx", zipBuffer(files)))).rejects.toMatchObject({ code: "LINKEDIN_EXPORT_UNREADABLE" });
    expect(await store.load()).toEqual(before);
  });
});
