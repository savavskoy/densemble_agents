import type { ZipArchive } from "./zip.js";

const LIMIT = 50 * 1024 * 1024;
const MAX_CELLS = 1_000_000;

export interface Sheet { name: string; rows: (string | number | undefined)[][] }

const decode = (s: string): string => s
  .replace(/&#x([0-9a-fA-F]+);/g, (_m, h: string) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(parseInt(d, 10)))
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

const attr = (attrs: string, name: string): string | undefined => {
  const match = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs);
  return match?.[1] === undefined ? undefined : decode(match[1]);
};

const textOf = (xml: string): string => [...xml.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => decode(m[1] ?? "")).join("");

function columnIndex(ref: string): number {
  const letters = /^([A-Z]{1,3})[1-9]\d{0,6}$/.exec(ref)?.[1];
  if (letters === undefined) throw new Error("XLSX_UNREADABLE");
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  if (n > 16_384) throw new Error("XLSX_UNREADABLE");
  return n - 1;
}

function validateXml(xml: string): void {
  const stack: string[] = [];
  let end = 0;
  for (const tag of xml.matchAll(/<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<\/?[\w:.-]+(?:\s+(?:[^<>"']|"[^"]*"|'[^']*')*)?\s*\/?>/g)) {
    if (xml.slice(end, tag.index).includes("<")) throw new Error("XLSX_UNREADABLE");
    end = tag.index + tag[0].length;
    if (tag[0].startsWith("<?") || tag[0].startsWith("<!--")) continue;
    const name = /^<\/?([\w:.-]+)/.exec(tag[0])![1]!;
    if (tag[0].startsWith("</")) {
      if (stack.pop() !== name) throw new Error("XLSX_UNREADABLE");
    } else if (!tag[0].endsWith("/>")) stack.push(name);
  }
  if (stack.length > 0 || xml.slice(end).includes("<")) throw new Error("XLSX_UNREADABLE");
}

export function isXlsx(names: string[]): boolean {
  return names.includes("[Content_Types].xml") && names.includes("xl/workbook.xml");
}

/** Reads every worksheet of an .xlsx as rows of values (shared strings resolved). */
export async function readSheets(zip: ZipArchive): Promise<Sheet[]> {
  let total = 0;
  let cells = 0;
  const text = async (name: string): Promise<string> => {
    const bytes = await zip.read(name, LIMIT);
    total += bytes.length;
    if (total > 100 * 1024 * 1024) throw new Error("XLSX_UNREADABLE");
    const xml = bytes.toString("utf8"); validateXml(xml); return xml;
  };
  const names = zip.names();
  const workbook = await text("xl/workbook.xml");
  const relsName = "xl/_rels/workbook.xml.rels";
  const rels = new Map<string, string>();
  if (names.includes(relsName)) {
    for (const m of (await text(relsName)).matchAll(/<Relationship\b([^>]*?)\/?>/g)) {
      const id = attr(m[1] ?? "", "Id"); const target = attr(m[1] ?? "", "Target");
      if (id !== undefined && target !== undefined) rels.set(id, target.startsWith("/") ? target.slice(1) : `xl/${target}`);
    }
  }
  const shared: string[] = [];
  if (names.includes("xl/sharedStrings.xml")) {
    for (const m of (await text("xl/sharedStrings.xml")).matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) shared.push(textOf(m[1] ?? ""));
  }
  const sheets: Sheet[] = [];
  for (const m of workbook.matchAll(/<sheet\b([^>]*?)\/?>/g)) {
    const attrs = m[1] ?? "";
    const name = attr(attrs, "name"); const rid = attr(attrs, "r:id");
    const path = rid === undefined ? undefined : rels.get(rid);
    if (name === undefined || path === undefined || !names.includes(path) || sheets.length >= 64) throw new Error("XLSX_UNREADABLE");
    const xml = await text(path);
    const rows: Sheet["rows"] = [];
    for (const rowMatch of xml.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const row: (string | number | undefined)[] = [];
      for (const cell of (rowMatch[1] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        if (++cells > MAX_CELLS) throw new Error("XLSX_UNREADABLE");
        const attrs2 = cell[1] ?? ""; const body = cell[2] ?? "";
        const ref = attr(attrs2, "r"); const type = attr(attrs2, "t");
        if (ref === undefined) continue;
        const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body)?.[1];
        let value: string | number | undefined;
        if (type === "s") {
          value = v === undefined ? undefined : shared[Number(v)];
          if (value === undefined) throw new Error("XLSX_UNREADABLE");
        }
        else if (type === "inlineStr") value = textOf(body);
        else if (type === "str" || type === "e") value = v === undefined ? undefined : decode(v);
        else if (v !== undefined && v !== "" && Number.isFinite(Number(v))) value = Number(v);
        row[columnIndex(ref)] = value;
      }
      rows.push(row);
    }
    sheets.push({ name, rows });
  }
  return sheets;
}
