#!/usr/bin/env python3
"""Quoted cuts, merge, conflict and cache. Synthetic phrases only."""

import json
import tempfile
import unittest
from pathlib import Path

from find_retakes import normalize
from quote_span import locate_quote
from window_cuts import decision_for, merge_cuts, pending_windows, resolve_windows
from windows import split_windows, write_windows


def phrase(pid, start, text):
    words = []
    tokens = text.split()
    step = 1.0
    for index, token in enumerate(tokens):
        words.append({"word": token, "start": start + index * step, "end": start + (index + 1) * step})
    end = start + len(tokens) * step
    return {"id": pid, "start": start, "end": end, "text": text, "words": words}


class QuoteTest(unittest.TestCase):
    def setUp(self):
        self.phrases = [
            phrase(1, 0.0, "давай начнем этот рассказ сначала"),
            phrase(2, 10.0, "нет так не пойдет я собьюсь"),
            phrase(3, 20.0, "давай начнем этот рассказ нормально"),
        ]

    def test_one_quote_is_found(self):
        status, span = locate_quote(self.phrases, "давай начнем этот рассказ сначала", normalize)
        self.assertEqual(status, "ok")
        self.assertEqual(span["start"], 0.0)

    def test_a_short_quote_is_not_a_cut(self):
        status, span = locate_quote(self.phrases, "давай начнем", normalize)
        self.assertEqual(status, "short")
        self.assertIsNone(span)

    def test_a_repeated_quote_is_not_a_cut(self):
        status, span = locate_quote(self.phrases, "давай начнем этот рассказ", normalize)
        self.assertEqual(status, "ambiguous")
        self.assertIsNone(span)


class MergeTest(unittest.TestCase):
    def test_overlapping_cuts_become_one(self):
        cuts = [
            {"start": 10.0, "end": 30.0, "window_id": "w1", "quote": "a"},
            {"start": 20.0, "end": 40.0, "window_id": "w2", "quote": "b"},
        ]
        merged, conflicts = merge_cuts(cuts, [])
        self.assertEqual(conflicts, [])
        self.assertEqual([(item["start"], item["end"]) for item in merged], [(10.0, 40.0)])

    def test_a_foreign_keep_drops_the_cut(self):
        cuts = [{"start": 10.0, "end": 20.0, "window_id": "w1", "quote": "режем"}]
        keeps = [{"start": 15.0, "end": 18.0, "window_id": "w2", "quote": "оставляем"}]
        merged, conflicts = merge_cuts(cuts, keeps)
        self.assertEqual(merged, [])
        self.assertEqual(conflicts[0]["cut"]["window_id"], "w1")


class CacheTest(unittest.TestCase):
    def _phrases(self):
        return [
            phrase(1, 0.0, "первый заход был совсем неудачный сегодня"),
            phrase(2, 8.0, "я останавливаюсь и начинаю заново сейчас"),
            phrase(3, 16.0, "первый заход был уже нормальный сегодня"),
        ]

    def test_missing_decision_cuts_nothing_and_is_pending(self):
        phrases = self._phrases()
        with tempfile.TemporaryDirectory() as tmp:
            write_windows(tmp, phrases)
            self.assertEqual(len(pending_windows(tmp)), 1)
            cuts, review = resolve_windows(tmp, phrases, normalize)
        self.assertEqual(cuts, [])
        self.assertIn("нет решения", review[0]["reason"])

    def test_a_decision_is_cached_and_a_second_run_does_not_need_the_file(self):
        phrases = self._phrases()
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            payload = write_windows(folder, phrases)
            window = payload["windows"][0]
            decision = {
                "windows": [
                    {
                        "id": window["id"],
                        "text_hash": window["text_hash"],
                        "cuts": [
                            {
                                "abandoned_start": "первый заход был совсем неудачный",
                                "abandoned_end": "останавливаюсь и начинаю заново сейчас",
                                "kept_start": "первый заход был уже нормальный",
                            }
                        ],
                    }
                ]
            }
            (folder / "window_decisions.json").write_text(json.dumps(decision), encoding="utf-8")
            first, review = resolve_windows(folder, phrases, normalize)
            self.assertEqual(review, [])
            self.assertEqual(len(first), 1)
            (folder / "window_decisions.json").unlink()
            self.assertEqual(pending_windows(folder), [])
            second, review = resolve_windows(folder, phrases, normalize)
            self.assertEqual(review, [])
            self.assertEqual(second[0]["start"], first[0]["start"])
            self.assertEqual(second[0]["end"], first[0]["end"])

    def test_a_changed_window_is_pending_again(self):
        phrases = self._phrases()
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            payload = write_windows(folder, phrases)
            window = payload["windows"][0]
            (folder / "window_cache.json").write_text(
                json.dumps({"entries": {window["text_hash"]: {"cuts": [], "none": True}}}),
                encoding="utf-8",
            )
            self.assertEqual(pending_windows(folder), [])
            phrases[0]["text"] = "совсем другой текст у первой фразы здесь"
            write_windows(folder, phrases)
            self.assertEqual(len(pending_windows(folder)), 1)
            self.assertIsNone(decision_for(split_windows(phrases)[0], {}, {}))

    def test_empty_cuts_without_none_is_not_cached(self):
        phrases = self._phrases()
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            payload = write_windows(folder, phrases)
            window = payload["windows"][0]
            (folder / "window_decisions.json").write_text(
                json.dumps({"windows": [{"id": window["id"], "text_hash": window["text_hash"], "cuts": []}]}),
                encoding="utf-8",
            )
            cuts, review = resolve_windows(folder, phrases, normalize)
            self.assertEqual(cuts, [])
            self.assertIn("нет решения", review[0]["reason"])
            self.assertFalse((folder / "window_cache.json").is_file())
            self.assertEqual(len(pending_windows(folder)), 1)


if __name__ == "__main__":
    unittest.main()
