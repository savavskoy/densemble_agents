import type { Material } from "./types.js";

/** The format of a vertical video post (spec 018); other posts keep their own formats (`post`, `reel`, …). */
export const VERTICAL = "vertical";

/**
 * What each video network takes (FR-012, FR-008), kept here in one place and up to date with the networks: a title
 * (YouTube Shorts only, required), the text under the video (description or caption) and the longest short video.
 */
export interface VideoNetwork { name: string; title: number | null; text: number; textName: "description" | "caption"; maxSeconds: number }

export const VIDEO_NETWORKS: Readonly<Record<string, VideoNetwork>> = {
  youtube: { name: "YouTube Shorts", title: 100, text: 5_000, textName: "description", maxSeconds: 180 },
  instagram: { name: "Instagram Reels", title: null, text: 2_200, textName: "caption", maxSeconds: 180 },
  tiktok: { name: "TikTok", title: null, text: 2_200, textName: "caption", maxSeconds: 600 },
};

export const videoNetwork = (network: string): VideoNetwork | undefined => VIDEO_NETWORKS[network];

const length = (text: string): number => [...text].length;

/** What breaks a network's limits, as a fixed code and a short detail, or null (FR-012). */
export function textProblem(network: string, title: string, text: string): { code: string; detail: string } | null {
  const limits = videoNetwork(network);
  if (limits === undefined) return null;
  if (limits.title !== null && title.trim() === "") return { code: "CONTENT_TITLE_MISSING", detail: limits.name };
  if (limits.title !== null && length(title) > limits.title) {
    return { code: "CONTENT_TEXT_TOO_LONG", detail: `${limits.name}: title ${length(title)}/${limits.title}` };
  }
  if (length(text) > limits.text) return { code: "CONTENT_TEXT_TOO_LONG", detail: `${limits.name}: ${limits.textName} ${length(text)}/${limits.text}` };
  return null;
}

/**
 * Warnings about a video for the networks it goes to (FR-008): not vertical, or longer than a network takes as a short.
 * The person may keep the video anyway; unknown size or length warns of nothing.
 */
export function videoWarnings(video: Pick<Material, "width" | "height" | "duration">, networks: readonly string[]): string[] {
  const warnings: string[] = [];
  if (video.width !== null && video.height !== null && video.width >= video.height) {
    warnings.push(`Відео не вертикальне (${video.width}×${video.height}): мережі покажуть його зі смугами.`);
  }
  if (video.duration !== null) {
    for (const network of new Set(networks)) {
      const limits = videoNetwork(network);
      if (limits !== undefined && video.duration > limits.maxSeconds + 0.5) {
        warnings.push(`${limits.name} приймає коротке відео до ${minutes(limits.maxSeconds)}, а це ${minutes(video.duration)}.`);
      }
    }
  }
  return warnings;
}

const minutes = (seconds: number): string => {
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
};
