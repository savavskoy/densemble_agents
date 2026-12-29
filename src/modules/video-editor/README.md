# Video editor module

Makes the first rough cut of a talking-head video in the owner's editing program: transcribes it, removes retakes,
shortens pauses and writes the timeline into an existing project. The owner then finishes the video by hand.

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

1. In CapCut make a project, put the whole source video on the timeline and nothing else, then close CapCut.
2. Ask the agent to rough-cut that project.
3. Open the project in CapCut when the report arrives.

## What happens to the project

- Before the first cut the project's timeline is saved beside it as `densemble-original.json`. Every later cut starts from
  it, so nothing is lost and cuts do not pile up. To go back by hand, copy it over `draft_info.json` (and over
  `Timelines/*/draft_info.json` if there are any) with CapCut closed.
- CapCut's own `draft_info.json.bak` is neither used nor changed.
- A project with music, titles or several clips is refused, because its timeline would be replaced.
- If you edit the cut in CapCut, the module does not overwrite it unless you agree; then your version is kept as
  `densemble-replaced-<time>.json`.
- A project that is open in CapCut is refused (macOS).

## Structure

| Part | What it does |
|---|---|
| `index.ts` | abilities and jobs |
| `pipeline.ts`, `pipeline/` | what to cut: Python, one entry point `run.py`; knows no editing program |
| `connectors/contract.ts` | what a program must do: list projects, open one, write a cut list |
| `connectors/capcut/` | CapCut's files |

A new program needs a folder in `connectors/`, its settings block and one line in `connectors/builtin.ts`.

Whisper stretches a word over the pause after it, and retakes are found by pauses, so FFmpeg finds the real pauses and
`pipeline/transcript.py` puts the word ends back.

## Data

`runtimeDataPath/modules/video-editor/`: `jobs.json` (20 newest jobs) and `jobs/<job>/` (transcript, answers, cut list). A
job running at a restart is reported as `VIDEO_EDITOR_INTERRUPTED`; start it again, a finished transcript is reused.

## Limits

One speaker, one language per file, one video track. Retakes are found for Ukrainian, Russian and English.

## Checking the retake detector

`npm test` runs the Python tests. Quality is measured against a real recording with cuts marked by hand; recordings are
private, so they are kept out of Git in `pipeline/private/`:

```sh
cd src/modules/video-editor/pipeline
python3 eval_recall.py --gold private/gold/NAME/cuts.json --transcript private/fixtures/NAME/transcript.json
```
