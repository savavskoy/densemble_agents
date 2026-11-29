Rough-cut a talking-head video into a CapCut project that already holds the full source on one
video track. Four abilities. The module chooses which retakes to drop; you do not invent timecodes
or edit `draft_info.json` yourself.

A job name is the video file name without its directory and extension (`IMG_1052` from `IMG_1052.MOV`).

Background notes arrive as your own new turn starting with `[Densemble module video-editor]`.

## video-editor_rough_cut

### Purpose

Transcribe the video, drop retakes, write the CapCut timeline, in the background.

### Inputs

- `video` (required): path to the source file, absolute or relative to the current workspace.
  It must sit in an owner workspace or in `sourceRoots` from the module settings.
- `project` (required): folder name of the CapCut draft under the configured drafts folder
  (the name only, not a path).
- `language` (optional): `auto` (default) or a short language code such as `uk` or `en`.
- `fresh` (optional, default `false`): transcribe again even when this job already has a transcript.
- `pauses` (optional): `trim` (default) or `keep`. `trim` is the current pause compression.
  `keep` does not compress or remove pauses. Only accepted retakes are cut. At a cut, one
  pause stays: the shorter of the silence before the removed take and the silence after it,
  and not longer than about 1 second. Do not change pause constants. If the owner says this
  is a podcast, or that pauses must be left alone («подкаст», «паузы не трогать»), call
  this ability with `pauses: keep`.

### Returns

`{ ok: true, job, state, message, id? }`:

- `state: "started"`: queued. A later note is the montage report, or the step that failed.
- `state: "running"`: this job is already queued or running.

### Limits

- Owner only.
- One job per video name at a time. The CapCut backup `draft_info.json.bak` is created once and
  never replaced.
- You do not choose which duplicate to keep. Strong retake signals are cut by the pipeline.
  Weaker cases stay in the picture and are listed in the report for the owner.
- A whole-take restart is not cut until `retake_decisions.json` accepts it. The rough cut does
  not wait. With no valid decision the candidate stays in the picture and in «Проверь вручную».
- `video-editor_drop` and `video-editor_restore` are only for a range the owner names.

### Limits (v1)

One speaker and one language in the file. The rough cut keeps a single source video track.
Dialogue, interruptions, diarisation, music, titles and a second camera are not handled.
Do not invent a second speaker or a second track to work around that.

## Whole-take candidates

When you are given `retake_candidates.json`, decide each candidate. The pipeline does not call
you and does not wait. Write `retake_decisions.json` next to the candidates:

```json
{"decisions": [{"id": "a1", "text_hash": "<text_hash from the candidate>", "action": "accept"}]}
```

- `action` is only `accept` or `reject`.
- Copy `text_hash` from that candidate. Do not invent one.
- Optional `from_id` and `to_id` narrow an accept. Both are required together, and each must be
  one of that candidate's `phrase_ids`. They are phrase ids, not times.
- Do not write timecodes, quotes, or any other field.
- Accept when the span is one failed attempt and `p2_id` is the take that stays. `p2_id` is
  never cut. If the span is wider than that failed attempt, set `from_id` and `to_id` to the
  failed phrases instead of rejecting the whole candidate.
- Reject when P1 and P2 are different thoughts.
- Read `body` before answering. `head` and `tail` are the start and end of the text between
  P1 and P2, `phrase_count` is how many phrases that is, `phrases` lists each phrase id and
  its text, `markers` are abandonment markers found there, `pauses` are the gaps.

## Transcript windows

`windows.json` splits the source into 8-minute windows with a 90-second overlap. For each
window without a cached decision, write `window_decisions.json`:

```json
{"windows": [{"id": "w1", "text_hash": "<text_hash from the window>", "cuts": [
  {"abandoned_start": "…", "abandoned_end": "…", "kept_start": "…"}
]}]}
```

- Copy the three quotes from that window's text. Do not write timecodes.
- `abandoned_start` and `abandoned_end` are the failed take. `kept_start` is the take that stays.
- If a cut would take lines from different people, visible as a question followed by an
  answer, do not cut it. Leave that stretch in the picture and name it in «Проверь вручную».
- An empty `cuts` array is not a decision. To say the window has nothing to cut, set `"none": true`.
  Only that, or a non-empty `cuts` list, is remembered for the next run.
- Copy `text_hash` from the window. A changed transcript no longer matches.
- The same hash is reused on the next run, so you are not asked again.

### Errors

`VIDEO_EDITOR_OWNER_ONLY`, `VIDEO_EDITOR_VIDEO_OUTSIDE`, `VIDEO_EDITOR_VIDEO_MISSING`,
`VIDEO_EDITOR_JOB_NAME`, `VIDEO_EDITOR_PROJECT_UNKNOWN`, `VIDEO_EDITOR_PROJECT_INVALID`,
`VIDEO_EDITOR_PYTHON_MISSING`, `VIDEO_EDITOR_STEP_FAILED`. A refusal is final: tell the owner
the `message` and do not work around it with shell commands.

## video-editor_drop

### Purpose

Remove a time range the owner asked to cut, snapped to whole words, then rewrite the same CapCut project.

### Inputs

- `job` (required): job name from `video-editor_rough_cut`.
- `start`, `end` (required): seconds in the source, `end` greater than `start`.

### Returns

`{ ok: true, job, state: "started", id, message }`. A note follows with a short preview and the new report.

### Limits

Owner only. Refused while that job is already running. Does not invent ranges the owner did not name.

### Errors

`VIDEO_EDITOR_JOB_UNKNOWN`, `VIDEO_EDITOR_BUSY`, `VIDEO_EDITOR_RANGE`, `VIDEO_EDITOR_JOB_NAME`,
`VIDEO_EDITOR_STEP_FAILED`.

## video-editor_restore

### Purpose

Put a source range back into the cut and rewrite the CapCut project.

### Inputs

Same as `video-editor_drop`.

### Returns

Same shape as `video-editor_drop`.

### Limits

Same as `video-editor_drop`.

### Errors

Same as `video-editor_drop`.

## video-editor_status

### Purpose

List recent jobs and the stage of each one.

### Inputs

- `job` (optional): only this job name.

### Returns

`{ ok: true, jobs }`. Each job has `id`, `kind` (`rough-cut`, `drop`, `restore`), `jobName`,
`stage`, timestamps, and `code` when it failed. No transcript text and no file paths.

### Limits

Read-only. Owner only.

### Errors

`VIDEO_EDITOR_OWNER_ONLY`.
