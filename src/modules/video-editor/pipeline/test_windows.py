#!/usr/bin/env python3
"""Window size, overlap and the text hash. Synthetic phrases only."""

import unittest

from windows import OVERLAP_SECONDS, WINDOW_SECONDS, split_windows


def phrase(pid, start, text="слово слово слово слово"):
    return {"id": pid, "start": start, "end": start + 1, "text": text, "words": []}


class WindowSplitTest(unittest.TestCase):
    def test_eight_minutes_with_a_ninety_second_overlap(self):
        phrases = [phrase(index, float(index)) for index in range(0, 20 * 60, 30)]
        windows = split_windows(phrases)
        self.assertGreaterEqual(len(windows), 3)
        self.assertEqual(windows[0]["start"], 0.0)
        self.assertEqual(windows[0]["end"], float(WINDOW_SECONDS))
        self.assertEqual(windows[1]["start"], float(WINDOW_SECONDS - OVERLAP_SECONDS))
        self.assertEqual(windows[0]["text_hash"], split_windows(phrases)[0]["text_hash"])

    def test_a_changed_line_changes_the_hash(self):
        original = [phrase(1, 0.0, "альфа бета гамма дельта")]
        changed = [phrase(1, 0.0, "альфа бета гамма другая")]
        self.assertNotEqual(split_windows(original)[0]["text_hash"], split_windows(changed)[0]["text_hash"])

    def test_one_short_recording_is_one_window(self):
        windows = split_windows([phrase(1, 0.0), phrase(2, 10.0)])
        self.assertEqual(len(windows), 1)
        self.assertEqual(windows[0]["phrases"][0]["id"], 1)


if __name__ == "__main__":
    unittest.main()
