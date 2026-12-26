# Reels module

Cuts short vertical reels (9:16, the speaker on the whole screen with optional slide inserts, subtitles
one word at a time or two lines with the spoken word highlighted, a title) from
the owner's long videos — YouTube links or video files in their workspace — on request of an allowed
agent in Telegram. A toolbox, not a workflow: choosing moments, asking for approval and learning
the owner's taste belong to the owner's own skills in the workspace (spec 006).

- Id: `reels`, version `1.0.0`; `requires`: `recordings` (transcription with timecodes and
  speakers, `RecordingsApi.transcribeMedia`); `provides`: `ReelsApi` ([`api.ts`](api.ts), spec 018).
- Optional: absent from `config.local.json` → nothing is loaded, checked or run.

## Settings

In `config.local.json`, then `make restart`:

```json
"modules": {
  "recordings": { "agents": ["alfred"], "settings": { "…": "…" } },
  "reels": {
    "agents": ["mr-beast"],
    "settings": {}
  }
}
```

| Setting | Default | Meaning |
|---|---|---|
| `folder` | `<workspacePath>/raw/reels` | Prepared videos and their reels; must be inside an owner workspace, not overlapping Densemble's own paths. Created at start. |
| `ytDlpPath` | macOS `/opt/homebrew/bin/yt-dlp`; Linux `<runtimeDataPath>/tools/yt-dlp` if present, else `/usr/local/bin/yt-dlp`, else `/usr/bin/yt-dlp` | yt-dlp for YouTube downloads. |
| `maxVideoMinutes` | `180` (max `180`) | Longer videos are rejected up front. |
| `maxHeight` | `1080` | Highest downloaded resolution (`720`, `1080`, `1440`, `2160`). |
| `modelPath` | recordings `modelPath` | Recognition model for videos only (spec 020), e.g. `ggml-large-v3.bin`; voice messages and the watched folder keep theirs. A pass needs free memory of about the model size × 1.4 + 300 MB, else `RECORDING_MEMORY_LOW`. |
| `glossaryPath` | `<folder>/glossary.md` | Glossary for two-language videos, inside an owner workspace; read at every prepare. List lines `- term` or `- term — translation`, optional `## cues` section; up to 5,000 entries of 1–80 characters. |

FFmpeg/ffprobe paths are shared with `audio`. Transcription settings (models, language,
vocabulary, speakers and the owner's voice sample) are the recordings module's:
[recordings README → Speakers](../recordings/README.md#speakers).

## Prerequisites

- The recordings module enabled and `ready` (its models, plus the speaker models for labels).
- yt-dlp for links (workspace files work without it): macOS `brew install yt-dlp`; the Docker
  image ships it, and on Linux `make yt-dlp-update` (Docker:
  `docker compose -f docker/compose.yaml run --rm densemble tools update-yt-dlp`) keeps an updated
  copy in `<runtimeDataPath>/tools` ([platforms → Docker](../../../docs/platforms.md#recordings-and-reels-in-docker)).
  On Linux yt-dlp gets Node as its JavaScript runtime for YouTube (`--js-runtimes`). No automatic installs.
- FFmpeg with `libx264` and `aac` (Homebrew's and Debian's have both). Subtitles are drawn as images, so
  libass/drawtext are not needed; the font is Helvetica Neue on macOS, Noto Sans on Linux (`fonts-noto-core`).

`make doctor` (service stopped) shows `module:reels`, `reels-folder` and `reels-yt-dlp` (the path in use).

## Health

| State / code | Meaning |
|---|---|
| `ready` / `MODULE_READY` | Abilities work. |
| `unavailable` / `MODULE_DEPENDENCY_UNAVAILABLE` | The recordings module is not ready. |
| `unavailable` / `REELS_FOLDER_OUTSIDE_WORKSPACE`, `UNSAFE_PATH_OVERLAP`, `PATH_*`, `SYMLINK_PATH_REJECTED` | `settings.folder` is not acceptable. |
| `unavailable` / `REELS_FOLDER_UNAVAILABLE` | The folder cannot be created or read. |

A failed job (download, transcription, rendering) is reported to the agent and in
`reels_status`; it never fails the module.

## What it gives agents

`reels_prepare`, `reels_transcript`, `reels_transcript_fix`, `reels_frame` (a still to see the layout),
`reels_cut`, `reels_status`; reference for agents:
[`INSTRUCTIONS.md`](INSTRUCTIONS.md). Background jobs report back to the chat where the ability
was called: finished reels arrive there as files, and the agent is woken with a note
(`[Densemble module reels] …`) when a video is ready, cut or failed.

Hard limits, enforced in code (spec 006, FR-021): only the owner, only in the workspace that holds
the folder; nothing is published; only the YouTube download leaves the machine; cutting never
changes a workspace video or a transcript; existing reels are never replaced. A YouTube
download is deleted once its reels are cut and fetched again before the next cut (to save
disk).

## What it gives other modules

`ReelsApi` (`ctx.optional<ReelsApi>("reels")`, e.g. from `content`):

- `probe(path, { root })` → `{ width, height, durationSeconds, audio }` (rotation applied).
- `compose(request, hooks)` → job id: 1–40 segments `{ source, from, to, text? }`, 3–180 s in
  total, edited into one 1080×1920 video at `target` — vertical sources centre-cropped,
  horizontal ones on a blurred fill, silence for a segment without sound, `text` for the whole
  segment, `title` in the first seconds, subtitles (`subtitleStyle`: `word` by default, or `lines`)
  from the transcript of a prepared copy with the same content (size + sha256; none otherwise). Same H.264/AAC limits as a reel; the target is
  created exclusively (`REELS_TARGET_EXISTS`). The job joins the queue (`kind: "compose"`,
  `videoId: "compose"`, stage `rendering`); `onDone` or `onFailed(code)` is called once, never
  after a stop (the job then shows `REELS_INTERRUPTED`). `cancel(jobId)` → `REELS_CANCELLED`.
- `download(link, { root, directory })` → the downloaded file (spec 021): a YouTube video fetched
  as `reels_prepare` fetches it, into `directory`, an existing folder inside `root`. `content` uses it
  to bring back an elephant's file that was freed to save disk space. `REELS_SOURCE_INVALID` for a
  link that is not YouTube; the fetch codes of `reels_prepare` otherwise.
- Paths are trusted only inside the caller's own data folder: `root` must be a sibling of this
  module's data folder and every source and the target must lie in it, with no symlinks
  (`REELS_PATH_DENIED`). Bad requests: `REELS_COMPOSE_INVALID`; unreadable sources:
  `REELS_SOURCE_INVALID`.

## Files

```text
<folder>/<video id>/                 yt-<YouTube id> or file-<hash>
├── video.json                       title, duration, source, speakers
├── source.mp4                       downloaded video, deleted after each cut (workspace files are read in place)
├── transcript.txt                   [HH:MM:SS] Label: text
├── transcript.words.json            the same phrases with per-word timing
├── cuts.md                          what was cut, one section per request
└── reels/NN-<title-slug>.mp4        finished reels
```

- Data: `runtimeDataPath/modules/reels/` — `jobs.json` (20 newest jobs; a job running at a
  restart is reported `REELS_INTERRUPTED`), `work/` (overlay images, emptied at start).
- Code: `index.ts` (definition, abilities, jobs), `api.ts` + `service.ts` (`provides`),
  `match.ts` (prepared transcript by content), `settings.ts`, `fetch.ts` (yt-dlp, ffprobe,
  workspace files), `store.ts` (video folders, `cuts.md`), `jobs.ts`, `render/` (validation,
  word snapping, subtitle layout, overlays with sharp, FFmpeg; `compose.ts` for edits).
