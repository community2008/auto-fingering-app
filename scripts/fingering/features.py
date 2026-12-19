"""Training features shared by the TCN and sequence model. See src/prior/scoreFeatures.ts."""

import itertools

import numpy as np

SEQUENCE_INPUTS = 108


def neighbourhood(x, pos, time, duration):
    """Spatial context, overlapping keys and timing around each attack."""
    i = np.arange(len(pos))
    for side, direction in enumerate((-1, 1)):
        steps = i[:, None] + direction * np.arange(1, 6)
        valid = (steps >= 0) & (steps < len(i))
        indices = np.clip(steps, 0, len(i) - 1)
        delta = pos[indices] - pos[:, None]
        elapsed = np.abs(time[indices] - time[:, None])
        gaps = elapsed - duration[np.minimum(indices, i[:, None])]
        # Exclude simultaneous attacks (encoded as chords) and tolerate
        # millisecond rounding at the release of the earlier key.
        held = valid & (elapsed > 0.001) & (gaps < -0.001)
        extent = np.where(held, delta, 0)
        j = indices[:, 0]
        dt = elapsed[:, 0]
        difference = duration[j] - duration
        fields = [
            ((delta < 0) & valid).mean(1),
            ((delta > 0) & valid).mean(1),
            ((delta == 0) & valid).mean(1),
            np.minimum(np.abs(delta[:, 0]) / 14, 2),
            gaps[:, 0] > 0.001,
            gaps[:, 0] < -0.001,
            np.minimum(held.sum(1), 4) / 4,
            np.clip(extent.min(1) / 14, -1, 1),
            np.clip(extent.max(1) / 14, -1, 1),
            np.minimum(1, elapsed[:, -1] / 2),
            np.minimum(1, duration[j]),
            np.sign(difference) * (np.abs(difference) > 0.001),
            dt / (dt + duration),
            dt / (dt + duration[j]),
        ]
        start = 64 + side * 14
        x[:, start : start + 14] = np.stack(fields, 1) * valid[:, :1]
        # Smooth interval encoding complements the exact small intervals.
        # Distances are measured in half white keys, 14 per octave.
        centers = np.arange(-14, 15, 4)
        rbf = np.exp(-np.square((delta[:, :1] - centers) / 4))
        start = 92 + side * 8
        x[:, start : start + 8] = rbf * valid[:, :1]


def reverse(e):
    """Reverse onset groups together. Clip releases at the next reversed attack."""
    t0 = max(n[0] for n in e["notes"])
    times = sorted({t0 - n[0] for n in e["notes"]})
    limit = {a: b - a for a, b in itertools.pairwise(times)}
    ns = [[t0 - t, min(d, limit.get(t0 - t, d)), p] for t, d, p in e["notes"]]
    return {**e, "notes": ns}


def encode(ex, *, keyboard=False):
    """Order simultaneous attacks thumb to pinky in either hand."""
    hand = 1 if ex["hand"] == "RH" else -1
    data = np.array(ex["notes"])
    idx = np.lexsort((data[:, 2] * hand, data[:, 0]))
    notes = data[idx]
    n = len(notes)
    t = (notes[:, 0] - notes[0, 0]) * ex["sec"]
    p = notes[:, 2] * hand
    dur = np.maximum(0.1, notes[:, 1] * ex["sec"])
    black = np.isin(notes[:, 2] % 12, [1, 3, 6, 8, 10])
    width, radius, octave = (28, 9, 14) if keyboard else (22, 6, 12)
    x = np.zeros((len(t), SEQUENCE_INPUTS if keyboard else 52), np.float32)
    x[:, 0] = 1
    x[:, 1] = black
    x[:, 2] = np.minimum(1, dur)
    x[:, 3] = hand
    i = np.arange(n)
    first = np.searchsorted(t, t, "left")
    last = np.searchsorted(t, t, "right") - 1
    x[:, 4] = (i - first) / 4
    x[:, 5] = (last - i) / 4
    x[:, 6] = np.minimum(1, (p - p[first]) / 12)
    x[:, 7] = np.minimum(1, (p[last] - p) / 12)
    if keyboard:
        # Twice the nominal white-key coordinate. The thumb and pinky
        # directions agree across hands. Keep chord extents in semitones.
        midi = notes[:, 2]
        positions = np.array([0, 1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12])
        p = hand * (14 * (midi // 12) + positions[midi % 12])
        neighbourhood(x, p, notes[:, 0] * ex["sec"], dur)
    for offset, direction in ((8, -1), (8 + width, 1)):
        j = i + direction
        other = np.clip(j, 0, n - 1)
        dt = np.abs(t - t[other])
        delta = p[other] - p
        gap = dt - (dur[other] if direction < 0 else dur)
        sl = x[:, offset : offset + width]
        sl[:, 0] = j == other
        sl[:, 1] = np.minimum(1, dt)
        sl[:, 2] = (dt == 0) & (j == other)
        sl[:, 3] = np.clip(gap, -0.5, 0.5)
        sl[:, 4] = np.clip(delta / octave, -1, 1)
        sl[:, 5] = np.sign(delta)
        sl[:, 6] = black[other]
        sl[i, 7 + radius + np.clip(delta, -radius, radius)] = 1
        window = p[np.clip(i[:, None] + direction * np.arange(1, 6)[None, :], 0, n - 1)]
        sl[:, -2] = np.clip((np.min(window, 1) - p) / octave, -1, 1)
        sl[:, -1] = np.clip((np.max(window, 1) - p) / octave, -1, 1)
        sl[j != other] = 0
    y = np.array(ex["labels"][0])[idx]
    w = np.array(ex.get("weak", ex["labels"][0]))[idx]
    return x, y, w, idx


if __name__ == "__main__":
    # Numeric reference for check-features.mjs, in the original note order.
    import json
    import sys

    for item in json.load(sys.stdin):
        values, _, _, order = encode(item, keyboard=True)
        sys.stdout.buffer.write(values[order.argsort()].tobytes())
