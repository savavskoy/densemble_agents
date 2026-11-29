"""Language lists for retake detection. The transcript names the pack."""

from __future__ import annotations

import json
from pathlib import Path

PACK_PATH = Path(__file__).with_name("languages.json")
_PACKS = None


def _packs():
    global _PACKS
    if _PACKS is None:
        _PACKS = json.loads(PACK_PATH.read_text(encoding="utf-8"))
    return _PACKS


def known_languages():
    return tuple(_packs())


def load_pack(language):
    """Fillers, restart markers and spelling variants for one language code.

    An unknown code, including empty, yields empty lists. Lexical similarity
    still runs; it does not need this pack.
    """
    code = (language or "").strip().lower()
    raw = _packs().get(code) or {}
    return {
        "language": code if code in _packs() else "",
        "fillers": frozenset(raw.get("fillers") or []),
        "markers": tuple(tuple(item) for item in raw.get("markers") or []),
        "variants": dict(raw.get("variants") or {}),
    }


def language_of(transcript):
    if isinstance(transcript, dict):
        return (transcript.get("language") or "").strip().lower()
    return ""
