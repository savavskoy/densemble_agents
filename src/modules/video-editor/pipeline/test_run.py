"""The shared transcript is aligned to real pauses, and the whole pipeline runs through run.py."""

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from transcript import align_words, guess_language

RUN = Path(__file__).resolve().parent / "run.py"


def word(text, start, end):
    return {"word": text, "start": start, "end": end}


class AlignTest(unittest.TestCase):
    def times(self, words, silences):
        rows = align_words(words, [{"start": start, "end": end} for start, end in silences])
        return [(row["start"], row["end"]) for row in rows]

    def test_a_stretched_word_ends_where_the_pause_starts(self):
        words = [word("один", 0.0, 1.5), word("два", 1.5, 2.0)]
        self.assertEqual(self.times(words, [(0.5, 1.45)]), [(0.0, 0.5), (1.45, 2.0)])

    def test_a_pause_that_runs_into_the_next_word_moves_its_start(self):
        words = [word("один", 0.0, 1.0), word("два", 1.0, 2.0)]
        self.assertEqual(self.times(words, [(0.6, 1.3)]), [(0.0, 0.6), (1.3, 2.0)])

    def test_a_pause_in_the_middle_of_a_word_is_left_for_the_long_word_repair(self):
        self.assertEqual(self.times([word("довге", 0.0, 3.0)], [(1.0, 1.5)]), [(0.0, 3.0)])

    def test_words_without_pauses_and_silent_words_keep_their_times(self):
        words = [word("один", 0.0, 0.5), word("два", 0.5, 0.9)]
        self.assertEqual(self.times(words, []), [(0.0, 0.5), (0.5, 0.9)])
        self.assertEqual(self.times([word("тихо", 1.0, 1.4)], [(0.8, 1.6)]), [(1.0, 1.4)])

    def test_language_comes_from_the_letters(self):
        self.assertEqual(guess_language("Привіт, це моє відео"), "uk")
        self.assertEqual(guess_language("Это мой новый объект, вы видели"), "ru")
        self.assertEqual(guess_language("Hello, this is Claude Code у терміналі"), "en")


class RunTest(unittest.TestCase):
    """Two takes of one sentence: the first must go, and the owner can bring it back."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.folder = Path(self.tmp.name)
        takes = [
            (0.5, "Сьогодні ми поговоримо про паузи у"),
            (5.0, "Сьогодні ми поговоримо про паузи у ваших відео."),
            (10.0, "Спочатку треба записати гарний звук."),
        ]
        phrases = []
        self.silences = []
        for start, text in takes:
            words = [{"text": item, "start": start + index * 0.4, "end": start + (index + 1) * 0.4} for index, item in enumerate(text.split())]
            phrases.append({"start": start, "end": words[-1]["end"], "speaker": "Speaker", "text": text, "words": words})
        # As whisper.cpp does: the word before a pause runs into it.
        phrases[0]["words"][-1]["end"] += 1.0
        self.silences = [(0.0, 0.5), (2.9, 5.0), (8.2, 10.0), (12.0, 14.0)]
        self.words = [item for phrase in phrases for item in phrase["words"]]
        self.write_words()
        self.write_silences()

    def tearDown(self):
        self.tmp.cleanup()

    def write_words(self):
        (self.folder / "words.json").write_text(json.dumps({"words": self.words}), encoding="utf-8")

    def write_silences(self):
        spans = [{"start": start, "end": end} for start, end in self.silences]
        (self.folder / "silences.json").write_text(json.dumps({"duration": 14.0, "spans": spans}), encoding="utf-8")

    def run_step(self, step, *args):
        done = subprocess.run([sys.executable, "-B", str(RUN), step, str(self.folder), *args], capture_output=True, text=True, check=True)
        return json.loads(done.stdout)

    def kept(self, at, result):
        return any(row["from"] <= at < row["to"] for row in result["segments"])

    def test_the_failed_take_goes_and_a_restore_brings_it_back(self):
        self.assertEqual(self.run_step("detect")["language"], "uk")
        first = self.run_step("build", "--pauses", "trim")
        self.assertFalse(self.kept(1.0, first))
        self.assertTrue(self.kept(6.0, first))
        self.assertTrue(self.kept(11.0, first))
        self.assertIn("Retakes cut: 1", first["report"])
        self.run_step("range", "restore", "0.5", "2.9")
        second = self.run_step("build", "--pauses", "trim")
        self.assertTrue(self.kept(1.0, second))
        self.assertIn("Retakes cut: 0", second["report"])

    def test_unrecognised_speech_stays_and_is_reported_until_the_owner_drops_it(self):
        self.words[14:14] = [{"text": "[?]", "start": 8.6, "end": 9.4}]
        self.words.append({"text": "[?]", "start": 12.6, "end": 13.4})
        self.silences = [(0.0, 0.5), (2.9, 5.0), (8.2, 8.6), (9.4, 10.0), (12.0, 12.6), (13.4, 14.0)]
        self.write_words()
        self.write_silences()
        self.run_step("detect")
        result = self.run_step("build", "--pauses", "trim")
        self.assertTrue(self.kept(9.0, result) and self.kept(13.0, result))
        self.assertIn("8.6–9.4 — «» — speech that was not recognised", result["report"])
        self.run_step("range", "drop", "8.7", "9.3")
        result = self.run_step("build", "--pauses", "trim")
        self.assertFalse(self.kept(9.0, result))
        self.assertNotIn("8.6–9.4 — «»", result["report"])

    def test_a_drop_takes_whole_words(self):
        self.run_step("detect")
        self.assertEqual(self.run_step("range", "drop", "10.1", "10.5"), {"start": 10.0, "end": 10.8})
        self.assertFalse(self.kept(10.3, self.run_step("build", "--pauses", "trim")))

    def test_answers_are_kept_only_for_the_same_text(self):
        self.run_step("detect")
        window = self.run_step("pending")["windows"][0]
        answers = self.folder / "answers.json"
        cut = {"abandoned_start": "Спочатку треба", "abandoned_end": "записати гарний", "kept_start": "звук."}
        answers.write_text(json.dumps({"windows": [{"id": window["id"], "text_hash": "old", "cuts": [cut]}]}), encoding="utf-8")
        refused = self.run_step("decide", str(answers))
        self.assertEqual(refused["accepted"], 0)
        self.assertEqual(len(refused["problems"]), 1)
        answers.write_text(json.dumps({"windows": [{"id": window["id"], "text_hash": window["text_hash"], "cuts": []}]}), encoding="utf-8")
        self.assertEqual(self.run_step("decide", str(answers))["accepted"], 1)
        self.assertEqual(self.run_step("pending")["windows"], [])
        self.assertEqual(self.run_step("build", "--pauses", "trim")["pending"]["windows"], 0)

    def test_a_window_cut_by_phrase_ids_needs_a_take_that_stays(self):
        self.run_step("detect")
        window = self.run_step("pending")["windows"][0]
        answers = self.folder / "answers.json"
        for ids, accepted in (((1, 2), 0), ((2, 1), 0), ((1, 9), 0), ((1, 1), 1)):
            cut = {"from_id": ids[0], "to_id": ids[1]}
            answers.write_text(json.dumps({"windows": [{"id": window["id"], "text_hash": window["text_hash"], "cuts": [cut]}]}), encoding="utf-8")
            self.assertEqual(self.run_step("decide", str(answers))["accepted"], accepted, ids)
        result = self.run_step("build", "--pauses", "trim")
        self.assertFalse(self.kept(6.0, result))
        self.assertTrue(self.kept(11.0, result))

    def test_a_quoted_window_cut_is_applied(self):
        self.run_step("detect")
        window = self.run_step("pending")["windows"][0]
        cut = {"abandoned_start": "Сьогодні ми поговоримо про паузи у ваших", "abandoned_end": "паузи у ваших відео.", "kept_start": "Спочатку треба записати гарний"}
        answers = self.folder / "answers.json"
        answers.write_text(json.dumps({"windows": [{"id": window["id"], "text_hash": window["text_hash"], "cuts": [cut]}]}), encoding="utf-8")
        short = {**cut, "kept_start": "Спочатку треба"}
        answers.write_text(json.dumps({"windows": [{"id": window["id"], "text_hash": window["text_hash"], "cuts": [short]}]}), encoding="utf-8")
        self.assertEqual(self.run_step("decide", str(answers)), {"accepted": 0, "problems": ["w1 kept_start: quote at least 4 words"]})
        answers.write_text(json.dumps({"windows": [{"id": window["id"], "text_hash": window["text_hash"], "cuts": [cut]}]}), encoding="utf-8")
        self.assertEqual(self.run_step("decide", str(answers)), {"accepted": 1, "problems": []})
        result = self.run_step("build", "--pauses", "trim")
        self.assertFalse(self.kept(6.0, result), result["report"])
        self.assertTrue(self.kept(11.0, result))


if __name__ == "__main__":
    unittest.main()
