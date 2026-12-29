"""Confidence classes and needs_review.json for every rough-cut job."""

from __future__ import annotations

import json
import re
from pathlib import Path

# The report lists the highest risk first. A duplicate that may still be in the
# timeline ranks above a phrase that merely trails off.
RISK = {
    "unrecognised": 95,
    "hidden_speech": 80,
    "retake_group": 70,
    "repeat_opener": 65,
    "similar": 60,
    "unique_retake": 60,
    "fragment_restart": 58,
    "ignored_decision": 55,
    "short_pause": 55,
    "duplicate_opener": 50,
    "prefix_restart": 45,
    "trailing_off": 40,
    "trailing_fragment": 10,
    "long_word": 5,
    "approach_candidate": 90,
    "window_conflict": 85,
}
REPORT_LIMIT = 15

# Automatic cuts are counted and listed separately from the "check this" items.
CUT_SIGNALS = ("opener_restart", "marker", "fragment_restart", "similar")


def load_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def review_item(kind, at, quote, reason, **extra):
    islands = int(extra.get("islands") or 0)
    risk = RISK.get(kind, 0) + islands
    item = {
        "kind": kind,
        "at": at,
        "quote": (quote or "").strip()[:180],
        "reason": reason,
        "risk": risk,
    }
    item.update(extra)
    return item


def _leading_time(text):
    match = re.search(r"\d+(?:\.\d+)?", str(text or ""))
    return float(match.group()) if match else 0.0


def from_islands(entries):
    items = []
    pauses = 0
    for entry in entries:
        if entry.get("dropped_word"):
            items.append(
                review_item(
                    "hidden_speech",
                    entry.get("at") or "",
                    entry.get("word") or "",
                    "a long word with several speech islands was cut whole",
                    phrase_id=entry.get("phrase_id"),
                    word=entry.get("word"),
                    islands=int(entry.get("islands") or 0),
                    start=_leading_time(entry.get("at")),
                )
            )
            continue
        kept = entry.get("kept_islands") or []
        pauses += max(0, len(kept) - 1)
        items.append(
            review_item(
                "hidden_speech",
                entry.get("at") or "",
                entry.get("word") or "",
                f"{len(kept)} speech islands inside a long word, the silence between them was cut",
                phrase_id=entry.get("phrase_id"),
                word=entry.get("word"),
                islands=len(kept),
                start=_leading_time(entry.get("at")),
            )
        )
    return items, pauses


def from_unresolved(errors):
    """repeat_opener pairs that no retake group removed. Risk sits above unique_retake."""
    items = []
    for error in errors or []:
        if error.get("rule") != "repeat_opener":
            continue
        items.append(
            review_item(
                "repeat_opener",
                error.get("at") or "",
                error.get("text") or "",
                "two phrases in a row start the same way",
                phrase_ids=error.get("phrase_ids"),
            )
        )
    return items


def from_warns(warns):
    items = []
    for warn in warns:
        rule = warn.get("rule")
        if rule not in {"duplicate_opener", "trailing_fragment", "trailing_off", "long_word"}:
            continue
        if rule == "duplicate_opener":
            reason = "two phrases share an opening, not sure enough to cut"
        elif rule == "trailing_off":
            reason = "a stretched ending before a similar opening"
        elif rule == "long_word":
            reason = "a long word without silence inside, nothing to cut"
        else:
            reason = "the phrase breaks off"
        items.append(
            review_item(
                rule,
                warn.get("at") or "",
                warn.get("text") or "",
                reason,
                phrase_ids=warn.get("phrase_ids"),
            )
        )
    return items


def _by_risk(item):
    return (-int(item.get("risk") or 0), _leading_time(item.get("at")), item.get("quote") or "")


def dedupe(items):
    """One row per (kind, place, quote). The highest risk wins."""
    best = {}
    order = []
    for item in items:
        key = (item.get("kind"), item.get("at"), item.get("quote"))
        if key not in best:
            order.append(key)
            best[key] = item
        elif int(item.get("risk") or 0) > int(best[key].get("risk") or 0):
            best[key] = item
    return [best[key] for key in order]


def _cut_span(item):
    start, end = item.get("start"), item.get("end")
    if start is None or end is None:
        text = str(item.get("at") or "")
        parts = re.split(r"\s*[–-]\s*", text, maxsplit=1)
        if len(parts) == 2:
            try:
                return float(parts[0]), float(parts[1])
            except ValueError:
                return _leading_time(text), _leading_time(text)
        return _leading_time(text), _leading_time(text)
    return float(start), float(end)


def _is_window_cut(item):
    signals = list(item.get("signals") or [])
    if item.get("signal"):
        signals.append(item.get("signal"))
    return "window" in signals


def _overlaps(left, right):
    start, end = _cut_span(left)
    other_start, other_end = _cut_span(right)
    return start < other_end and other_start < end


def merge_reported_cuts(cuts):
    """One row when a window cut and a lexical cut cover the same stretch.

    Two lexical cuts are left as they are. A merged row keeps the union of the
    times and names every source.
    """
    parent = list(range(len(cuts)))

    def find(index):
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    def union(left, right):
        parent[find(right)] = find(left)

    for left in range(len(cuts)):
        for right in range(left + 1, len(cuts)):
            if _is_window_cut(cuts[left]) == _is_window_cut(cuts[right]):
                continue
            if _overlaps(cuts[left], cuts[right]):
                union(left, right)
    groups = {}
    for index, item in enumerate(cuts):
        groups.setdefault(find(index), []).append(item)
    rows = []
    for group in groups.values():
        if len(group) == 1:
            rows.append(group[0])
            continue
        start = min(_cut_span(item)[0] for item in group)
        end = max(_cut_span(item)[1] for item in group)
        signals = []
        for item in group:
            for name in list(item.get("signals") or []) + [item.get("signal")]:
                if name and name not in signals:
                    signals.append(name)
        signals.sort(key=lambda name: (name != "window", str(name)))
        quote = next((item.get("quote") for item in group if _is_window_cut(item) and item.get("quote")), "")
        if not quote:
            quote = group[0].get("quote") or ""
        rows.append(
            {
                **group[0],
                "at": f"{start:.1f}–{end:.1f}",
                "start": start,
                "end": end,
                "quote": quote,
                "signals": signals,
                "merged": True,
            }
        )
    rows.sort(key=lambda item: (_cut_span(item)[0], str(item.get("quote") or "")))
    return rows


def _source_label(item):
    if not item.get("merged"):
        return ""
    labels = []
    for name in item.get("signals") or []:
        label = "window" if name == "window" else str(name)
        if label not in labels:
            labels.append(label)
    if not labels:
        return ""
    return " — " + " + ".join(labels)


def _cut_summary(extra_items):
    cuts = [item for item in extra_items if item.get("kind") == "cut_take"]
    counts = {name: 0 for name in CUT_SIGNALS}
    for item in cuts:
        for name in item.get("signals") or []:
            if name in counts:
                counts[name] += 1
    cuts.sort(key=lambda item: (item.get("start") or 0, item.get("at") or ""))
    return counts, cuts


def write_needs_review(
    folder, island_entries, warns, silence_splits, extra_items=None, compressed_pauses=0,
    island_words=0, pauses="trim",
):
    island_items, island_pauses = from_islands(island_entries)
    extra = list(extra_items or [])
    accepted_cuts = [item for item in extra if item.get("kind") == "accepted_cut"]
    cut_share = next((item for item in extra if item.get("kind") == "cut_share"), None)
    extra = [item for item in extra if item.get("kind") not in {"accepted_cut", "cut_share"}]
    cut_counts, cut_takes = _cut_summary(extra)
    items = island_items + from_warns(warns) + [item for item in extra if item.get("kind") != "cut_take"]
    items = dedupe(items)
    items.sort(key=_by_risk)
    payload = {
        "auto_retakes": len(cut_takes),
        "auto_pauses": len(silence_splits) + island_pauses + int(compressed_pauses or 0),
        "cut_counts": cut_counts,
        "cut_takes": cut_takes,
        "items": items,
        "accepted_cuts": accepted_cuts,
        "cut_share": cut_share,
        "windows_unchecked": sum(1 for item in items if item.get("reason") == "no decision for this window"),
        "island_words": int(island_words or 0),
        "pauses": pauses if pauses in {"keep", "trim"} else "trim",
    }
    path = Path(folder) / "needs_review.json"
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return path, payload


def format_report(folder, source_s, duration_s):
    payload = load_json(Path(folder) / "needs_review.json")
    lines = []
    unchecked = int(payload.get("windows_unchecked") or 0)
    if unchecked:
        lines.append(f"Windows without a decision: {unchecked}; distant retakes there were not checked.")
    for item in payload.get("accepted_cuts") or []:
        if float(item.get("duration_s") or 0) > 30:
            lines.append(
                f"{float(item['duration_s']):.1f} s, {item.get('at')} — «{item.get('head')}» … «{item.get('tail')}»"
            )
    island_words = int(payload.get("island_words") or 0)
    if payload.get("pauses") == "keep":
        island_line = f"Words with pauses inside: {island_words}, left whole."
    else:
        island_line = f"Words with pauses inside: {island_words}, the silence was shortened."
    cuts = merge_reported_cuts(list(payload.get("cut_takes") or []))
    lines.extend(
        [
            f"Result: {duration_s:.1f} s of {source_s:.1f} s.",
            f"Retakes cut: {len(cuts)}, pauses shortened: {payload.get('auto_pauses', 0)}.",
            island_line,
            "",
        ]
    )
    share = payload.get("cut_share") or {}
    if share.get("reason"):
        lines.append(share["reason"])
        lines.append("")
    lines.append("Cut:")
    if not cuts:
        lines.append("none.")
    for index, item in enumerate(cuts, start=1):
        lines.append(f"{index}. {item.get('at')} — «{item.get('quote')}»{_source_label(item)}")
    lines.append("")
    accepted = list(payload.get("accepted_cuts") or [])
    lines.append("Cut by your decisions:")
    if not accepted:
        lines.append("none.")
    for index, item in enumerate(accepted, start=1):
        lines.append(f"{index}. {item.get('at')} — «{item.get('quote')}»")
    lines.append("")
    ranked = sorted(payload.get("items") or [], key=_by_risk)
    lines.append("Check by hand:")
    if not ranked:
        lines.append("none.")
    for index, item in enumerate(ranked[:REPORT_LIMIT], start=1):
        lines.append(f"{index}. {item.get('at')} — «{item.get('quote')}» — {item.get('reason')}")
    if len(ranked) > REPORT_LIMIT:
        lines.append(f"… and {len(ranked) - REPORT_LIMIT} more")
    return "\n".join(lines)
