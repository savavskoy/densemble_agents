"""Find one quote inside a window's words. Several hits, or a short quote, is not a cut."""

from __future__ import annotations

MIN_QUOTE_WORDS = 4


def word_stream(phrases):
    """Words in time order. A phrase without word times becomes one token."""
    stream = []
    for phrase in phrases:
        words = phrase.get("words") or []
        if not words:
            text = (phrase.get("text") or "").strip()
            if text:
                stream.append(
                    {
                        "norm_source": text,
                        "start": float(phrase["start"]),
                        "end": float(phrase["end"]),
                        "phrase_id": int(phrase["id"]),
                    }
                )
            continue
        for word in words:
            token = (word.get("word") or "").strip()
            if not token:
                continue
            stream.append(
                {
                    "norm_source": token,
                    "start": float(word["start"]),
                    "end": float(word["end"]),
                    "phrase_id": int(phrase["id"]),
                }
            )
    stream.sort(key=lambda item: (item["start"], item["end"]))
    return stream


def locate_quote(phrases, quote, normalize):
    """Return (status, span). status is ok, short, missing or ambiguous.

    span is {start, end} of the single matching word run. `normalize` turns
    text into a token string for the transcript language.
    """
    wanted = [token for token in normalize(quote or "").split() if token]
    if len(wanted) < MIN_QUOTE_WORDS:
        return "short", None
    stream = word_stream(phrases)
    tokens = []
    for item in stream:
        normalized = [token for token in normalize(item["norm_source"]).split() if token]
        for token in normalized:
            tokens.append({**item, "token": token})
    width = len(wanted)
    hits = []
    for index in range(len(tokens) - width + 1):
        if [tokens[index + offset]["token"] for offset in range(width)] == wanted:
            hits.append(index)
    if not hits:
        return "missing", None
    if len(hits) > 1:
        return "ambiguous", None
    index = hits[0]
    return "ok", {
        "start": float(tokens[index]["start"]),
        "end": float(tokens[index + width - 1]["end"]),
    }
