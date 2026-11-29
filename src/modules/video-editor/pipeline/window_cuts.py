"""Turn quoted window decisions into cuts. Overlapping cuts merge. A conflict does not cut."""

from __future__ import annotations

import json
from pathlib import Path

from quote_span import locate_quote

MAX_CUT_SECONDS = 90.0


def _load(path, key):
    file = Path(path)
    if not file.is_file():
        return [] if key == "windows" else {}
    try:
        payload = json.loads(file.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return [] if key == "windows" else {}
    if key == "windows":
        rows = payload.get("windows") if isinstance(payload, dict) else payload
        return rows if isinstance(rows, list) else []
    if key == "decisions":
        rows = payload.get("windows") if isinstance(payload, dict) else None
        if not isinstance(rows, list):
            return {}
        return {item.get("id"): item for item in rows if isinstance(item, dict)}
    entries = payload.get("entries") if isinstance(payload, dict) else None
    return entries if isinstance(entries, dict) else {}


def _save_cache(folder, cache):
    path = Path(folder) / "window_cache.json"
    path.write_text(json.dumps({"entries": cache}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def confirmed(entry):
    """A real answer: at least one cut, or an explicit none.

    An empty cuts list without none is not a decision and is not cached.
    """
    if not isinstance(entry, dict):
        return False
    if entry.get("cuts"):
        return True
    return entry.get("none") is True


def decision_for(window, decisions, cache):
    """A matching confirmed decision, else a confirmed cache hit. Else nothing."""
    entry = decisions.get(window.get("id"))
    if isinstance(entry, dict) and entry.get("text_hash") == window.get("text_hash") and confirmed(entry):
        return entry
    cached = cache.get(window.get("text_hash"))
    if confirmed(cached):
        return cached
    return None


def pending_windows(folder):
    """Windows that have neither a fresh decision nor a cache hit."""
    windows = _load(Path(folder) / "windows.json", "windows")
    decisions = _load(Path(folder) / "window_decisions.json", "decisions")
    cache = _load(Path(folder) / "window_cache.json", "cache")
    return [window for window in windows if decision_for(window, decisions, cache) is None]


def _overlaps(left, right):
    return float(left["start"]) < float(right["end"]) and float(right["start"]) < float(left["end"])


def merge_cuts(cuts, keeps):
    """Union cuts that overlap in time. A cut that overlaps another window's keep is dropped.

    cuts and keeps are {start, end, window_id, quote}. Returns (merged cuts, conflict rows).
    """
    conflicts = []
    clean = []
    for cut in cuts:
        foreign = [
            keep
            for keep in keeps
            if keep["window_id"] != cut["window_id"] and _overlaps(cut, keep)
        ]
        if foreign:
            conflicts.append({"cut": cut, "keeps": foreign})
            continue
        clean.append(dict(cut))
    clean.sort(key=lambda item: (item["start"], item["end"]))
    merged = []
    for item in clean:
        if merged and item["start"] <= merged[-1]["end"]:
            merged[-1]["end"] = max(merged[-1]["end"], item["end"])
            merged[-1]["window_ids"] = sorted(set(merged[-1]["window_ids"]) | {item["window_id"]})
            continue
        item["window_ids"] = [item["window_id"]]
        merged.append(item)
    return merged, conflicts


def _phrases_for(window, phrases):
    ids = {int(item["id"]) for item in window.get("phrases") or []}
    if not ids:
        return [
            phrase
            for phrase in phrases
            if float(phrase["end"]) > float(window["start"]) and float(phrase["start"]) < float(window["end"])
        ]
    return [phrase for phrase in phrases if int(phrase["id"]) in ids]


def _resolve_one(window, entry, phrases, normalize):
    """One window's quoted cuts and the kept spans used for conflict checks."""
    cuts = []
    keeps = []
    problems = []
    for index, item in enumerate(entry.get("cuts") or []):
        if not isinstance(item, dict):
            problems.append(f"{window['id']} запись {index}: не объект")
            continue
        found = {}
        failed = False
        for key in ("abandoned_start", "abandoned_end", "kept_start"):
            status, span = locate_quote(_phrases_for(window, phrases), item.get(key) or "", normalize)
            if status != "ok":
                problems.append(f"{window['id']} {key}: {status}")
                failed = True
                break
            found[key] = span
        if failed:
            continue
        start = found["abandoned_start"]["start"]
        end = found["kept_start"]["start"]
        if not (start < found["abandoned_end"]["start"] < end):
            problems.append(f"{window['id']} конец брошенного захода вне выреза")
            continue
        if end - start > MAX_CUT_SECONDS:
            problems.append(f"{window['id']} вырез {end - start:.1f} с длиннее {MAX_CUT_SECONDS:.0f} с")
            continue
        quote = (item.get("abandoned_start") or "").strip()
        cuts.append(
            {
                "start": start,
                "end": end,
                "window_id": window["id"],
                "quote": quote,
            }
        )
        keeps.append(
            {
                "start": found["kept_start"]["start"],
                "end": found["kept_start"]["end"],
                "window_id": window["id"],
                "quote": (item.get("kept_start") or "").strip(),
            }
        )
    return cuts, keeps, problems


def resolve_windows(folder, phrases, normalize):
    """Apply cached or freshly written decisions. Remember fresh ones in the cache.

    Returns (merged cuts, review rows). Windows with no decision are review rows
    and are not cut.
    """
    windows = _load(Path(folder) / "windows.json", "windows")
    decisions = _load(Path(folder) / "window_decisions.json", "decisions")
    cache = _load(Path(folder) / "window_cache.json", "cache")
    cuts = []
    keeps = []
    review = []
    changed = False
    for window in windows:
        entry = decision_for(window, decisions, cache)
        if entry is None:
            review.append(_review(window, "нет решения по окну"))
            continue
        snapshot = {
            "id": window["id"],
            "text_hash": window["text_hash"],
            "cuts": entry.get("cuts") or [],
            "none": entry.get("none") is True,
        }
        if cache.get(window["text_hash"]) != snapshot:
            cache[window["text_hash"]] = snapshot
            changed = True
        window_cuts, window_keeps, problems = _resolve_one(window, entry, phrases, normalize)
        cuts.extend(window_cuts)
        keeps.extend(window_keeps)
        for problem in problems:
            review.append(_review(window, problem))
    if changed:
        _save_cache(folder, cache)
    merged, conflicts = merge_cuts(cuts, keeps)
    for conflict in conflicts:
        cut = conflict["cut"]
        review.append(
            _review(
                {"id": cut["window_id"], "start": cut["start"], "end": cut["end"]},
                "конфликт окон: одно режет, другое оставляет",
                quote=cut.get("quote") or "",
            )
        )
    return merged, review


def _review(window, reason, quote=""):
    from review_policy import review_item

    return review_item(
        "window_conflict" if "конфликт" in reason else "approach_candidate",
        f"{float(window.get('start') or 0):.1f}–{float(window.get('end') or 0):.1f}",
        quote or window.get("id") or "",
        reason,
        start=float(window.get("start") or 0),
        window_id=window.get("id"),
    )


def mask_ranges(phrases, ranges):
    """Word indexes that fall inside any cut range. Ranges are half-open in time."""
    mask = {int(phrase["id"]): set() for phrase in phrases}
    for phrase in phrases:
        words = phrase.get("words") or []
        if not words:
            for item in ranges:
                if float(phrase["start"]) < float(item["end"]) and float(item["start"]) < float(phrase["end"]):
                    mask[int(phrase["id"])].add(0)
            continue
        for index, word in enumerate(words):
            for item in ranges:
                if float(word["start"]) < float(item["end"]) and float(item["start"]) < float(word["end"]):
                    mask[int(phrase["id"])].add(index)
                    break
    return mask


def cuts_for_job(folder, phrases, language):
    """Merged window cuts and review rows for one job folder."""
    from find_retakes import language_context, normalize

    with language_context(language):
        merged, review = resolve_windows(folder, phrases, normalize)
    applied = []
    for item in merged:
        from review_policy import review_item

        applied.append(
            review_item(
                "cut_take",
                f"{item['start']:.1f}–{item['end']:.1f}",
                item.get("quote") or "",
                "window",
                signal="window",
                signals=["window"],
                start=round(item["start"], 3),
                end=round(item["end"], 3),
            )
        )
    return merged, applied, review
