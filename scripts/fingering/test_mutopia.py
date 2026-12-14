"""Exercise the pinned LilyPond reader without downloading any scores."""

import unittest

from data import join_score_tokens, merge_contacts, voices


class LilyPond(unittest.TestCase):
    def test_split_finger_lines_chords_and_tied_notes_are_aligned(self):
        music = r"""melody = \relative c' {
          c%Note
          4%Dauer
          -1%Finger
          d4-2 e4-3~ e4
          <c-1 e-3 g-5>2
        }"""
        notes = voices(join_score_tokens(music))["melody"]
        row = merge_contacts("exercise", "train", "RH", notes)
        self.assertEqual(row["labels"], [[1, 2, 3, 1, 3, 5]])
        self.assertEqual(
            row["notes"],
            [
                [0, 480, 60],
                [480, 480, 62],
                [960, 960, 64],
                [1920, 960, 60],
                [1920, 960, 64],
                [1920, 960, 67],
            ],
        )

    def test_unison_keeps_the_longer_duration_and_only_counts_one_digit(self):
        row = merge_contacts(
            "test",
            "dev",
            "LH",
            [
                [4, 1, 48, 0, False],
                [4, 3, 48, 4, False],
                [5, 1, 51, 0, False],
            ],
        )
        self.assertEqual(row["notes"], [[4, 3, 48], [5, 1, 51]])
        self.assertEqual(row["labels"], [[4, 0]])


if __name__ == "__main__":
    unittest.main()
