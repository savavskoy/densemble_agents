/** RFC 4180 CSV parser (quotes, doubled quotes, newlines inside fields, BOM). Returns rows of strings. */
export function parseCsv(input: string): string[][] {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let closed = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; } else { quoted = false; closed = true; }
      } else field += ch;
    } else if (ch === '"') {
      if (field !== "" || closed) throw new Error("CSV_UNREADABLE");
      quoted = true;
    }
    else if (ch === ",") { row.push(field); field = ""; closed = false; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(field); rows.push(row); row = []; field = ""; closed = false;
    } else {
      if (closed) throw new Error("CSV_UNREADABLE");
      field += ch;
    }
  }
  if (quoted) throw new Error("CSV_UNREADABLE");
  if (field !== "" || row.length > 0 || closed) { row.push(field); rows.push(row); }
  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}
