"""The recordings module's word-timed transcript, made ready for retake detection.

whisper.cpp gives a word's start; its end is usually the next word's start, so a pause of up to about 1.3 s is hidden
inside the word before it. Retake detection lives on those pauses. The real ones come from FFmpeg `silencedetect`
(`silences.json`), and `align_words` puts them back between the words.
"""

from __future__ import annotations

import re

# A silence that ends this close to the next word's start is the pause before that word.
EDGE = 0.35
# A word is never made shorter than this.
MIN_WORD = 0.08
# Speech the module could not turn into words (`gaps.ts`): it stays in the cut and is named in the report.
UNRECOGNISED = "[?]"

_UKRAINIAN = re.compile(r"[іїєґ]", re.IGNORECASE)
_RUSSIAN = re.compile(r"[ыэёъ]", re.IGNORECASE)
_CYRILLIC = re.compile(r"[а-яіїєґё]", re.IGNORECASE)
_LATIN = re.compile(r"[a-z]", re.IGNORECASE)


def guess_language(text):
    """`uk`, `ru` or `en`: the transcript does not name its language, and the word lists need one."""
    if len(_LATIN.findall(text)) > len(_CYRILLIC.findall(text)):
        return "en"
    return "ru" if len(_RUSSIAN.findall(text)) > len(_UKRAINIAN.findall(text)) else "uk"


def align_words(words, silences):
    """Move word edges out of silences. Words stay in order; a word is never dropped.

    A silence inside a word that ends well before the next word is left alone: it may hide speech, and
    long_word_repair opens such words.
    """
    rows = [dict(word) for word in sorted(words, key=lambda word: (word["start"], word["end"]))]
    spans = sorted((float(item["start"]), float(item["end"])) for item in silences)
    first = 0
    for index, word in enumerate(rows):
        while first < len(spans) and spans[first][1] <= word["start"]:
            first += 1
        following = rows[index + 1] if index + 1 < len(rows) else None
        for start, end in spans[first:]:
            if start >= word["end"]:
                break
            if start <= word["start"] + MIN_WORD:
                # The word was placed in the pause before it.
                if end <= word["end"] - MIN_WORD:
                    word["start"] = max(word["start"], end)
                continue
            if end >= word["end"] - EDGE:
                touching = following is not None and following["start"] <= word["end"] + 0.001
                if touching and word["end"] < end <= following["end"] - MIN_WORD:
                    following["start"] = end
                elif touching and end < word["end"]:
                    following["start"] = end
                word["end"] = start
                break
    return [{**word, "start": round(word["start"], 3), "end": round(word["end"], 3)} for word in rows]


def from_words(timed, silences, duration):
    """`words.json` → the pipeline's transcript (sentences are split later)."""
    words = [
        {"word": word["text"].strip(), "start": float(word["start"]), "end": float(word["end"])}
        for word in timed
        if word["text"].strip()
    ]
    if all(word["word"] == UNRECOGNISED for word in words):
        raise SystemExit("NO_SPEECH")
    words = align_words(words, silences)
    text = " ".join(word["word"] for word in words)
    return {
        "language": guess_language(text),
        "duration": float(duration),
        "segments": [{"id": 0, "start": words[0]["start"], "end": words[-1]["end"], "text": text, "words": words}],
    }
