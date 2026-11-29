# Video editor module

Rough-cuts a talking-head video into an existing CapCut project: transcribe, drop retakes,
build an EDL, write `draft_info.json`. The cut rules live in Python under `pipeline/`.
Agents call abilities; they do not run the scripts themselves.

- Id: `video-editor`, version `1.0.0`; `requires`: none; `provides`: none.
- Optional: absent from `config.local.json` → nothing is loaded.
CapCut itself is a Mac app. The module also runs inside the Linux Docker image: mount the drafts
folder and the video folders into the container, and set `pythonPath` to a venv that has
`faster-whisper`.

## Settings

```json
"modules": {
  "video-editor": {
    "enabled": true,
    "agents": ["glim"],
    "settings": {
      "capcutProjects": "/Users/you/Movies/CapCut/User Data/Projects/com.lveditor.draft",
      "sourceRoots": ["/Users/you/Downloads"],
      "pythonPath": "/absolute/path/to/venv/bin/python"
    }
  }
}
```

| Setting | Meaning |
|---|---|
| `capcutProjects` | Folder of CapCut drafts. One subfolder = one project. Required. Must not overlap Densemble's own paths. Symlinks are rejected. |
| `sourceRoots` | Extra folders a source video may live in, besides the owner's workspaces. |
| `pythonPath` | Python with `faster-whisper` for `transcribe.py`. Default `python3`. The other scripts use the standard library. `ffmpeg` must be on `PATH`. |

Then `make restart`.

The project must already contain the full source on one video track (`draft_info.json`).
The module copies that file to `draft_info.json.bak` once and never overwrites the backup.

## Limits (v1)

One speaker, one language per file, one source video track. A dialogue, interruptions,
speaker diarisation and extra tracks are out of scope: music, titles and a second camera
are not carried into the rough cut. Run the same pipeline outside the Densemble container
with [`RUNNING.md`](RUNNING.md).

`pauses: keep` is experimental. Without diarisation a retake cut can fall between two
people's lines and remove a real reply. The owner chooses `keep` or `trim`. Nothing
detects a podcast on its own.

## What it gives agents

`video-editor_rough_cut`, `video-editor_drop`, `video-editor_restore`, `video-editor_status`.
Reference: [`INSTRUCTIONS.md`](INSTRUCTIONS.md).

A finished or failed job wakes the chat where it was started (`[Densemble module video-editor] …`)
with the same report the pipeline prints (durations, cuts, lines to check by hand).

## Data

- Jobs: `runtimeDataPath/modules/video-editor/jobs/<job name>/` — transcript, EDL, `job.json`.
  The job name is the video file name without its extension.
- Job list: `runtimeDataPath/modules/video-editor/jobs.json`.
- Code: `index.ts` (abilities), `settings.ts`, `jobs.ts`, `pipeline/` (the former rough-cut scripts,
  fixtures, and the IMG_1052 gold cuts used by `eval_recall.py`).

## Health

| State / code | Meaning |
|---|---|
| `ready` / `MODULE_READY` | Abilities work. |
| `unavailable` / `VIDEO_EDITOR_PATH_UNUSABLE`, `PATH_*`, `SYMLINK_PATH_REJECTED`, `UNSAFE_PATH_OVERLAP` | A settings path is not acceptable. |
| `unavailable` / `VIDEO_EDITOR_PIPELINE_MISSING` | `pipeline/` is not next to the source tree. |

A failed montage is one job (`video-editor_status`, plus a note in the chat). It does not fail the module.
