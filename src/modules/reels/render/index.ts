/** Reel rendering (spec 006, US3) and composition (spec 018): validation, word snapping, overlays and FFmpeg; no module state. */
export { areaValid, MAX_INSERTS, MAX_REEL_SECONDS, MAX_REELS, MIN_REEL_SECONDS, parseTimecode, titleValid, validateCuts,
  type Area, type CutIssue, type CutIssueCode, type ReelCut, type ReelInsert, type SubtitleStyle } from "./cuts.js";
export { REELS_RENDER_FAILURES, ReelsRenderError, type ReelsRenderFailure } from "./errors.js";
export { reelFileName, transliterate } from "./name.js";
export { fittedBottom, layoutFilter, MAX_REEL_BYTES, renderReel, speakerCrop, scratchDirectory, videoBitrate, type RenderRequest } from "./render.js";
export { composedTexts, composedWords, composeFilter, renderComposition, type ComposePart, type ComposeRenderRequest } from "./compose.js";
export { snapToWords, type SnappedCut } from "./snap.js";
export { cleanWords, wordsFromPhrases, type ReelWord, type TimedWord, type TranscriptPhrase } from "./words.js";
