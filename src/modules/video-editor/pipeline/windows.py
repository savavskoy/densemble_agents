"""Source windows for an agent that proposes retakes by quote, not by time."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

WINDOW_SECONDS = 8 * 60
OVERLAP_SECONDS = 90
# Bump when the instruction the agent must follow changes. Old cache entries
# then no longer match.
DECISION_VERSION = "1"


def split_windows(phrases):
    """8-minute windows. The next window starts 90 seconds before the previous ends."""
    if not phrases:
        return []
    origin = float(phrases[0]["start"])
    finish = float(phrases[-1]["end"])
    windows = []
    cursor = origin
    number = 1
    while cursor < finish:
        stop = min(finish, cursor + WINDOW_SECONDS)
        span = [
            phrase
            for phrase in phrases
            if float(phrase["end"]) > cursor and float(phrase["start"]) < stop
        ]
        lines = [
            {"id": int(phrase["id"]), "text": (phrase.get("text") or "").strip()}
            for phrase in span
            if (phrase.get("text") or "").strip()
        ]
        body = "\n".join(f"{line['id']}\t{line['text']}" for line in lines)
        digest = hashlib.sha1(f"{DECISION_VERSION}\n{body}".encode("utf-8")).hexdigest()
        windows.append(
            {
                "id": f"w{number}",
                "start": round(cursor, 3),
                "end": round(stop, 3),
                "text_hash": digest,
                "phrases": lines,
            }
        )
        if stop >= finish:
            break
        next_cursor = stop - OVERLAP_SECONDS
        if next_cursor <= cursor:
            break
        cursor = next_cursor
        number += 1
    return windows


def write_windows(folder, phrases):
    payload = {"version": DECISION_VERSION, "windows": split_windows(phrases)}
    path = Path(folder) / "windows.json"
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return payload
