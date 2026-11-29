#!/usr/bin/env python3
"""Language packs are data. A Russian line does not need the Ukrainian list."""

import unittest

from language_pack import load_pack
from take_spans import is_restart_marker


class LanguagePackTest(unittest.TestCase):
    def test_russian_marker_does_not_use_the_ukrainian_list(self):
        russian = load_pack("ru")["markers"]
        ukrainian = load_pack("uk")["markers"]
        self.assertTrue(is_restart_marker("давай еще раз с начала фразы", russian))
        self.assertFalse(is_restart_marker("що точніше сказати тут зараз", russian))
        self.assertTrue(is_restart_marker("що точніше не так сказав", ukrainian))

    def test_unknown_language_has_no_markers(self):
        self.assertEqual(load_pack("de")["markers"], ())
        self.assertEqual(load_pack("")["fillers"], frozenset())

    def test_english_restart_is_its_own_list(self):
        english = load_pack("en")["markers"]
        self.assertTrue(is_restart_marker("ok let me hold on a second", english))
        self.assertFalse(is_restart_marker("давай еще раз с начала", english))


if __name__ == "__main__":
    unittest.main()
