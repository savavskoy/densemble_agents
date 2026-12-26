Reels: short vertical videos (9:16) cut from the owner's long videos. Six abilities, usable in any
order. Videos are identified by a `video` id returned by `reels_prepare` and listed by
`reels_status`: `yt-<YouTube id>` for links, `file-<hash>` for workspace files.

Times are accepted as `HH:MM:SS`, `MM:SS`, `SS` (fractions with `.` or `,` allowed, e.g.
`12:31.5`) or a number of seconds. Transcript lines use `[HH:MM:SS] Label: text`; a label is
the owner's name when their voice was recognised, `Speaker N` for other voices (numbered by first
appearance), or `Speaker` when voices could not be separated.

Background notes arrive as your own new turn starting with `[Densemble module reels]`, in the chat the work was
started from: Telegram, or the content board's chat or a post's chat; cut reels are sent there too. A note that a
video is prepared names its video and transcript files: offer to keep them in the content elephant they belong to
(see the content instructions).

## reels_prepare

### Purpose

Gets a video ready for reading and cutting: downloads it from YouTube (or takes a video file
from the owner's workspace) and transcribes it with timecodes and speakers, in the background.

### Inputs

- `source` (required): a YouTube link (`youtube.com/watch?v=…`, `youtu.be/…`, `/shorts/…`,
  `/live/…`) or a path to a video file (`.mp4`, `.mov`, `.m4v`, `.mkv`, `.webm`, `.avi`) inside
  the owner's workspace, absolute or relative to it.
- `fresh` (optional, default `false`): `true` downloads and transcribes again even when the
  video was prepared before. Reels already cut stay.
- `languages` (optional): `{ main, secondary }`, two different ISO 639-1 codes (e.g.
  `{ main: "uk", secondary: "es" }`) for a video where the speaker mixes two languages, such as a
  language lesson. Each word is then written in the language actually spoken, in its own script
  (Spanish stays «ponerse las pilas», not «понерсе лас пілас»), nothing is translated, and the
  reel subtitles colour the secondary language. Use it **only when the owner asks for it or the
  owner's skill says these videos are bilingual**; never guess it from the title or content.
  Omitted means one language, as before. It takes longer (a second pass over the parts that
  need it). The mode is remembered with the video; preparing again in another mode needs
  `fresh: true`.

Two-language mode spells secondary-language words from the owner's glossary file
(`glossary.md` in the reels folder unless configured otherwise): one entry per list line,
`- term` or `- term — translation`, e.g. `- ponerse las pilas — взятися до справи`; an optional
`## cues` section lists main-language phrases that announce a foreign word («слово», «кажемо»).
It is read at every prepare, so the owner can edit it at any time; a missing or partly broken
glossary never stops preparing, and the ready note says how many entries were used and how many
lines were ignored. When the owner asks to add terms, tell them to add lines to that file.

### Returns

`{ ok: true, video, state, message, job?, title?, durationSeconds? }`:

- `state: "started"`: a job was queued; a note follows when it is ready (with the number of
  phrases and the speaker labels) or failed (with the stage and code).
- `state: "ready"`: already prepared; no job, no later note. `title` and `durationSeconds`
  are included.
- `state: "running"`: a job for this video is already queued or running.

### Limits

- Videos up to 3 hours (setting); longer ones are rejected, never truncated. Live or upcoming
  streams are rejected.
- Only YouTube downloads leave the machine; transcription and speaker separation run locally.
  Nothing is uploaded or published anywhere.
- A workspace file is read in place and never changed, moved or copied.
- One job runs at a time; others wait in order. A 1-hour video usually takes 10–30 minutes.
- Works only for the owner, in the workspace that holds the reels folder.

### Errors

- `REELS_SOURCE_INVALID`: not a YouTube link and not a video file inside the workspace.
- `REELS_OWNER_ONLY`, `REELS_WORKSPACE_DENIED`: wrong user or workspace; final.
- In the failure note: `REELS_YTDLP_MISSING` (the owner must install yt-dlp; the note names the
  command for this computer), `REELS_VIDEO_UNAVAILABLE` (private, removed or restricted),
  `REELS_FETCH_FAILED` (if it repeats, the owner can update yt-dlp with the command in the note),
  `REELS_VIDEO_TOO_LONG`, `REELS_VIDEO_LIVE`, `REELS_SOURCE_INVALID` (no video stream),
  `RECORDING_*` (transcription failed, e.g. `RECORDING_MODEL_UNAVAILABLE`,
  `RECORDING_DISK_FULL`, `RECORDING_MEMORY_LOW`: the video model does not fit in free memory; the
  note names the fix), `REELS_INTERRUPTED` (Densemble restarted; call it again).
- `REELS_LANGUAGES_INVALID`: `languages` are not two different supported codes.
- `REELS_MODE_DIFFERS`: the video was prepared in another language mode (the message names it);
  call again with `fresh: true` only if the owner wants it transcribed again in the new mode.

## reels_transcript

### Purpose

Reads a prepared video's transcript: phrases with start timecodes and speaker labels, whole or
for a time range.

### Inputs

- `video` (required): the video id.
- `from`, `to` (optional): time range; phrases overlapping it are returned. Default: the whole
  video.

### Returns

`{ ok: true, video, title, durationSeconds, speakers, text, truncated?, next?, languages?,
secondaryWords? }`: `text` holds one `[HH:MM:SS] Label: text` line per phrase; `speakers` lists
the labels used in the whole video. A two-language video adds `languages` (`{ main, secondary }`)
and `secondaryWords`: the distinct secondary-language words of the returned lines, in order of
first appearance (at most 200). At most about 40 000 characters per call: when more remain, `truncated: true` and
`next` is the timecode to pass as `from` in the next call.

### Limits

Read-only. Timecodes are within about a second of speech; speaker labels can be wrong where
people talk over each other. Music or silence has no lines; nothing is translated.

### Errors

- `REELS_VIDEO_UNKNOWN`: no prepared video with this id.
- `REELS_VIDEO_NOT_PREPARED`: preparation is still running or its transcript is missing.
- `REELS_TIME_INVALID`: a time cannot be read, or `to` is not after `from`.

## reels_transcript_fix

### Purpose

Corrects single words of a prepared video's transcript (a misspelt name, a foreign word written
in the wrong script) so reels cut later show the right subtitles. Timings never change.

### Inputs

- `video` (required): the video id.
- `fixes` (required, 1–100): each `{ at, from, to, lang? }`:
  - `at`: the word's start time as shown by `reels_transcript` (within ±0.5 s).
  - `from`: the word as it is now (case, accents and punctuation at its edges are ignored), or
    several consecutive words of one phrase.
  - `to`: the replacement, 1–80 characters: the same number of words as `from` (each keeps its
    own time), or one word that replaces them all.
  - `lang` (two-language videos only): `main` or `secondary` code of the video; omitted, a word
    found in the glossary becomes the secondary language.

### Returns

`{ ok: true, video, fixed, message }`: the transcript and its word timings were rewritten.

### Limits

Either every fix applies or none does. Reels already cut are not changed. Fix only what the owner
asked for or what is clearly wrong; never rewrite sentences.

### Errors

- `REELS_FIX_REJECTED`: the message lists each problem as `fix N: reason` (no word matches, several
  words match, a word fixed twice, a bad `to` or `lang`, or `REELS_TIME_INVALID`).
- `REELS_VIDEO_UNKNOWN`, `REELS_VIDEO_NOT_PREPARED`, `REELS_VIDEO_BUSY`.

## reels_cut

### Purpose

Cuts exactly the given reels from a prepared video into vertical videos and delivers them to
this chat and to the video's folder in the owner's workspace, together with a list of what was cut.

### Inputs

- `video` (required): the video id.
- `reels` (required, 1–20 entries): each `{ start, end, title, subtitles?, showTitle?, speaker?,
  inserts?, subtitleStyle? }`:
  - `start`, `end`: times in the source video.
  - `title`: 1–120 characters, one line; shown on top during the first 3 seconds and used in
    the file name.
  - `subtitles` (default `true`): burned-in subtitles in the spoken language with the current
    word highlighted; in a two-language video the secondary language is italic light blue.
  - `showTitle` (default `true`): `false` leaves the title out of the picture (it still names
    the file).
  - `speaker` (optional): `{ x, y, w, h }` in video pixels, the speaker's area (head and
    shoulders, e.g. the teacher's card). It is widened to 9:16 around its centre and fills the
    whole reel; subtitles go under the face.
  - `inserts` (optional, up to 10): `[{ start, end, area: { x, y, w, h } }]`, times in the source
    video inside the reel, not overlapping. For those seconds `area` (e.g. the slide) is shown
    whole on a dark background instead of the speaker, subtitles under it.
  - `subtitleStyle` (default `"word"`): `"word"` shows one big word at a time, exactly while it is
    spoken; `"lines"` shows two lines with the spoken word highlighted.

### Returns

`{ ok: true, video, job, reels, message }`: the job was queued. Each reel is sent to this chat
as a file when ready, captioned `NN · title` and its range; then a note lists the files. On a
failure the note names the code and how many reels were finished.

### Limits

- The whole list is checked before anything is cut; one bad entry rejects all of it.
- Each reel is 5 s to 3 min, inside the video, and does not overlap another entry.
- Boundaries move slightly onto whole words (never into the middle of a word); nothing is
  added, dropped, merged or reordered.
- 1080×1920, under 50 MB. Without `speaker`, a vertical video is centre-cropped and a horizontal
  one is shown whole (fitted to the width on a dark background), never cut off at the sides.
- A workspace video file and every transcript are never changed. A video downloaded from
  YouTube is deleted from the video's folder once its reels are cut (to save disk); the next
  cut of that video downloads it again first (the job shows `stage: "fetching"`). Existing
  reels are never replaced; numbering continues after them.
- One job runs at a time; a 60-second reel usually takes well under a minute.

### Errors

- `REELS_CUTS_REJECTED`: the message lists every problem as `reel N: CODE`:
  `REELS_TIME_INVALID`, `REELS_CUT_INVALID`, `REELS_CUT_OUT_OF_RANGE`, `REELS_CUT_TOO_SHORT`,
  `REELS_CUT_TOO_LONG`, `REELS_CUT_OVERLAP (with reel M)`, `REELS_CUT_TITLE_INVALID`,
  `REELS_AREA_INVALID` (an area outside the picture or under 32 px), `REELS_INSERTS_TOO_MANY`,
  `REELS_INSERT_INVALID` (end not after start), `REELS_INSERT_OUTSIDE_REEL`,
  `REELS_INSERT_OVERLAP`, or `list: REELS_CUTS_EMPTY` / `REELS_CUTS_TOO_MANY`.
- `REELS_VIDEO_UNKNOWN`, `REELS_VIDEO_NOT_PREPARED`, `REELS_VIDEO_BUSY` (a job for the video
  is queued or running).
- `REELS_SOURCE_CHANGED`: the workspace file changed since it was prepared.
- In the failure note of a cut that had to download again: the fetch codes of `reels_prepare`.
- In the failure note: `REELS_DISK_FULL`, `REELS_RENDER_FAILED`, `REELS_OVERLAY_FAILED`,
  `REELS_OUTPUT_INVALID`, `REELS_TOOLS_MISSING`, `REELS_TIMEOUT`, `REELS_TARGET_EXISTS`,
  `REELS_INTERRUPTED`.

### Layout

For a horizontal video (`width` > `height` from `reels_frame`), look at a frame first and find
the speaker and any slide. By default give `speaker` so the person speaking fills the reel. Add
1–3 short `inserts` only where the slide shows the phrase the speaker is teaching at that moment
(a few seconds each), never for the whole reel and never one after another. Leave
`subtitleStyle` at `"word"` unless the owner asks for lines.

## reels_frame

### Purpose

Saves one still of a prepared video at a given time, so you can see its layout (where the
speaker and the slides are) before cutting.

### Inputs

- `video` (required): the video id.
- `at` (required): the time in the video.

### Returns

`{ ok: true, video, at, path, width, height, imageWidth, imageHeight, message }`: `path` is a
JPEG (at most 1280 px wide) in the video's `frames/` folder; open it with your file or image
reading tool to look at it. `width` × `height` is the video's size: `speaker` and insert areas
are in these pixels, so multiply what you measure on the image by `width / imageWidth`.

### Limits

A video downloaded from YouTube and already removed after cutting is downloaded again first, so
the call can take a few minutes; it then stays until the next cut. The same time overwrites the
same still. The video file is only read.

### Errors

- `REELS_TIME_INVALID`: `at` cannot be read or is not inside the video.
- `REELS_VIDEO_UNKNOWN`, `REELS_VIDEO_NOT_PREPARED`, `REELS_VIDEO_BUSY`, `REELS_SOURCE_CHANGED`.
- `REELS_FRAME_FAILED`: no picture at that time; the fetch codes of `reels_prepare` when the
  download failed.

## reels_status

### Purpose

Shows how far reels jobs are and which videos are prepared.

### Inputs

- `video` (optional): only this video's jobs and record.

### Returns

`{ ok: true, jobs, videos }`:

- `jobs`: up to 20 newest jobs `{ id, kind, videoId, stage, percent, etaSeconds, createdAt,
  updatedAt, finishedAt?, code?, reels? }`. `kind` is `prepare`, `cut` or `compose` (a video
  edited for another module, e.g. the content board; its `videoId` is `compose`); `stage` is
  `queued`, `fetching`, `transcribing`, `cutting`, `rendering`, `done` or `failed`; `percent` is
  of the current stage; `etaSeconds` may be `null`; `reels` is `{ done, total }` for cuts.
- `videos`: up to 20 prepared videos, newest first: `{ id, title, durationSeconds, preparedAt,
  speakers, mode, reels }`, where `reels` is the number of reels cut so far, `speakers` is
  `separated`, `unavailable` or `off`, and `mode` is `single` or the two languages, e.g. `uk+es`.

### Limits

Read-only. No paths and no transcript text.

### Errors

- `REELS_OWNER_ONLY`, `REELS_WORKSPACE_DENIED`: wrong user or workspace.
- `MODULE_UNAVAILABLE`: the module is not running; call `densemble_state` with
  `module: "reels"` and tell the owner its cause and fix.

Which moments to cut, and whether to ask the owner first, is decided by the owner's skills and
requests.
