#!/usr/bin/env python3
"""The retake pipeline's only entry point; the video-editor module runs it. Standard library, no network, no FFmpeg.

    run.py detect  <job folder>                         words.json + silences.json → transcript, retakes, windows
    run.py build   <job folder> --pauses trim|keep      → edl.json; prints {"segments", "report", "pending"}
    run.py range   <job folder> drop|restore <from> <to>
    run.py pending <job folder>                         prints what waits for a decision
    run.py decide  <job folder> <answers.json>          remembers the answers; prints {"accepted", "problems"}
"""

import argparse
import json
from pathlib import Path


def read(path, fallback=None):
    if not path.is_file():
        return fallback
    return json.loads(path.read_text(encoding="utf-8"))


def write(path, payload):
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def detect(folder):
    from approach_candidates import write_candidates
    from find_retakes import language_context
    from language_pack import load_pack
    from segment_sentences import split_phrases
    from take_spans import build_retake_groups, detect_cuts, load_sentences, write_groups
    from transcript import from_words
    from windows import write_windows

    silences = read(folder / "silences.json")
    transcript = from_words(read(folder / "words.json")["words"], silences["spans"], silences["duration"])
    transcript["segments"] = split_phrases(transcript["segments"])
    write(folder / "transcript.json", transcript)
    language = transcript["language"]
    with language_context(language):
        sentences = load_sentences(folder / "transcript.json")
    write_groups(folder / "retake_groups.json", folder.name, build_retake_groups(sentences, load_pack(language)["markers"]))
    write_candidates(folder, sentences, language)
    # Nothing to ask about a take that is cut anyway.
    _groups, mask = detect_cuts(sentences, language)
    words = {row["id"]: len(row["words"]) for row in sentences}
    found = read(folder / "retake_candidates.json")
    found["candidates"] = [
        row for row in found["candidates"] if any(len(mask.get(item, ())) < words.get(item, 0) for item in row["phrase_ids"])
    ]
    write(folder / "retake_candidates.json", found)
    write_windows(folder, sentences)
    return {"sentences": len(sentences), "language": language}


def pending(folder):
    """Windows and whole-take candidates without a valid answer."""
    from window_cuts import pending_windows

    answered = {
        (row.get("id"), row.get("text_hash"))
        for row in (read(folder / "retake_decisions.json") or {}).get("decisions") or []
    }
    candidates = (read(folder / "retake_candidates.json") or {}).get("candidates") or []
    return {
        "windows": pending_windows(folder),
        "candidates": [row for row in candidates if (row["id"], row["text_hash"]) not in answered],
    }


def build(folder, pauses):
    from build_edl import build_edl, publish
    from review_policy import format_report

    publish(folder, build_edl(folder, pauses))
    segments = [
        {"from": row["start"], "to": row["end"], "label": row["label"]}
        for row in read(folder / "edl.json")["keep_segments"]
    ]
    kept = sum(row["to"] - row["from"] for row in segments)
    waiting = pending(folder)
    return {
        "segments": segments,
        "report": format_report(folder, float(read(folder / "transcript.json")["duration"]), kept),
        "pending": {key: len(value) for key, value in waiting.items()},
    }


def decide(folder, answers):
    """Keeps answers for unchanged text whose quotes are all found; everything else is named as a problem."""
    from find_retakes import language_context, normalize
    from take_spans import load_sentences
    from window_cuts import resolve_one

    problems = []
    accepted = 0
    transcript = read(folder / "transcript.json")
    sentences = load_sentences(folder / "transcript.json")
    windows = {row["id"]: row for row in (read(folder / "windows.json") or {}).get("windows") or []}
    kept = {row["id"]: row for row in (read(folder / "window_decisions.json") or {}).get("windows") or []}
    for row in answers.get("windows") or []:
        window = windows.get(row["id"])
        if window is None or window["text_hash"] != row["text_hash"]:
            problems.append(f"window {row['id']}: unknown or changed, read it again")
            continue
        cuts = row.get("cuts") or []
        with language_context(transcript["language"]):
            found, _kept, wrong = resolve_one(window, {"cuts": cuts}, sentences, normalize)
        if len(found) < len(cuts):
            problems.extend(wrong)
            continue
        kept[row["id"]] = {**row, "cuts": cuts, "none": not cuts}
        accepted += 1
    candidates = {row["id"]: row for row in (read(folder / "retake_candidates.json") or {}).get("candidates") or []}
    decisions = {row["id"]: row for row in (read(folder / "retake_decisions.json") or {}).get("decisions") or []}
    for row in answers.get("candidates") or []:
        candidate = candidates.get(row["id"])
        if candidate is None or candidate["text_hash"] != row["text_hash"]:
            problems.append(f"candidate {row['id']}: unknown or changed, read it again")
            continue
        decisions[row["id"]] = row
        accepted += 1
    if accepted:
        write(folder / "window_decisions.json", {"windows": list(kept.values())})
        write(folder / "retake_decisions.json", {"decisions": list(decisions.values())})
    return {"accepted": accepted, "problems": problems}


def main():
    parser = argparse.ArgumentParser(description="Retake pipeline of the video-editor module.")
    steps = parser.add_subparsers(dest="step", required=True)
    for name in ("detect", "pending"):
        steps.add_parser(name).add_argument("folder", type=Path)
    step = steps.add_parser("build")
    step.add_argument("folder", type=Path)
    step.add_argument("--pauses", choices=("keep", "trim"), default="trim")
    step = steps.add_parser("range")
    step.add_argument("folder", type=Path)
    step.add_argument("kind", choices=("drop", "restore"))
    step.add_argument("start", type=float)
    step.add_argument("end", type=float)
    step = steps.add_parser("decide")
    step.add_argument("folder", type=Path)
    step.add_argument("answers", type=Path)
    args = parser.parse_args()
    if args.step == "detect":
        result = detect(args.folder)
    elif args.step == "pending":
        result = pending(args.folder)
    elif args.step == "build":
        result = build(args.folder, args.pauses)
    elif args.step == "decide":
        result = decide(args.folder, read(args.answers))
    else:
        from take_spans import append_op

        start, end = append_op(args.folder, args.kind, args.start, args.end)
        result = {"start": start, "end": end}
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
