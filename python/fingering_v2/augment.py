"""Physically valid piano augmentations: exact D4 keyboard mirror (RH<->LH), octave shift, time reversal, tempo jitter, anchor dropout."""

from __future__ import annotations

import itertools
import random

import numpy as np


def mirror_keyboard(example: dict) -> dict | None:
    """
    Exact keyboard mirror symmetry around D4 (m' = 124 - m), swapping RH <-> LH.
    Preserves every black/white key relationship identically across hands.
    """
    notes = [[t, d, 124 - m] for t, d, m in example["notes"]]
    if any(m < 21 or m > 108 for _, _, m in notes):
        return None
    other = example.get("other_hand_notes")
    mirrored_other = None
    if other:
        cand = [[t, d, 124 - m] for t, d, m in other]
        if all(21 <= m <= 108 for _, _, m in cand):
            mirrored_other = cand
    return {
        **example,
        "hand": "LH" if example["hand"] == "RH" else "RH",
        "notes": notes,
        "other_hand_notes": mirrored_other,
    }


def shift_octave(example: dict, octaves: int) -> dict | None:
    """Shift whole piece by exact +-12*octaves when all notes remain in [21, 108]."""
    delta = 12 * octaves
    if delta == 0:
        return example
    notes = [[t, d, m + delta] for t, d, m in example["notes"]]
    if any(m < 21 or m > 108 for _, _, m in notes):
        return None
    other = example.get("other_hand_notes")
    shifted_other = None
    if other:
        cand = [[t, d, m + delta] for t, d, m in other]
        if all(21 <= m <= 108 for _, _, m in cand):
            shifted_other = cand
    return {**example, "notes": notes, "other_hand_notes": shifted_other}


def reverse_onset_groups(example: dict) -> dict:
    """Reverse onset groups together, clipping durations at the next reversed attack."""
    t0 = max(n[0] for n in example["notes"])
    other = example.get("other_hand_notes")
    common_t0 = max(t0, max(n[0] for n in other)) if other else t0

    times = sorted({common_t0 - n[0] for n in example["notes"]})
    limit = {a: b - a for a, b in itertools.pairwise(times)}
    ns = [[common_t0 - t, max(1, min(d, limit.get(common_t0 - t, d))), p] for t, d, p in example["notes"]]

    rev_other = None
    if other:
        otimes = sorted({common_t0 - n[0] for n in other})
        olimit = {a: b - a for a, b in itertools.pairwise(otimes)}
        rev_other = [
            [common_t0 - t, max(1, min(d, olimit.get(common_t0 - t, d))), p] for t, d, p in other
        ]
    return {**example, "notes": ns, "other_hand_notes": rev_other}


def augment_example(example: dict, rng: random.Random, drop_other_p: float = 0.25) -> dict:
    """Apply a random sequence of physically valid piano augmentations."""
    ex = example
    if ex.get("other_hand_notes") and rng.random() < drop_other_p:
        ex = {**ex, "other_hand_notes": None}
    if rng.random() < 0.5:
        mirrored = mirror_keyboard(ex)
        if mirrored is not None:
            ex = mirrored
    if rng.random() < 0.25:
        ex = reverse_onset_groups(ex)
    if rng.random() < 0.4:
        shift = rng.choice((-1, 1))
        shifted = shift_octave(ex, shift)
        if shifted is not None:
            ex = shifted
    tempo_scale = rng.uniform(0.65, 1.55)
    return {**ex, "sec": float(ex["sec"]) * tempo_scale}


def sample_anchors(y: np.ndarray, rng: random.Random, p_unanchored: float = 0.5) -> np.ndarray:
    """50% completely unanchored, 50% reveal 5%..35% of known labels as conditioning anchors."""
    anchors = np.zeros_like(y)
    if rng.random() < p_unanchored:
        return anchors
    labeled = np.flatnonzero(y > 0)
    if len(labeled) == 0:
        return anchors
    rate = rng.uniform(0.05, 0.35)
    k = max(1, int(round(len(labeled) * rate)))
    chosen = rng.sample(labeled.tolist(), min(k, len(labeled)))
    anchors[chosen] = y[chosen]
    return anchors
