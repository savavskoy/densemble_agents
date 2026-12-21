import type { Post } from "../model/types.js";

const BARE_URL = /https?:\/\/[^\s<>"')\]]+/g;

interface Target { start: number; end: number; url: string; span: number | undefined }
interface Edit { start: number; end: number; length: number }

/** Warning code returned in results when a post has links but they were not replaced with tracked ones. */
export const LINKS_NOT_TRACKED = "links_not_tracked";

export function hasLinks(post: Post): boolean {
  return post.links.length > 0 || /https?:\/\//.test(post.text);
}

/**
 * Replaces every link of a post (link spans and bare URLs in the text) through `map`. Where the visible text is the
 * URL itself, the text is replaced too and every later format and link offset is shifted. A link whose replacement
 * fails stays as it was and is counted in `failed`. Pure apart from `map`.
 */
export async function rewriteLinks(post: Post, map: (url: string) => Promise<string>): Promise<{ post: Post; replaced: number; failed: number }> {
  const targets: Target[] = post.links.map((link, span) => ({ start: link.start, end: link.end, url: link.url, span }));
  for (const match of post.text.matchAll(BARE_URL)) {
    const start = match.index;
    const end = start + match[0].length;
    if (!targets.some((target) => start < target.end && end > target.start)) targets.push({ start, end, url: match[0], span: undefined });
  }
  const cache = new Map<string, string>();
  let replaced = 0;
  let failed = 0;
  const resolved = new Map<Target, string>();
  for (const target of targets) {
    let next = cache.get(target.url);
    if (next === undefined) {
      try { next = await map(target.url); } catch { next = undefined; }
      if (typeof next !== "string" || next === "" || !/^https?:\/\//.test(next)) { next = undefined; }
      if (next !== undefined) cache.set(target.url, next);
    }
    if (next === undefined) { failed += 1; continue; }
    resolved.set(target, next);
    replaced += 1;
  }

  // Text edits: only where the visible text is the URL itself; non-overlapping, in text order.
  const edits: (Edit & { to: string })[] = [];
  for (const [target, next] of [...resolved].sort((a, b) => a[0].start - b[0].start)) {
    if (post.text.slice(target.start, target.end) !== target.url) continue;
    const last = edits[edits.length - 1];
    if (last !== undefined && target.start < last.end) continue;
    edits.push({ start: target.start, end: target.end, length: next.length, to: next });
  }
  let text = "";
  let cursor = 0;
  for (const edit of edits) { text += post.text.slice(cursor, edit.start) + edit.to; cursor = edit.end; }
  text += post.text.slice(cursor);

  const shift = (position: number): number => {
    let delta = 0;
    for (const edit of edits) {
      if (edit.end <= position) delta += edit.length - (edit.end - edit.start);
      else if (edit.start < position) return edit.start + delta + Math.min(position - edit.start, edit.length);
    }
    return position + delta;
  };
  const links = post.links.map((link, index) => {
    const target = targets[index]!;
    const tracked = resolved.get(target);
    return { ...link, start: shift(link.start), end: shift(link.end), url: tracked ?? link.url,
      ...(tracked === undefined ? {} : { destination: link.destination ?? link.url }) };
  });
  const formats = post.formats.map((format) => ({ ...format, start: shift(format.start), end: shift(format.end) }));
  const trackedLinks = [...resolved].map(([target, url]) => ({ url, destination: target.url }));
  return { post: { ...post, text, links, formats, trackedLinks }, replaced, failed };
}

export function trackingMetadata(post: Post | undefined): { url: string; destination: string }[] {
  if (post === undefined) return [];
  return post.trackedLinks ?? post.links.flatMap((link) => link.destination === undefined ? [] : [{ url: link.url, destination: link.destination }]);
}
