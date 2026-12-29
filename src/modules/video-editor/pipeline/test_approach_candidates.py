#!/usr/bin/env python3
"""Whole-take candidates: coverage of gold, and decisions that never guess a cut."""

import json
import tempfile
import unittest
from pathlib import Path

from approach_candidates import (
    absorb_orphans,
    apply_decisions,
    find_candidates,
)
from eval_recall import HIT_SHARE, load_gold, load_json, score, transcript_words
from segment_sentences import split_phrases
from take_spans import detect_cuts, phrases_from_segments
from eval_recall import cut_intervals

HERE = Path(__file__).resolve().parent
GOLD = HERE / "private" / "gold" / "IMG_1052" / "cuts.json"
FIXTURE = HERE / "private" / "fixtures" / "IMG_1052" / "transcript.json"


def _phrase(phrase_id, start, end, text):
    return {"id": phrase_id, "start": start, "end": end, "text": text, "norm": text.lower(), "words": []}


def _fixture_phrases():
    from find_retakes import language_context
    from language_pack import language_of

    transcript = load_json(FIXTURE)
    with language_context(language_of(transcript)):
        segments = transcript["segments"] if isinstance(transcript, dict) else transcript
        return phrases_from_segments(split_phrases(segments))


@unittest.skipUnless(FIXTURE.is_file(), "the private transcript is not here")
class CoverageTest(unittest.TestCase):
    def test_every_gold_cut_is_a_candidate_or_an_automatic_cut(self):
        from language_pack import language_of

        phrases = _fixture_phrases()
        _groups, mask = detect_cuts(phrases, language_of(load_json(FIXTURE)))
        auto = cut_intervals(phrases, mask)
        candidates = find_candidates(phrases, "uk")
        intervals = auto + [{"start": item["start"], "end": item["end"]} for item in candidates]
        words = transcript_words(load_json(FIXTURE))
        result = score(words, load_gold(GOLD, words), intervals)
        for case in result["cases"]:
            self.assertGreaterEqual(case["share"], HIT_SHARE, case["id"])


class DecisionTest(unittest.TestCase):
    def _candidate(self):
        return {
            "id": "a1",
            "p1_id": 1,
            "p2_id": 3,
            "phrase_ids": [1, 2],
            "start": 0.0,
            "end": 3.0,
            "duration_s": 3.0,
            "quote_p1": "В мене",
            "quote_p2": "В мене є різні проєкти.",
            "text_hash": "abc",
            "body": {},
        }

    def test_missing_decision_is_not_cut_and_is_reviewed(self):
        phrases = [
            _phrase(1, 0.0, 1.0, "В мене"),
            _phrase(2, 1.0, 2.0, "є різні проєкти які я роблю"),
            _phrase(3, 4.0, 6.0, "В мене є різні проєкти."),
        ]
        with tempfile.TemporaryDirectory() as tmp:
            cut, accepted, review = apply_decisions(tmp, phrases, [self._candidate()])
        self.assertEqual(cut, set())
        self.assertEqual(accepted, [])
        self.assertEqual(review[0]["kind"], "approach_candidate")
        self.assertGreaterEqual(review[0]["risk"], 90)
        self.assertIn("no decision", review[0]["reason"])

    def test_unknown_id_is_an_error_and_cuts_nothing(self):
        phrases = [_phrase(1, 0.0, 1.0, "В мене"), _phrase(2, 1.0, 2.0, "хвост")]
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "retake_decisions.json"
            path.write_text(json.dumps({"decisions": [{"id": "nope", "action": "accept", "text_hash": "abc"}]}), encoding="utf-8")
            cut, _accepted, review = apply_decisions(tmp, phrases, [self._candidate()])
        self.assertEqual(cut, set())
        self.assertTrue(any("invalid decision" in item["reason"] for item in review))

    def test_accept_cuts_whole_phrases_and_an_orphan_tail(self):
        phrases = [
            _phrase(1, 0.0, 0.4, "В мене"),
            _phrase(2, 0.5, 2.0, "є різні проєкти які я роблю"),
            _phrase(3, 3.2, 5.0, "В мене є різні проєкти."),
            _phrase(4, 5.2, 40.0, "Далі йде довге пояснення, яке залишається."),
        ]
        candidate = self._candidate()
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "retake_decisions.json"
            path.write_text(
                json.dumps({"decisions": [{"id": "a1", "text_hash": "abc", "action": "accept", "from_id": 2, "to_id": 2}]}),
                encoding="utf-8",
            )
            cut, accepted, review = apply_decisions(tmp, phrases, [candidate])
        self.assertEqual(cut, {1, 2})
        self.assertEqual(review, [])
        self.assertEqual(accepted[0]["kind"], "accepted_cut")
        self.assertLess(accepted[0]["duration_s"], 90)

    def test_a_finished_sentence_before_the_cut_stays(self):
        phrases = [
            _phrase(1, 0.0, 0.4, "Готово."),
            _phrase(2, 0.5, 2.0, "є різні проєкти які я роблю"),
            _phrase(3, 3.2, 5.0, "В мене є різні проєкти."),
        ]
        self.assertEqual(absorb_orphans(phrases, {2}, {3}), {2})

    def test_p2_is_never_cut(self):
        phrases = [
            _phrase(1, 0.0, 1.0, "В мене"),
            _phrase(2, 1.0, 2.0, "хвост"),
            _phrase(3, 3.0, 4.0, "повтор"),
        ]
        candidate = self._candidate()
        candidate["phrase_ids"] = [1, 2, 3]
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "retake_decisions.json"
            path.write_text(
                json.dumps({"decisions": [{"id": "a1", "text_hash": "abc", "action": "accept", "from_id": 2, "to_id": 3}]}),
                encoding="utf-8",
            )
            cut, _accepted, review = apply_decisions(tmp, phrases, [candidate])
        self.assertEqual(cut, set())
        self.assertIn("P2", review[0]["reason"])

    def test_sum_over_a_quarter_of_the_video_cuts_nothing(self):
        phrases = [_phrase(index, float(index), float(index) + 0.9, "фраза") for index in range(1, 6)]
        phrases.append(_phrase(6, 10.0, 11.0, "кінець"))
        candidate = {
            "id": "a1",
            "p1_id": 1,
            "p2_id": 6,
            "phrase_ids": [1, 2, 3, 4, 5],
            "start": 0.0,
            "end": 10.0,
            "duration_s": 10.0,
            "quote_p1": "фраза",
            "quote_p2": "кінець",
            "text_hash": "abc",
            "body": {},
        }
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "retake_decisions.json"
            path.write_text(
                json.dumps({"decisions": [{"id": "a1", "text_hash": "abc", "action": "accept"}]}),
                encoding="utf-8",
            )
            cut, _accepted, review = apply_decisions(tmp, phrases, [candidate])
        self.assertEqual(cut, {1, 2, 3, 4, 5})
        self.assertTrue(any(item.get("kind") == "cut_share" and "25%" in item["reason"] for item in review))


@unittest.skipUnless(FIXTURE.is_file(), "the private transcript is not here")
class BodyTest(unittest.TestCase):
    def test_candidate_body_shows_the_inside_of_the_span(self):
        phrases = _fixture_phrases()
        candidates = find_candidates(phrases, "uk")
        math = next(item for item in candidates if abs(item["start"] - 19.24) < 0.05 and abs(item["end"] - 65.78) < 0.05)
        body = math["body"]
        self.assertGreater(body["phrase_count"], 1)
        self.assertIn("перший страх", body["head"])
        self.assertTrue(body["markers"])
        self.assertTrue(any(pause["before_id"] == math["p2_id"] and pause["seconds"] >= 1 for pause in body["pauses"]))
        self.assertNotIn(math["p2_id"], math["phrase_ids"])


if __name__ == "__main__":
    unittest.main()
