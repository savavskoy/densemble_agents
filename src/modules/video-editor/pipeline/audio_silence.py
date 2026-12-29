"""Silences of the source (`silences.json`, made once by the module with FFmpeg), looked up by range."""

from __future__ import annotations

import json
from dataclasses import dataclass
from functools import lru_cache

from edl_policy import KEEP_SILENCE, SILENCE_MIN


@dataclass(frozen=True)
class Span:
    start: float
    end: float


@lru_cache(maxsize=4)
def _spans(path: str, _stamp: int) -> tuple[Span, ...]:
    with open(path, encoding="utf-8") as handle:
        rows = json.load(handle)["spans"]
    return tuple(Span(float(row["start"]), float(row["end"])) for row in rows)


def detect_silences(path: str, start: float, end: float) -> list[Span]:
    """Silences of at least SILENCE_MIN inside the range, clipped to it."""
    import os

    found = []
    for span in _spans(path, os.stat(path).st_mtime_ns):
        low, high = max(start, span.start), min(end, span.end)
        if high - low >= SILENCE_MIN - 1e-6:
            found.append(Span(low, high))
    return found


def speech_islands(window: Span, silences: list[Span]) -> list[Span]:
    if not silences:
        return [window]
    merged = []
    for s in sorted(silences, key=lambda item: item.start):
        if merged and s.start <= merged[-1].end:
            merged[-1] = Span(merged[-1].start, max(merged[-1].end, s.end))
        else:
            merged.append(s)
    islands = []
    cursor = window.start
    for silence in merged:
        if silence.start > cursor + 0.02:
            islands.append(Span(cursor, silence.start))
        cursor = max(cursor, silence.end)
    if window.end > cursor + 0.02:
        islands.append(Span(cursor, window.end))
    return islands
