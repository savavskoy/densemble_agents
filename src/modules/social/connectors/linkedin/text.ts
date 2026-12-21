/**
 * LinkedIn "little" text format: reserved characters are escaped with a backslash. `#word` is left as is so it renders as a
 * hashtag (HashtagElement); every other `#` and all `@` are escaped (no mentions are created from plain text).
 */
const RESERVED = new Set(["|", "{", "}", "@", "[", "]", "(", ")", "<", ">", "#", "\\", "*", "_", "~"]);

export function escapeCommentary(text: string): string {
  let out = "";
  const chars = [...text];
  chars.forEach((char, index) => {
    if (char === "#") {
      const next = chars[index + 1];
      if (next !== undefined && /[\p{L}\p{N}_]/u.test(next)) { out += char; return; }
    }
    out += RESERVED.has(char) ? `\\${char}` : char;
  });
  return out;
}
