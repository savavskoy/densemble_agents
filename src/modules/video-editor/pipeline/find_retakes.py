"""Find pairs of phrases that look like retakes. No model calls.

Comparisons use normalized text (lowercase, punctuation removed, spaces
collapsed) and SequenceMatcher(autojunk=False). Four signals:

- similar: difflib ratio of two phrases is high, inside a window of 10
  phrases. Both phrases need at least 4 words, or at least 3 when the ratio
  is at least 0.85.
- prefix_restart: a later, longer phrase matches the earlier one on a prefix
  of the same length (same 10-phrase window)
- opener_restart: the first 3 normalized words match, the later phrase is
  within 6 segments and 40 seconds, and it follows a pause of at least 0.8s
  or the full-phrase ratio is at least 0.85
- short_pause: a short or truncated phrase, then a pause over 1.5s, then a
  longer phrase on a related topic

Each signal records its rule in "type".
"""

import re
from contextlib import contextmanager
from difflib import SequenceMatcher

from language_pack import load_pack

WINDOW = 10
SIMILAR_MIN_RATIO = 0.60
SIMILAR_MIN_WORDS = 4
SIMILAR_RELAXED_RATIO = 0.85
SIMILAR_RELAXED_WORDS = 3
PREFIX_MIN_RATIO = 0.75
PREFIX_MIN_WORDS = 3
OPENER_WORDS = 3
OPENER_WINDOW = 6
OPENER_MAX_SECONDS = 40.0
OPENER_MIN_PAUSE = 0.8
OPENER_MIN_RATIO = 0.85
PAUSE_SECONDS = 1.5
TOPIC_MIN_SCORE = 0.45
SHORT_MAX_WORDS = 12
SHORT_LENGTH_RATIO = 0.75
PUNCTUATION = re.compile(r"[^\w\s']+", re.UNICODE)
SPACES = re.compile(r"\s+")
STOPWORDS = frozenset(
    """
    a an the and or to of in on for with at from by as is it that this we you
    i he she they be was were are not just so
    і й та але або що це як на не у в з із до від про за ми ви я ти він вона
    вони його її їх вже ще то ж би
    и но а что это как на не к по из от за для мы вы я ты он она они его ее их
    уже то же бы
    """.split()
)


# Spelling variants of the transcript language. Empty until language_context.
_variants = {}


@contextmanager
def language_context(language):
    """Apply one language pack's spelling variants for the duration of the block."""
    global _variants
    previous = _variants
    _variants = dict(load_pack(language)["variants"])
    try:
        yield load_pack(language)
    finally:
        _variants = previous


def normalize(text):
    lowered = (text or "").lower()
    stripped = PUNCTUATION.sub(" ", lowered)
    tokens = [_variants.get(word, word) for word in SPACES.sub(" ", stripped).split()]
    return " ".join(tokens)


def word_count(text):
    return len(text.split()) if text else 0


def content_words(text):
    return {word for word in text.split() if word not in STOPWORDS and len(word) > 1}


def ratio(left, right):
    if not left or not right:
        return 0.0
    return SequenceMatcher(None, left, right, autojunk=False).ratio()


def jaccard(left, right):
    if not left or not right:
        return 0.0
    return len(left & right) / len(left | right)


def prefix_ratio(earlier, later):
    """Score the earlier phrase against the same-length prefix of the later one."""
    if not earlier or len(later) <= len(earlier):
        return 0.0
    return ratio(earlier, later[: len(earlier)])


def opening_words(text, count=OPENER_WORDS):
    words = text.split()
    if len(words) < count:
        return None
    return words[:count]


def pause_before(phrases, index):
    if index <= 0:
        return 0.0
    return phrases[index]["start"] - phrases[index - 1]["end"]


def similar_match(earlier, later, full):
    left = word_count(earlier)
    right = word_count(later)
    if left >= SIMILAR_MIN_WORDS and right >= SIMILAR_MIN_WORDS and full >= SIMILAR_MIN_RATIO:
        return True
    return (
        left >= SIMILAR_RELAXED_WORDS
        and right >= SIMILAR_RELAXED_WORDS
        and full >= SIMILAR_RELAXED_RATIO
    )


def topic_score(earlier, later):
    left = content_words(earlier)
    right = content_words(later)
    score = max(ratio(earlier, later), prefix_ratio(earlier, later), jaccard(left, right))
    if len(left) >= 2 and left <= right:
        score = max(score, 0.8)
    return score


def is_shorter(earlier, later):
    earlier_words = word_count(earlier)
    later_words = word_count(later)
    if earlier_words < 2 or later_words <= earlier_words:
        return False
    return earlier_words <= SHORT_MAX_WORDS or (earlier_words / later_words) <= SHORT_LENGTH_RATIO


def collect_signals(phrases):
    signals = []
    for index, earlier in enumerate(phrases):
        last = min(len(phrases), index + 1 + WINDOW)
        for later_index in range(index + 1, last):
            later = phrases[later_index]
            full = ratio(earlier["norm"], later["norm"])
            if similar_match(earlier["norm"], later["norm"], full):
                signals.append(signal("similar", earlier, later, full))
            if later_index - index <= OPENER_WINDOW and later["start"] - earlier["start"] <= OPENER_MAX_SECONDS:
                same_open = opening_words(earlier["norm"])
                if same_open and same_open == opening_words(later["norm"]):
                    pause = pause_before(phrases, later_index)
                    if pause >= OPENER_MIN_PAUSE or full >= OPENER_MIN_RATIO:
                        signals.append(signal("opener_restart", earlier, later, full, pause))
            lead = prefix_ratio(earlier["norm"], later["norm"])
            if (
                word_count(earlier["norm"]) >= PREFIX_MIN_WORDS
                and word_count(later["norm"]) > word_count(earlier["norm"])
                and lead >= PREFIX_MIN_RATIO
            ):
                signals.append(signal("prefix_restart", earlier, later, lead))
            if later_index == index + 1:
                pause = later["start"] - earlier["end"]
                topic = topic_score(earlier["norm"], later["norm"])
                if pause > PAUSE_SECONDS and is_shorter(earlier["norm"], later["norm"]) and topic >= TOPIC_MIN_SCORE:
                    signals.append(signal("short_pause", earlier, later, topic, pause))
    return signals


def signal(kind, earlier, later, score, pause=None):
    item = {
        "type": kind,
        "earlier_id": earlier["id"],
        "later_id": later["id"],
        "score": round(score, 3),
    }
    if pause is not None:
        item["pause_s"] = round(pause, 3)
    return item
