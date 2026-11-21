#!/usr/bin/env python3
"""Candidates for a restarted whole take. Nothing here is cut by itself.

A candidate is a phrase P2 that starts after a pause of at least PAUSE_BEFORE_P2
seconds, and an earlier phrase P1 inside LOOKBACK_SECONDS. P1 shares
SHARED_CONTENT_WORDS among the first OPENING_WORDS words after the filler
words are removed, or the take that the pause closes contains an abandonment
marker. The range runs from the start of P1 to the start of P2 and stops on a
phrase boundary. P2 is the restart and is never part of the cut.

Decisions are read from retake_decisions.json. A missing or invalid decision
does not cut anything and does not stop the edit: that candidate is returned
for the review report. Valid answers are cached by the hash of the candidate
text, so a later run does not need a new answer.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

from edl_policy import text_ends_sentence
from find_retakes import normalize

PAUSE_BEFORE_P2 = 1.0
LOOKBACK_SECONDS = 90.0
OPENING_WORDS = 8
SHARED_CONTENT_WORDS = 3
MAX_CUT_SECONDS = 90.0
# Above this share of the source, the cuts still apply and the report says so.
SUM_REPORT_SHARE = 0.25
BODY_CHARS = 200
# Gaps at least this long are shown to the model. This is not a cut threshold.
SHOWN_PAUSE = 0.5
# An unfinished phrase is absorbed into the following cut only across a gap
# shorter than this. A real pause starts a new sentence, not a leftover tail.
ORPHAN_GAP = 1.0

def _tokens(text):
    return normalize(text).split()


def opening_content(text, fillers):
    """First OPENING_WORDS words that are not filler in this language."""
    kept = [word for word in _tokens(text) if word not in fillers]
    return kept[:OPENING_WORDS]


def shared_content(earlier, later, fillers):
    return set(opening_content(earlier, fillers)) & set(opening_content(later, fillers))


def marker_hits(text, markers):
    words = _tokens(text)
    found = []
    for marker in markers:
        if len(marker) == 1:
            if marker[0] in words:
                found.append(marker[0])
            continue
        if any(tuple(words[index : index + len(marker)]) == marker for index in range(len(words) - 1)):
            found.append(" ".join(marker))
    return found


def _gap_before(phrases, index):
    if index <= 0:
        return 0.0
    return float(phrases[index]["start"]) - float(phrases[index - 1]["end"])


def _slice_text(phrases):
    return " ".join((phrase.get("text") or "").strip() for phrase in phrases).strip()


def _ends(text):
    if len(text) <= BODY_CHARS:
        return text, text
    return text[:BODY_CHARS].rstrip(), text[-BODY_CHARS:].lstrip()


def candidate_hash(candidate):
    """Hash of the text the model sees. A changed transcript no longer matches."""
    body = candidate.get("body") or {}
    payload = {
        "p1": candidate.get("quote_p1") or "",
        "p2": candidate.get("quote_p2") or "",
        "phrases": body.get("text") or "",
        "markers": body.get("markers") or [],
    }
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True)
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()


def find_candidates(phrases, language=None):
    """One candidate per restarted take. Ordered by time. Nothing is cut."""
    from find_retakes import language_context

    with language_context(language) as pack:
        return _find_candidates(phrases, pack)


def _find_candidates(phrases, pack):
    found = []
    fillers = pack["fillers"]
    markers = pack["markers"]
    for index, later in enumerate(phrases):
        pause = _gap_before(phrases, index)
        if pause < PAUSE_BEFORE_P2:
            continue
        window = [
            earlier
            for earlier in phrases[:index]
            if float(later["start"]) - float(earlier["start"]) <= LOOKBACK_SECONDS
        ]
        if not window:
            continue
        content = [
            earlier
            for earlier in window
            if len(shared_content(earlier.get("text"), later.get("text"), fillers)) >= SHARED_CONTENT_WORDS
        ]
        if content:
            earlier = content[0]
        else:
            earlier = _marker_start(phrases, index, markers)
            if earlier is None:
                continue
        span = [phrase for phrase in phrases if float(earlier["start"]) <= float(phrase["start"]) < float(later["start"])]
        if not span:
            continue
        text = _slice_text(span)
        head, tail = _ends(text)
        found_markers = []
        for phrase in span:
            for marker in marker_hits(phrase.get("text"), markers):
                if marker not in found_markers:
                    found_markers.append(marker)
        pauses = _pauses(span, later)
        candidate = {
            "id": f"a{len(found) + 1}",
            "p1_id": int(earlier["id"]),
            "p2_id": int(later["id"]),
            "phrase_ids": [int(phrase["id"]) for phrase in span],
            "start": round(float(earlier["start"]), 3),
            "end": round(float(later["start"]), 3),
            "duration_s": round(float(later["start"]) - float(earlier["start"]), 3),
            "quote_p1": (earlier.get("text") or "").strip(),
            "quote_p2": (later.get("text") or "").strip(),
            "body": {
                "phrase_count": len(span),
                "head": head,
                "tail": tail,
                "text": text,
                "phrases": [{"id": int(phrase["id"]), "text": (phrase.get("text") or "").strip()} for phrase in span],
                "markers": found_markers,
                "pauses": pauses,
            },
        }
        candidate["text_hash"] = candidate_hash(candidate)
        found.append(candidate)
    return found


def _pauses(span, later):
    pauses = []
    previous = span[0]
    for phrase in list(span[1:]) + [later]:
        gap = round(float(phrase["start"]) - float(previous["end"]), 3)
        if gap >= SHOWN_PAUSE or phrase is later:
            pauses.append(
                {
                    "after_id": int(previous["id"]),
                    "before_id": int(phrase["id"]),
                    "seconds": gap,
                }
            )
        previous = phrase
    return pauses


def _marker_start(phrases, later_index, markers):
    """First phrase of the take that contains an abandonment marker and ends at P2.

    The take is the run of phrases after the previous pause of PAUSE_BEFORE_P2.
    A marker from an earlier take does not pair with this restart. The run must
    fit in LOOKBACK_SECONDS.
    """
    start_index = later_index
    for index in range(later_index - 1, -1, -1):
        if _gap_before(phrases, index + 1) >= PAUSE_BEFORE_P2 and index + 1 != later_index:
            break
        start_index = index
        if _gap_before(phrases, index) >= PAUSE_BEFORE_P2:
            break
    take = phrases[start_index:later_index]
    if not take:
        return None
    if float(phrases[later_index]["start"]) - float(take[0]["start"]) > LOOKBACK_SECONDS:
        return None
    if not any(marker_hits(phrase.get("text"), markers) for phrase in take):
        return None
    return take[0]


def write_candidates(folder, phrases, language=None):
    payload = {"language": language or "", "candidates": find_candidates(phrases, language)}
    path = Path(folder) / "retake_candidates.json"
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return payload


def load_candidates(folder):
    path = Path(folder) / "retake_candidates.json"
    if not path.is_file():
        return []
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return []
    rows = payload.get("candidates") if isinstance(payload, dict) else payload
    return rows if isinstance(rows, list) else []


def _review(candidate, reason):
    from review_policy import review_item

    return review_item(
        "approach_candidate",
        f"{float(candidate['start']):.1f}–{float(candidate['end']):.1f}",
        f"{candidate.get('quote_p1') or ''} | {candidate.get('quote_p2') or ''}",
        reason,
        start=float(candidate["start"]),
        candidate_id=candidate.get("id"),
        duration_s=candidate.get("duration_s"),
    )


def _cut_phrases(candidate, entry):
    """Phrase ids the answer cuts. None when the answer is not usable."""
    allowed = [int(phrase_id) for phrase_id in candidate.get("phrase_ids") or []]
    if int(candidate["p2_id"]) in allowed:
        return None, "P2 входит в список фраз кандидата"
    start_id = entry.get("from_id")
    end_id = entry.get("to_id")
    if start_id is None and end_id is None:
        return allowed, ""
    if start_id is None or end_id is None:
        return None, "нужны оба id, from_id и to_id"
    start_id, end_id = int(start_id), int(end_id)
    if start_id not in allowed or end_id not in allowed:
        return None, "from_id и to_id должны быть id фраз этого кандидата"
    start_at = allowed.index(start_id)
    end_at = allowed.index(end_id)
    if end_at < start_at:
        return None, "to_id стоит раньше from_id"
    chosen = allowed[start_at : end_at + 1]
    if int(candidate["p2_id"]) in chosen:
        return None, "P2, последний заход, резать нельзя"
    return chosen, ""


def absorb_orphans(phrases, cut_ids, protected):
    """Pull an unfinished phrase into the cut when the cut ate its continuation.

    The phrase must sit against the cut, closer than ORPHAN_GAP, and must not
    end a sentence. A protected id (a P2 restart) is never absorbed.
    """
    cut_ids = set(cut_ids)
    protected = set(protected)
    index_of = {int(phrase["id"]): index for index, phrase in enumerate(phrases)}
    changed = True
    while changed:
        changed = False
        for phrase in phrases:
            phrase_id = int(phrase["id"])
            if phrase_id in cut_ids or phrase_id in protected:
                continue
            if text_ends_sentence(phrase.get("text") or ""):
                continue
            index = index_of[phrase_id]
            if index + 1 >= len(phrases):
                continue
            nxt = phrases[index + 1]
            if int(nxt["id"]) not in cut_ids:
                continue
            if float(nxt["start"]) - float(phrase["end"]) >= ORPHAN_GAP:
                continue
            cut_ids.add(phrase_id)
            changed = True
    return cut_ids


def _span_seconds(phrases, ids):
    chosen = [phrase for phrase in phrases if int(phrase["id"]) in ids]
    if not chosen:
        return 0.0
    return float(chosen[-1]["end"]) - float(chosen[0]["start"])


def apply_decisions(folder, phrases, candidates):
    """Apply valid accepts. Anything missing or invalid becomes a review row.

    Returns (cut phrase ids, accepted report rows, review rows).
    """
    by_id = {candidate.get("id"): candidate for candidate in candidates}
    path = Path(folder) / "retake_decisions.json"
    if not path.is_file():
        return set(), [], [_review(candidate, "нет решения, вырез не применён") for candidate in candidates]
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as error:
        return set(), [], [_review(candidate, f"невалидное решение: {error}") for candidate in candidates]
    entries = payload.get("decisions") if isinstance(payload, dict) else None
    if not isinstance(entries, list):
        return set(), [], [_review(candidate, "невалидное решение: decisions должен быть списком") for candidate in candidates]

    answered = {}
    review = []
    pending = []
    for entry in entries:
        if not isinstance(entry, dict):
            review.append(_review({"start": 0, "end": 0, "quote_p1": "", "quote_p2": "", "id": "", "duration_s": 0}, "невалидное решение: запись не объект"))
            continue
        candidate = by_id.get(entry.get("id"))
        if candidate is None:
            review.append(
                _review(
                    {"start": 0, "end": 0, "quote_p1": str(entry.get("id")), "quote_p2": "", "id": entry.get("id"), "duration_s": 0},
                    "невалидное решение: неизвестный id кандидата",
                )
            )
            continue
        answered[candidate["id"]] = entry
        action = entry.get("action")
        if action not in ("accept", "reject"):
            review.append(_review(candidate, "невалидное решение: action только accept или reject"))
            continue
        if entry.get("text_hash") != candidate.get("text_hash"):
            review.append(_review(candidate, "невалидное решение: хэш текста кандидата не совпал"))
            continue
        if action == "reject":
            continue
        chosen, why = _cut_phrases(candidate, entry)
        if chosen is None:
            review.append(_review(candidate, f"невалидное решение: {why}"))
            continue
        # Only this candidate's restart is protected. The same phrase can be the
        # failed take of a later candidate.
        own_restart = {int(candidate["p2_id"])}
        chosen = absorb_orphans(phrases, chosen, own_restart)
        if own_restart & chosen:
            review.append(_review(candidate, "невалидное решение: P2, последний заход, резать нельзя"))
            continue
        duration = _span_seconds(phrases, chosen)
        if duration > MAX_CUT_SECONDS:
            review.append(_review(candidate, f"невалидное решение: вырез {duration:.1f} с длиннее {MAX_CUT_SECONDS:.0f} с"))
            continue
        pending.append((candidate, chosen, duration))

    for candidate in candidates:
        if candidate.get("id") not in answered:
            review.append(_review(candidate, "нет решения, вырез не применён"))

    total = sum(item[2] for item in pending)
    media = max((float(phrase["end"]) for phrase in phrases), default=0.0)
    if media and total > SUM_REPORT_SHARE * media:
        review.append(
            {
                "kind": "cut_share",
                "at": "",
                "quote": "",
                "reason": f"Сумма принятых вырезов {total:.0f} с, это больше {SUM_REPORT_SHARE:.0%} ролика",
                "risk": 0,
                "duration_s": round(total, 3),
                "share": round(total / media, 3),
            }
        )

    accepted_ids = set()
    accepted_items = []
    for candidate, chosen, duration in pending:
        accepted_ids.update(chosen)
        accepted_items.append(_accepted_item(phrases, candidate, chosen, duration))
    return accepted_ids, accepted_items, review


def _accepted_item(phrases, candidate, chosen, duration):
    ordered = [phrase for phrase in phrases if int(phrase["id"]) in chosen]
    text = _slice_text(ordered)
    head, tail = _ends(text)
    start = float(ordered[0]["start"]) if ordered else float(candidate["start"])
    end = float(ordered[-1]["end"]) if ordered else float(candidate["end"])
    return {
        "kind": "accepted_cut",
        "at": f"{start:.1f}–{end:.1f}",
        "quote": f"{candidate.get('quote_p1') or ''} | {candidate.get('quote_p2') or ''}",
        "reason": "принято",
        "risk": 0,
        "start": round(start, 3),
        "end": round(end, 3),
        "duration_s": round(duration, 3),
        "head": head,
        "tail": tail,
        "candidate_id": candidate.get("id"),
    }


def decisions_for_job(folder, phrases):
    candidates = load_candidates(folder)
    if not candidates and not (Path(folder) / "retake_candidates.json").is_file():
        candidates = find_candidates(phrases)
    return apply_decisions(folder, phrases, candidates)
