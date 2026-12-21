import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { afterEach } from "vitest";
import { join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { createLinkedInFactory, memoryExportStore, type ExportStore, type LinkedInOptions } from "../../../../src/modules/social/connectors/linkedin/index.js";
import type { Connector } from "../../../../src/modules/social/connectors/contract.js";

export const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
export const TOKEN = "TOKEN-VALUE-1234567890";
export const PERSON = "abcDEF123";
export const ACCOUNT = { id: "li", network: "linkedin", displayName: "Test Person", permittedAgents: [] as string[] };

export interface Call { method: string; url: string; headers: Record<string, string>; body: string }
export type Handler = (call: Call) => Response | Promise<Response> | undefined;

export function fakeFetch(handlers: Handler[]): { fetch: (url: string, init: RequestInit) => Promise<Response>; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn = async (url: string, init: RequestInit): Promise<Response> => {
    const body = init.body === undefined || init.body === null ? "" : typeof init.body === "string" ? init.body : `[binary ${(init.body as Uint8Array).length}]`;
    const call: Call = { method: init.method ?? "GET", url, headers: { ...(init.headers as Record<string, string>) }, body };
    calls.push(call);
    // Like the real API (seen live 2026-12-17): every versioned `/rest` call without the header is refused.
    if (url.startsWith("https://api.linkedin.com/rest/") && call.headers["Linkedin-Version"] === undefined) {
      return new Response(JSON.stringify({ status: 400, code: "VERSION_MISSING", message: "A version must be present." }), { status: 400 });
    }
    for (const h of handlers) { const r = await h(call); if (r !== undefined) return r; }
    return new Response("{}", { status: 404 });
  };
  return { fetch: fetchFn, calls };
}

export const jsonRes = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers });

export function make(options: LinkedInOptions, secrets: Record<string, string> = {}, store: ExportStore = memoryExportStore(), accountOptions: Record<string, unknown> = {}): Connector {
  const factory = createLinkedInFactory({ exportStore: () => store, sleep: async () => undefined, pollEveryMs: 1, pollMaxMs: 50, ...options });
  const all: Record<string, string> = { access_token: TOKEN, person_id: PERSON, expires_at: String(NOW + 30 * 86_400_000), ...secrets };
  return factory({ account: { ...ACCOUNT, options: accountOptions }, secrets: { get: (n) => all[n] }, now: () => NOW });
}

const testDirs: string[] = [];
afterEach(() => { for (const dir of testDirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
export function tmpDir(): string {
  const dir = join(import.meta.dirname, `.fixture-${randomUUID()}`);
  mkdirSync(dir); testDirs.push(dir); return dir;
}

/** Minimal ZIP writer (deflate), for building export fixtures. */
export function zipBuffer(files: Record<string, string | Buffer>, method: 0 | 8 = 8): Buffer {
  const parts: Buffer[] = []; const central: Buffer[] = []; let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.from(content); const data = method === 8 ? deflateRawSync(raw) : raw; const nm = Buffer.from(name);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(nm.length, 26);
    const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc32(raw), 16);
    cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(raw.length, 24); cd.writeUInt16LE(nm.length, 28); cd.writeUInt32LE(offset, 42);
    parts.push(local, nm, data); central.push(cd, nm); offset += 30 + nm.length + data.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cdBuf, end]);
}

export function writeFile(dir: string, name: string, content: Buffer | string): string {
  const path = join(dir, name); writeFileSync(path, content); return path;
}

export const PROFILE_CSV = "First Name,Last Name,Headline\nTest,Person,Dev\n";
export const SHARES_CSV =
  "Date,ShareLink,ShareCommentary,SharedUrl,MediaUrl,Visibility\n" +
  '2026-11-01 09:30:00,https://www.linkedin.com/feed/update/urn:li:share:111,"Hello, ""world""\nsecond line",,,MEMBER_NETWORK\n' +
  "2026-11-10 10:00:00,https://www.linkedin.com/feed/update/urn:li:share:222,Photo post,,https://media.example/x.jpg,MEMBER_NETWORK\n";

function sheetXml(rows: (string | number)[][]): string {
  const cell = (v: string | number, c: number, r: number): string => {
    const ref = `${String.fromCharCode(65 + c)}${r + 1}`;
    return typeof v === "number" ? `<c r="${ref}"><v>${v}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t>${v.replace(/&/g, "&amp;")}</t></is></c>`;
  };
  return `<worksheet><sheetData>${rows.map((row, r) => `<row r="${r + 1}">${row.map((v, c) => cell(v, c, r)).join("")}</row>`).join("")}</sheetData></worksheet>`;
}

export function xlsxBuffer(sheets: Record<string, (string | number)[][]>): Buffer {
  const names = Object.keys(sheets);
  const files: Record<string, string> = {
    "[Content_Types].xml": "<Types/>",
    "xl/workbook.xml": `<workbook><sheets>${names.map((n, i) => `<sheet name="${n}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships>${names.map((_n, i) => `<Relationship Id="rId${i + 1}" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`,
  };
  names.forEach((n, i) => { files[`xl/worksheets/sheet${i + 1}.xml`] = sheetXml(sheets[n]!); });
  return zipBuffer(files);
}
