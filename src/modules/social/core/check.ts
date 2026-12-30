import type { Connector } from "../connectors/contract.js";
import { describe } from "../model/reasons.js";
import type { NetworkCapabilities, Post, Violation } from "../model/types.js";

export function violation(code: string, detail?: string): Violation {
  return detail === undefined ? { code, message: describe(code) } : { code, message: describe(code), detail };
}

export function textLength(text: string): number {
  return [...text].length;
}

function httpUrl(url: string): boolean {
  try { const parsed = new URL(url); return parsed.protocol === "http:" || parsed.protocol === "https:"; } catch { return false; }
}

/** Generic limits check against a network's declared capabilities (FR-003). Pure; no I/O. */
export function checkAgainst(post: Post, caps: NetworkCapabilities): Violation[] {
  const found: Violation[] = [];
  if (post.text.trim() === "" && post.media.length === 0) found.push(violation("SOCIAL_POST_EMPTY"));
  const length = textLength(post.text);
  if (length > caps.text.maxChars) found.push(violation("SOCIAL_TEXT_TOO_LONG", `${length}/${caps.text.maxChars}`));
  if (caps.title === undefined) { if (post.title !== undefined) found.push(violation("SOCIAL_TITLE_UNSUPPORTED")); }
  else if (post.title === undefined) found.push(violation("SOCIAL_TITLE_MISSING"));
  else if (textLength(post.title) > caps.title.maxChars) found.push(violation("SOCIAL_TITLE_TOO_LONG", `${textLength(post.title)}/${caps.title.maxChars}`));
  for (const span of [...post.formats, ...post.links]) {
    if (!(span.start >= 0 && span.end > span.start && span.end <= post.text.length)) {
      found.push(violation("SOCIAL_SPAN_INVALID", `${span.start}-${span.end}`));
    }
  }
  for (const type of new Set(post.formats.map((format) => format.type))) {
    if (!caps.text.formats.includes(type)) found.push(violation("SOCIAL_FORMAT_UNSUPPORTED", type));
  }
  if (post.links.length > 0 && !caps.text.links) found.push(violation("SOCIAL_LINKS_UNSUPPORTED"));
  for (const link of post.links) if (!httpUrl(link.url)) found.push(violation("SOCIAL_LINK_URL_INVALID"));

  const media = caps.media;
  const photos = post.media.filter((item) => item.kind === "photo");
  const videos = post.media.filter((item) => item.kind === "video");
  if (post.media.length > media.maxItems || photos.length > media.maxPhotos || videos.length > media.maxVideos) {
    found.push(violation("SOCIAL_MEDIA_TOO_MANY", `${post.media.length}/${media.maxItems}`));
  }
  if (!media.allowMix && photos.length > 0 && videos.length > 0) found.push(violation("SOCIAL_MEDIA_MIX_NOT_ALLOWED"));
  post.media.forEach((item, index) => {
    const allowed = item.kind === "photo" ? [...media.photoMimeTypes, ...media.convertPhotos?.from ?? []] : media.videoMimeTypes;
    if (!allowed.includes(item.mimeType)) found.push(violation("SOCIAL_MEDIA_TYPE_UNSUPPORTED", `#${index + 1} ${item.mimeType}`));
    const maxBytes = item.kind === "photo" ? media.maxPhotoBytes : media.maxVideoBytes;
    if (item.bytes > maxBytes) found.push(violation("SOCIAL_MEDIA_TOO_LARGE", `#${index + 1} ${item.bytes}/${maxBytes}`));
    if (item.kind === "video" && media.maxVideoSeconds !== undefined && item.durationSeconds !== undefined
      && item.durationSeconds > media.maxVideoSeconds) {
      found.push(violation("SOCIAL_MEDIA_TOO_LONG", `#${index + 1} ${item.durationSeconds}/${media.maxVideoSeconds}`));
    }
  });
  if (post.firstComment !== undefined) {
    const comment = textLength(post.firstComment);
    if (caps.firstComment === undefined) found.push(violation("SOCIAL_FIRST_COMMENT_UNSUPPORTED"));
    else if (comment > caps.firstComment.maxChars) found.push(violation("SOCIAL_FIRST_COMMENT_TOO_LONG", `${comment}/${caps.firstComment.maxChars}`));
  }
  return found;
}

/** Generic check plus the connector's own `validate`; a throwing connector is reported, never propagated. */
export function checkPost(post: Post, connector: Connector): Violation[] {
  const found = checkAgainst(post, connector.capabilities());
  try {
    for (const extra of connector.validate(post)) {
      if (!found.some((item) => item.code === extra.code && item.detail === extra.detail)) found.push(extra);
    }
  } catch {
    found.push(violation("SOCIAL_CONNECTOR_ERROR"));
  }
  return found;
}
