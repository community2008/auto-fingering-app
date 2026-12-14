"""Synthetic score fragments, independent of the network and downloaded editions."""

import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from ranote import fingers, hands, read, split_for


def glyph(key, x, y):
    return f"""<g class="note" id="{key}"><g class="notehead">
    <use transform="translate({x}, {y}) scale(0.72, 0.72)"/></g></g>"""


def mark(digit, x, y):
    return f'<g class="fing"><text x="{x}" y="{y}"><tspan>{digit}</tspan></text></g>'


class ScoreData(unittest.TestCase):
    def test_a_damaged_download_points_back_to_the_score(self):
        with TemporaryDirectory() as folder:
            cache = Path(folder)
            (cache / "hanon-036.json").write_bytes(b"{}")
            (cache / "hanon-036.svg").write_bytes(b"<svg>")
            with self.assertRaisesRegex(ValueError, "hanon-036"):
                read(cache, "hanon-036")

    def test_whole_849_book_stays_out_even_on_multiples_of_nine(self):
        self.assertEqual(split_for("czerny-op849-009"), "test")
        self.assertEqual(split_for("czerny-op299-009"), "dev")
        self.assertEqual(split_for("hanon-036"), "dev")
        self.assertEqual(split_for("beyer-op101-010"), "train")
        with self.assertRaises(ValueError):
            split_for("../hanon-036")

    def test_teacher_staves_do_not_become_student_examples(self):
        # Some Beyer duets start with a left-hand solo over an accompaniment.
        data = {
            "notes": [
                {"id": "student", "p": 72, "q": 0, "d": 1, "s": 2},
                {"id": "teacher", "p": 60, "q": 0, "d": 1, "s": 3},
                {"id": "bass", "p": 48, "q": 0, "d": 1, "s": 4},
            ],
            "measures": [{"id": "m1", "q": 0}],
            "end": 1,
        }
        rh, lh = hands("duet", data, {"teacher": 1, "student": 4, "bass": 2})
        self.assertEqual(rh["notes"], [])
        self.assertEqual(lh["notes"], [[0, 96, 72]])
        self.assertEqual(lh["labels"], [[4]])

    def test_does_not_guess_which_key_of_a_chord_a_single_mark_goes_with(self):
        score = f"""<svg><g class="measure">
        <g class="staff">{glyph("up", 90, 500)}{glyph("ch1", 550, 480)}
        {glyph("ch2", 550, 650)}{glyph("other", 1020, 570)}</g>
        <g class="staff">{glyph("down", 90, 2300)}</g>
        {mark(4, 203, 100)}{mark(1, 203, 1800)}{mark(3, 663, 120)}
        {mark(2, 1105, 180)}{mark("1-2", 1133, 160)}</g></svg>"""
        self.assertEqual(fingers(score), {"up": 4, "down": 1})

    def test_complete_chords_require_an_ordered_bijection(self):
        def chord(key, lo, hi):
            return f"""<g class="measure"><g class="staff">
            {glyph(key + "high", 200, 800)}{glyph(key + "low", 200, 980)}
            </g>{mark(hi, 313, 105)}{mark(lo, 313, 510)}</g>"""

        score = (
            "<svg>"
            + chord("one", 1, 4)
            + chord("two", 1, 1)
            + chord("three", 5, 3)
            + "</svg>"
        )
        self.assertEqual(fingers(score), {"onehigh": 4, "onelow": 1})

    def test_duplicate_visits_do_not_inflate_the_label_count(self):
        notes = [
            {"id": "first", "p": 60, "q": 0, "d": 0.2492, "s": 1},
            {"id": "first", "p": 60, "q": 1, "d": 0.2492, "s": 1},
            {"id": "next", "p": 64, "q": 2, "d": 0.4987, "s": 1},
        ]
        data = {
            "notes": notes,
            "measures": [{"id": "a", "q": 0}, {"id": "a", "q": 1}, {"id": "b", "q": 2}],
            "end": 4,
        }
        rh, _ = hands("synthetic", data, {"first": 1})
        self.assertEqual(rh["labels"], [[1, 0]])
        self.assertEqual(rh["notes"], [[0, 24, 60], [96, 48, 64]])


if __name__ == "__main__":
    unittest.main()
