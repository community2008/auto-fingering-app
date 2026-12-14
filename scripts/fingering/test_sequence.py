"""Reference calculations for the partial-label objective and keyboard encoding."""

import itertools
import unittest

import torch
from sequence import (
    NOISE,
    encode,
    marginals,
    partial_loss,
    teacher_targets,
)


class Sequence(unittest.TestCase):
    def test_distillation_averages_relative_scores_and_removes_padding(self):
        # A constant added to every transition at one step does not affect
        # the CRF. The student should never learn this arbitrary offset.
        x = torch.arange(517.0).reshape(-1, 1).requires_grad_()
        a = torch.arange(25.0)
        targets = teacher_targets(x, [lambda t: t + a, lambda t: 3 * a - 4 * t])
        self.assertEqual(targets.shape, (517, 25))
        self.assertFalse(targets.requires_grad)
        self.assertTrue(torch.allclose(targets, 2 * (a - 12)))

    def test_neighbourhood_counts_real_notes_and_the_keys_still_held(self):
        x, _, _, _ = encode(
            {
                "notes": [[0, 4, 60], [1, 1, 64], [2, 1, 62]],
                "labels": [[1, 3, 2]],
                "hand": "RH",
                "sec": 0.25,
            }
        )
        # At D4, C4 still sounds, but E4 has ended. Both are one
        # white-key width away. Do not repeat C4 to fill the window.
        previous = x[-1, 64:78]
        self.assertAlmostEqual(previous[0], 0.2)
        self.assertAlmostEqual(previous[1], 0.2)
        self.assertAlmostEqual(previous[6], 0.25)
        self.assertAlmostEqual(previous[7], -2 / 14)
        self.assertFalse(x[-1, 78:92].any())
        self.assertAlmostEqual(x[-1, 92 + 4], 1)
        self.assertFalse(x[-1, 100:108].any())

    def test_short_phrases_use_each_observed_note_once(self):
        # Uniform transitions have the same marginal probability independently
        # of the position of the observed digit, even at an unpaired tail.
        for length in (1, 3, 5, 13):
            scores = torch.zeros(1, length, 25, dtype=torch.double, requires_grad=True)
            labels = torch.zeros(1, length, dtype=torch.long)
            labels[0, -1] = 3
            loss = partial_loss(scores, labels)
            expected = -torch.tensor((1 + 4 * NOISE) / 5, dtype=torch.double).log()
            self.assertAlmostEqual(loss.item(), expected.item())
            loss.backward()
            self.assertLess(scores.grad[0, -1, 2].item(), 0)
            self.assertTrue(torch.allclose(scores.grad[:, :-1], scores[:, :-1]))

    def test_partial_likelihood_matches_enumeration_including_unmarked_notes(self):
        u = torch.linspace(-2.0, 2.0, steps=100, dtype=torch.double).reshape(1, 4, 25)
        target = torch.tensor([[2, 0, 3, 0]])
        obs = NOISE
        paths = list(itertools.product(range(5), repeat=5))
        weights = torch.stack(
            [
                sum(
                    u[0, t, i * 5 + j]
                    for t, (i, j) in enumerate(itertools.pairwise(path))
                )
                for path in paths
            ]
        ).softmax(0)
        known = torch.tensor(
            [obs ** ((p[1] != 1) + (p[3] != 2)) for p in paths], dtype=torch.double
        )
        expected = -torch.log(weights @ known) / 2
        self.assertAlmostEqual(
            partial_loss(u, target).item(), expected.item(), places=6
        )
        self.assertEqual(partial_loss(u, target * 0).item(), 0)
        posterior = marginals(u[0].numpy())
        for i in range(4):
            for j in range(5):
                truth = weights[[p[i + 1] == j for p in paths]].sum().log().item()
                self.assertAlmostEqual(posterior[i, j], truth, places=6)

    def test_uses_keyboard_spacing_and_canonicalizes_the_left_hand(self):
        def features(pitches, hand):
            return encode(
                {
                    "notes": [[i, 1, p] for i, p in enumerate(pitches)],
                    "labels": [[1, 2, 3]],
                    "hand": hand,
                    "sec": 0.25,
                }
            )[0]

        right = features([64, 65, 66], "RH")
        left = features([60, 59, 58], "LH")
        self.assertEqual(right.shape, (3, 108))
        self.assertEqual(
            right[0, 36 + 16 + 2], 1
        )  # E to F, one nominal white-key width
        self.assertEqual(right[1, 36 + 16 + 1], 1)  # F to F sharp, half a width
        right[:, 3] = left[:, 3]
        self.assertTrue((right == left).all())


if __name__ == "__main__":
    unittest.main()
