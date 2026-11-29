#!/usr/bin/env python3
"""Compare a rough-cut EDL with a gold CapCut edit.

Usage:
    python3 eval_edit.py <job_name> <gold_clips.json>

gold_clips.json is a list of {"start", "end"} source intervals in seconds.
Prints lost_seconds, extra_seconds, long_pauses, mid_word_cuts.
"""

import json
import sys
from pathlib import Path

LONG_PAUSE = 1.0


def load_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def spans_from_edl(edl):
    rows = edl.get("keep_segments") if isinstance(edl, dict) else edl
    spans = []
    for item in rows or []:
        start, end = float(item["start"]), float(item["end"])
        if end > start:
            spans.append((start, end))
    return merge(spans)


def spans_from_gold(data):
    rows = data.get("clips") if isinstance(data, dict) else data
    return merge((float(item["start"]), float(item["end"])) for item in rows)


def merge(spans):
    ordered = sorted((start, end) for start, end in spans if end > start)
    out = []
    for start, end in ordered:
        if out and start <= out[-1][1]:
            out[-1] = (out[-1][0], max(out[-1][1], end))
        else:
            out.append((start, end))
    return out


def subtract(left, right):
    """Seconds in left not covered by right."""
    return round(sum(end - start for start, end in missing_spans(left, right)), 3)


def missing_spans(left, right):
    """Pieces of left that right does not cover."""
    pieces = []
    for start, end in left:
        cursor = start
        for r0, r1 in right:
            if r1 <= cursor:
                continue
            if r0 >= end:
                break
            if r0 > cursor:
                pieces.append((cursor, min(r0, end)))
            cursor = max(cursor, r1)
            if cursor >= end:
                break
        if cursor < end:
            pieces.append((cursor, end))
    return [(start, end) for start, end in pieces if end - start > 0.05]


def words_of(transcript):
    phrases = transcript.get("segments") if isinstance(transcript, dict) else transcript
    words = []
    for phrase in phrases or []:
        for word in phrase.get("words") or []:
            start, end = float(word["start"]), float(word["end"])
            if end > start:
                words.append((start, end, (word.get("word") or "").strip()))
    words.sort()
    return words


def long_pauses(spans, words):
    count = 0
    seconds = 0.0
    for start, end in spans:
        inside = [word for word in words if word[1] > start and word[0] < end]
        if len(inside) < 2:
            continue
        for left, right in zip(inside, inside[1:]):
            gap = right[0] - left[1]
            if gap > LONG_PAUSE:
                count += 1
                seconds += gap
    return count, seconds


def mid_word_cuts(spans, words):
    edges = []
    for index, (start, end) in enumerate(spans):
        if index:
            edges.append(start)
        if index + 1 < len(spans):
            edges.append(end)
    hits = []
    for edge in edges:
        for w0, w1, text in words:
            if w0 + 0.05 < edge < w1 - 0.05:
                hits.append({"at": round(edge, 3), "word": text, "word_start": round(w0, 3), "word_end": round(w1, 3)})
                break
    return hits


def phrase_text(transcript, start, end):
    phrases = transcript.get("segments") if isinstance(transcript, dict) else transcript
    bits = []
    for phrase in phrases or []:
        p0, p1 = float(phrase["start"]), float(phrase["end"])
        if p1 <= start or p0 >= end:
            continue
        text = (phrase.get("text") or "").strip()
        if text:
            bits.append(text)
    return " ".join(bits)[:240]


def evaluate(job_dir, gold_path):
    edl = load_json(Path(job_dir) / "edl.json")
    transcript = load_json(Path(job_dir) / "transcript.json")
    predicted = spans_from_edl(edl)
    gold = spans_from_gold(load_json(gold_path))
    words = words_of(transcript)
    pauses, pause_s = long_pauses(predicted, words)
    draft_cuts = mid_word_cuts(predicted, words)
    gold_cuts = mid_word_cuts(gold, words)
    lost = sorted(missing_spans(gold, predicted), key=lambda item: item[1] - item[0], reverse=True)
    return {
        "lost_seconds": subtract(gold, predicted),
        "extra_seconds": subtract(predicted, gold),
        "long_pauses": pauses,
        "long_pause_seconds": round(pause_s, 3),
        "mid_word_cuts_draft": len(draft_cuts),
        "mid_word_cuts_gold": len(gold_cuts),
        "lost_top": [
            {
                "start": round(start, 3),
                "end": round(end, 3),
                "seconds": round(end - start, 3),
                "text": phrase_text(transcript, start, end),
            }
            for start, end in lost[:10]
        ],
        "gold_seconds": round(sum(end - start for start, end in gold), 3),
        "predicted_seconds": round(sum(end - start for start, end in predicted), 3),
    }


def main():
    if len(sys.argv) != 3:
        raise SystemExit(f"usage: {sys.argv[0]} <job_dir> <gold_clips.json>")
    report = evaluate(sys.argv[1], sys.argv[2])
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
