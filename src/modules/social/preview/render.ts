import { mkdir, open } from "node:fs/promises";
import { constants } from "node:fs";
import { extname, join } from "node:path";
import type { RenderedPost } from "../connectors/contract.js";
import { textLength } from "../core/check.js";
import type { FormatSpan, NetworkCapabilities, Violation } from "../model/types.js";
import { copyHandles, openAnchored } from "../core/anchored-files.js";

export interface PreviewInput {
  accountName: string;
  network: string;
  caps: NetworkCapabilities;
  rendered: RenderedPost;
  violations: Violation[];
  /** Planned time, shown when the post is being scheduled. */
  scheduledFor?: string | undefined;
  /** Relative URLs of media files next to the page, by index in `rendered.media`. */
  mediaFiles: string[];
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const TAGS: Readonly<Record<FormatSpan["type"], [string, string]>> = {
  bold: ["<strong>", "</strong>"], italic: ["<em>", "</em>"], underline: ["<u>", "</u>"], strike: ["<s>", "</s>"],
  code: ["<code>", "</code>"], spoiler: ['<span class="spoiler">', "</span>"],
};

function safeHref(url: string): string | undefined {
  try { const parsed = new URL(url); return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : undefined; } catch { return undefined; }
}

/** Text with formatting and links as escaped HTML. Spans outside the text are ignored (they show up as violations). */
export function textToHtml(rendered: RenderedPost): string {
  const text = rendered.text;
  const formats = rendered.formats.filter((span) => span.start >= 0 && span.end > span.start && span.end <= text.length);
  const links = rendered.links.filter((span) => span.start >= 0 && span.end > span.start && span.end <= text.length);
  const cuts = new Set<number>([0, text.length]);
  for (const span of [...formats, ...links]) { cuts.add(span.start); cuts.add(span.end); }
  const points = [...cuts].sort((a, b) => a - b);
  let html = "";
  for (let index = 0; index < points.length - 1; index += 1) {
    const from = points[index]!;
    const to = points[index + 1]!;
    let piece = escapeHtml(text.slice(from, to)).replace(/\n/g, "<br>");
    for (const span of formats) if (span.start <= from && span.end >= to) piece = `${TAGS[span.type][0]}${piece}${TAGS[span.type][1]}`;
    const link = links.find((span) => span.start <= from && span.end >= to);
    const href = link === undefined ? undefined : safeHref(link.url);
    if (href !== undefined) piece = `<a href="${escapeHtml(href)}" rel="noopener noreferrer">${piece}</a>`;
    html += piece;
  }
  return html;
}

const STYLE = `
:root{color-scheme:light dark;--bg:#f4f5f7;--card:#fff;--fg:#1c1e21;--muted:#65676b;--line:#dadde1;--bad:#b3261e;--badbg:#fdecea;--ok:#1b6e3c}
@media (prefers-color-scheme:dark){:root{--bg:#18191a;--card:#242526;--fg:#e4e6eb;--muted:#b0b3b8;--line:#3e4042;--bad:#ff8a80;--badbg:#3b1f1d;--ok:#6fcf97}}
body{margin:0;padding:16px;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif}
main{max-width:640px;margin:0 auto;display:grid;gap:16px}
section{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px}
h1{font-size:1.1rem;margin:0}h2{font-size:.95rem;margin:0 0 8px;color:var(--muted);font-weight:600}
.meta{color:var(--muted);font-size:.9rem}
.post{overflow-wrap:anywhere}
.media{display:grid;gap:8px;margin-top:12px}.media img,.media video{max-width:100%;border-radius:8px}
.spoiler{background:var(--fg);color:var(--fg)}code{font-family:ui-monospace,monospace}
table{width:100%;border-collapse:collapse;font-size:.9rem}td,th{text-align:left;padding:4px 0;border-bottom:1px solid var(--line)}
.bad{color:var(--bad)}.ok{color:var(--ok)}
.violations{background:var(--badbg);border-color:var(--bad)}ul{margin:0;padding-left:20px}
`;

function row(label: string, used: number, max: number): string {
  const over = used > max;
  return `<tr><td>${escapeHtml(label)}</td><td class="${over ? "bad" : "ok"}">${used} / ${max}</td></tr>`;
}

/** Single self-contained HTML page: inline CSS, no scripts, no buttons (D6, FR-007). */
export function renderPreviewHtml(input: PreviewInput): string {
  const { caps, rendered, violations } = input;
  const photos = rendered.media.filter((item) => item.kind === "photo").length;
  const videos = rendered.media.length - photos;
  const media = rendered.media.map((item, index) => {
    const src = escapeHtml(input.mediaFiles[index] ?? "");
    const alt = escapeHtml(item.alt ?? `${item.kind} ${index + 1}`);
    return item.kind === "photo" ? `<img src="${src}" alt="${alt}">` : `<video src="${src}" muted preload="metadata"></video>`;
  }).join("");
  const links = rendered.links.map((link) => `<li>${escapeHtml(link.url)}</li>`).join("");
  return `<!doctype html>
<html lang="uk"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Попередній перегляд публікації</title><style>${STYLE}</style></head><body><main>
<section><h1>${escapeHtml(input.accountName)}</h1><div class="meta">${escapeHtml(input.network)}${input.scheduledFor === undefined ? "" : ` · ${escapeHtml(input.scheduledFor)}`} · лише перегляд, нічого не заплановано</div></section>
<section><h2>Публікація</h2>${rendered.title === undefined ? "" : `<p><strong>${escapeHtml(rendered.title)}</strong></p>`}<div class="post">${textToHtml(rendered)}</div>${media === "" ? "" : `<div class="media">${media}</div>`}
${links === "" ? "" : `<h2 style="margin-top:12px">Посилання</h2><ul>${links}</ul>`}
${rendered.notes.length === 0 ? "" : `<h2 style="margin-top:12px">Примітки мережі</h2><ul>${rendered.notes.map((note) => `<li>${escapeHtml(note)}</li>`).join("")}</ul>`}</section>
<section><h2>Ліміти мережі</h2><table>
${row("Символи", textLength(rendered.text), caps.text.maxChars)}
${caps.title === undefined ? "" : row("Назва", textLength(rendered.title ?? ""), caps.title.maxChars)}
${row("Медіа всього", rendered.media.length, caps.media.maxItems)}
${row("Фото", photos, caps.media.maxPhotos)}
${row("Відео", videos, caps.media.maxVideos)}
</table></section>
${violations.length === 0 ? '<section><h2>Перевірка</h2><div class="ok">Порушень немає.</div></section>'
    : `<section class="violations"><h2>Порушення (${violations.length})</h2><ul>${violations.map((item) =>
      `<li><strong>${escapeHtml(item.code)}</strong>${item.detail === undefined ? "" : ` (${escapeHtml(item.detail)})`}: ${escapeHtml(item.message)}</li>`).join("")}</ul></section>`}
</main></body></html>
`;
}

/** A safe file basename: no separators, no dots at the start, bounded length. */
export function safeName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 80);
  return cleaned === "" ? "preview" : cleaned;
}

/** Writes `<directory>/<name>.html` and copies media to `<directory>/<name>_files/`; returns the page path. */
export async function writePreview(directory: string, rawName: string, input: Omit<PreviewInput, "mediaFiles">, workspace: string): Promise<string> {
  const name = safeName(rawName);
  await mkdir(directory, { recursive: true });
  const filesDir = `${name}_files`;
  const mediaFiles: string[] = [];
  if (input.rendered.media.length > 0) await mkdir(join(directory, filesDir), { recursive: true });
  for (const [index, item] of input.rendered.media.entries()) {
    const extension = extname(item.path).toLowerCase();
    const file = `${index + 1}${/^\.[a-z0-9]{1,5}$/.test(extension) ? extension : ""}`;
    const source = await open(item.path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const target = await openAnchored(workspace, join(directory, filesDir, file), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
      try { await copyHandles(source, target); } finally { await target.close(); }
    } finally { await source.close(); }
    mediaFiles.push(`${encodeURIComponent(filesDir)}/${encodeURIComponent(file)}`);
  }
  const path = join(directory, `${name}.html`);
  const page = await openAnchored(workspace, path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
  try { await page.writeFile(renderPreviewHtml({ ...input, mediaFiles }), "utf8"); } finally { await page.close(); }
  return path;
}
