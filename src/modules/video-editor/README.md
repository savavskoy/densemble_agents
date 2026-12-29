# Video editor module

Makes the first rough cut of the talking-head clips on a project's timeline in the owner's editing program: transcribes
them, removes retakes, shortens pauses and writes the timeline back. The owner then finishes the video by hand.

- Id `video-editor`, version `1.0.0`; `requires`: [`recordings`](../recordings/README.md) (its Whisper transcription; there
  is no second one here); `provides`: nothing.
- Programs: CapCut for desktop. Others are added as connectors.
- Agent reference: [`INSTRUCTIONS.md`](INSTRUCTIONS.md).

## Settings

```json
"video-editor": {
  "agents": ["glim"],
  "settings": {
    "capcut": { "projects": "/Users/you/Movies/CapCut/User Data/Projects/com.lveditor.draft" },
    "sourceRoots": ["/Users/you/Downloads"]
  }
}
```

| Setting | Meaning |
|---|---|
| `capcut.projects` | CapCut's folder of projects, one subfolder each. Required while CapCut is the only program. |
| `sourceRoots` | More folders where source videos may be, besides the owner's workspaces and the projects folder. |
| `pythonPath` | Python 3.9 or newer; default `python3`. Only its standard library is used. |

Then `make restart`; `make doctor` shows `video-editor-capcut`, `video-editor-pipeline` and `video-editor-python`.

## Using it

1. In CapCut put your clips on the main track in order, as many as you like, trimmed or not; then close CapCut.
2. Ask the agent to rough-cut that project.
3. Open the project in CapCut when the report arrives.

## What happens to the project

- Before a cut the timeline is saved beside the project as `densemble-original.json`; repeated cuts start from it, so cuts do
  not pile up. To go back by hand, copy it over `draft_info.json` (and over `Timelines/*/draft_info.json` if there are any)
  with CapCut closed.
- If you edit the result, the next rough cut works with your version, and the earlier original is kept as
  `densemble-original-<time>.json`.
- CapCut's own `draft_info.json.bak` is neither used nor changed.
- Clips without speech (a photo, b-roll) stay whole. Music, titles and a second picture are refused, because cutting under
  them would shift them: add them after the rough cut.
- A project that is open in CapCut is refused (macOS).

## Structure

| Part | What it does |
|---|---|
| `index.ts` | abilities and jobs |
| `sound.ts`, `gaps.ts` | the timeline's sound as one file; a second try for speech Whisper skipped |
| `pipeline.ts`, `pipeline/` | what to cut: Python, one entry point `run.py`; knows no editing program |
| `connectors/contract.ts` | what a program must do: list projects, read a timeline, write a cut one |
| `connectors/capcut/` | CapCut's files |

A new program needs a folder in `connectors/`, its settings block and one line in `connectors/builtin.ts`.

Whisper stretches a word over the pause after it, and retakes are found by pauses, so FFmpeg finds the real pauses and
`pipeline/transcript.py` puts the word ends back.

## Data

`runtimeDataPath/modules/video-editor/`: `jobs.json` (20 newest jobs) and `jobs/<job>/` (transcript, answers, cut list). A
job running at a restart is reported as `VIDEO_EDITOR_INTERRUPTED`; start it again; a finished transcript is reused while the clips are the same.

## Limits

One speaker, one language per timeline, one video track; no reversed clips or speed curves. Retakes are found for Ukrainian, Russian and English.

## Checking the retake detector

`npm test` runs the Python tests. Quality is measured against a real recording with cuts marked by hand; recordings are
private, so they are kept out of Git in `pipeline/private/`:

```sh
cd src/modules/video-editor/pipeline
python3 eval_recall.py --gold private/gold/NAME/cuts.json --transcript private/fixtures/NAME/transcript.json
```
