"""V2.8 vectorized, strictly D4-symmetric polyphonic & dual-hand features (F_DIM = 240)."""

from __future__ import annotations

import numpy as np

F_DIM = 240

BLACK_SEMITONES = np.array([0, 1, 0, 1, 0, 0, 1, 0, 1, 0, 1, 0], dtype=np.float32)
# Exact half-white-key scale around D4 = 62 -> pos = 72.0 (invariant difference under m' = 124 - m)
SEMITONE_POS = np.array([0, 1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12], dtype=np.float32)
SEMITONE_POS_INT = np.array([0, 1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12], dtype=np.int64)
D4_POS = 14.0 * 5.0 + 2.0  # 72.0
RBF_CENTERS = np.arange(-14, 15, 4, dtype=np.float32)  # 8 centers: -14, -10, ..., +14


def midi_to_pos(midi: np.ndarray) -> np.ndarray:
    return 14.0 * (midi // 12) + SEMITONE_POS[midi % 12]


def to_hand_frame_pos(midi: np.ndarray, hand_sign: int) -> np.ndarray:
    return hand_sign * (midi_to_pos(midi) - D4_POS)


def encode_sequence(
    example: dict,
    anchors: np.ndarray | None = None,
    domain: float | None = None,
) -> dict[str, np.ndarray]:
    """
    Vectorized, strictly D4-symmetric encoding of one hand sequence (F_DIM = 240).
      - 0..107: Exact v1 keyboard representation (108 dims), preserving -9..+9 one-hot deltas,
                8-center Gaussian RBFs, tempo-invariant duration ratios, and 5-note neighborhoods.
      - 108..139: Step +-2 relative deltas, timing ratios, held overlap, & 8-center RBFs (32 dims).
      - 140..151: Long-range pitch envelopes +-12, +-24 notes (12 dims).
      - 152..157: Vectorized chord size, rank fraction, span, and outer/inner indicator (6 dims).
      - 158..165: Dual-hand simultaneous overlap & crossing context (8 dims).
      - 166..174: Contour turning points, monotonic phrasing runs & turn distances (9 dims).
      - 175: Domain indicator (1.0 = performance, 0.0 = engraved score).
      - 176..191: Repeated-note run, scale/arpeggio run & Alberti periodicity geometry (16 dims).
      - 192..216: Exact D4 pitch-class topography, register, semitone deltas & local terrain (25 dims).
      - 217..239: Slice chord envelopes, voice-aligned neighbors & held polyphony span (23 dims).
    Notice: `anchors` parameter is accepted for schema symmetry and returned in metadata (`anc`),
    never leaked as distorted input channels (exact CRF conditioning handles anchors natively).
    """
    hand = example["hand"]
    hand_sign = 1 if hand == "RH" else -1
    sec = float(example["sec"])
    data = np.asarray(example["notes"], dtype=np.float64)
    n = len(data)
    if n == 0:
        raise ValueError(f"Empty notes in {example.get('name')}")

    # Order strictly by (onset_tick, thumb->pinky)
    order = np.lexsort((data[:, 2] * hand_sign, data[:, 0]))
    notes = data[order]
    ticks = notes[:, 0].astype(np.int64)
    dur_ticks = np.maximum(1, notes[:, 1].astype(np.int64))
    end_ticks = ticks + dur_ticks
    midis = notes[:, 2].astype(np.int64)

    raw_t = notes[:, 0].astype(np.float64) * sec
    t = (raw_t - raw_t[0]).astype(np.float64)
    dur_v1 = np.maximum(0.1, notes[:, 1].astype(np.float64) * sec)
    t_sec = t.astype(np.float32)
    dur_sec = np.maximum(0.05, dur_ticks.astype(np.float32) * np.float32(sec))

    black = BLACK_SEMITONES[midis % 12]
    p_semi = notes[:, 2] * hand_sign
    p_wk_int = hand_sign * (14 * (midis // 12) + SEMITONE_POS_INT[midis % 12])
    pos = to_hand_frame_pos(midis, hand_sign).astype(np.float32)

    raw_labels = example.get("labels", [[0] * n])[0]
    y = np.asarray(raw_labels, dtype=np.int64)[order]

    domain_val = (1.0 if example.get("domain") == "performance" else 0.0) if domain is None else float(domain)

    x = np.zeros((n, F_DIM), dtype=np.float32)
    idx = np.arange(n)

    # =========================================================================
    # Part 1 (0..107): Exact v1 108-dim keyboard representation (fully vectorized)
    # =========================================================================
    x[:, 0] = 1.0
    x[:, 1] = black
    x[:, 2] = np.minimum(1.0, dur_v1).astype(np.float32)
    x[:, 3] = float(hand_sign)

    first = np.searchsorted(t, t, "left")
    last = np.searchsorted(t, t, "right") - 1
    x[:, 4] = ((idx - first) / 4.0).astype(np.float32)
    x[:, 5] = ((last - idx) / 4.0).astype(np.float32)
    x[:, 6] = np.minimum(1.0, (p_semi - p_semi[first]) / 12.0).astype(np.float32)
    x[:, 7] = np.minimum(1.0, (p_semi[last] - p_semi) / 12.0).astype(np.float32)

    # Prev/next 1-step slices (width=28, radius=9, octave=14)
    radius = 9
    for offset, direction in ((8, -1), (36, 1)):
        j = idx + direction
        other = np.clip(j, 0, n - 1)
        valid_step = j == other
        dt = np.abs(t - t[other])
        delta = p_wk_int[other] - p_wk_int
        gap = dt - (dur_v1[other] if direction < 0 else dur_v1)
        sl = np.zeros((n, 28), dtype=np.float32)
        sl[:, 0] = valid_step.astype(np.float32)
        sl[:, 1] = np.minimum(1.0, dt).astype(np.float32)
        sl[:, 2] = ((dt == 0) & valid_step).astype(np.float32)
        sl[:, 3] = np.clip(gap, -0.5, 0.5).astype(np.float32)
        sl[:, 4] = np.clip(delta / 14.0, -1.0, 1.0).astype(np.float32)
        sl[:, 5] = np.sign(delta).astype(np.float32)
        sl[:, 6] = black[other]
        sl[idx, 7 + radius + np.clip(delta, -radius, radius)] = 1.0
        window = p_wk_int[np.clip(idx[:, None] + direction * np.arange(1, 6)[None, :], 0, n - 1)]
        sl[:, -2] = np.clip((np.min(window, 1) - p_wk_int) / 14.0, -1.0, 1.0).astype(np.float32)
        sl[:, -1] = np.clip((np.max(window, 1) - p_wk_int) / 14.0, -1.0, 1.0).astype(np.float32)
        sl[~valid_step] = 0.0
        x[:, offset : offset + 28] = sl

    # Neighbourhood 14 + 8 RBF dims per side (64..107)
    p_wk_f = p_wk_int.astype(np.float64)
    for side, direction in enumerate((-1, 1)):
        steps = idx[:, None] + direction * np.arange(1, 6)
        valid = (steps >= 0) & (steps < n)
        indices = np.clip(steps, 0, n - 1)
        delta = p_wk_f[indices] - p_wk_f[:, None]
        elapsed = np.abs(raw_t[indices] - raw_t[:, None])
        gaps = elapsed - dur_v1[np.minimum(indices, idx[:, None])]
        held = valid & (elapsed > 0.001) & (gaps < -0.001)
        extent = np.where(held, delta, 0.0)
        j0 = indices[:, 0]
        dt0 = elapsed[:, 0]
        difference = dur_v1[j0] - dur_v1
        fields = [
            ((delta < 0) & valid).mean(1),
            ((delta > 0) & valid).mean(1),
            ((delta == 0) & valid).mean(1),
            np.minimum(np.abs(delta[:, 0]) / 14.0, 2.0),
            (gaps[:, 0] > 0.001).astype(np.float64),
            (gaps[:, 0] < -0.001).astype(np.float64),
            np.minimum(held.sum(1), 4) / 4.0,
            np.clip(extent.min(1) / 14.0, -1.0, 1.0),
            np.clip(extent.max(1) / 14.0, -1.0, 1.0),
            np.minimum(1.0, elapsed[:, -1] / 2.0),
            np.minimum(1.0, dur_v1[j0]),
            np.sign(difference) * (np.abs(difference) > 0.001),
            dt0 / (dt0 + dur_v1),
            dt0 / (dt0 + dur_v1[j0]),
        ]
        start = 64 + side * 14
        x[:, start : start + 14] = (np.stack(fields, 1) * valid[:, :1]).astype(np.float32)
        rbf = np.exp(-np.square((delta[:, :1].astype(np.float32) - RBF_CENTERS[None, :]) / 4.0))
        start_r = 92 + side * 8
        x[:, start_r : start_r + 8] = (rbf * valid[:, :1]).astype(np.float32)

    # =========================================================================
    # Part 2 (108..139): Step +-2 deltas, timing ratios, held overlap & RBFs (32 dims)
    # =========================================================================
    for side, step_d in enumerate((-2, 2)):
        j_raw = idx + step_d
        valid2 = (j_raw >= 0) & (j_raw < n)
        j2 = np.clip(j_raw, 0, n - 1)
        vf = valid2.astype(np.float32)
        d2 = (pos[j2] - pos)
        el2 = np.abs(t_sec[j2] - t_sec)
        earlier = np.minimum(idx, j2)
        later = np.maximum(idx, j2)
        gap2 = el2 - dur_sec[earlier]
        held2 = valid2 & (ticks[later] > ticks[earlier]) & (end_ticks[earlier] > ticks[later])
        b = 108 + side * 16
        x[:, b + 0] = vf
        x[:, b + 1] = np.clip(d2 / 14.0, -2.0, 2.0) * vf
        x[:, b + 2] = np.minimum(np.abs(d2) / 14.0, 2.0) * vf
        x[:, b + 3] = black[j2] * vf
        x[:, b + 4] = ((ticks[j2] == ticks) & valid2).astype(np.float32)
        x[:, b + 5] = (el2 / np.maximum(1e-4, el2 + dur_sec)) * vf
        x[:, b + 6] = np.clip(gap2, -0.5, 0.5) * vf
        x[:, b + 7] = held2.astype(np.float32)
        rbf2 = np.exp(-np.square((d2[:, None] - RBF_CENTERS[None, :]) / 4.0))
        x[:, b + 8 : b + 16] = rbf2 * vf[:, None]

    # =========================================================================
    # Part 3 (140..151): Longer-range pitch envelopes +-12, +-24 (12 dims)
    # =========================================================================
    col = 140
    for direction in (-1, 1):
        for win in (12, 24):
            mat = idx[:, None] + direction * np.arange(1, win + 1)[None, :]
            val_w = (mat >= 0) & (mat < n)
            clip_w = np.clip(mat, 0, n - 1)
            dl = pos[clip_w] - pos[:, None]
            has_w = val_w.any(1)
            x[:, col + 0] = np.where(has_w, np.where(val_w, dl, 1e6).min(1) / 14.0, 0.0)
            x[:, col + 1] = np.where(has_w, np.where(val_w, dl, -1e6).max(1) / 14.0, 0.0)
            x[:, col + 2] = np.where(
                has_w, np.where(val_w, dl, 0.0).sum(1) / np.maximum(1, val_w.sum(1)) / 14.0, 0.0
            )
            col += 3

    # =========================================================================
    # Part 4 (152..157): Vectorized chord structure (6 dims)
    # =========================================================================
    _, slice_starts = np.unique(ticks, return_index=True)
    slice_ends = np.append(slice_starts[1:], n)
    slice_counts = slice_ends - slice_starts
    slice_ids = np.repeat(np.arange(len(slice_starts), dtype=np.int64), slice_counts)
    sl_k = slice_counts[slice_ids]
    sl_first = slice_starts[slice_ids]
    sl_last = (slice_ends - 1)[slice_ids]
    span_p = np.maximum(1e-3, pos[sl_last] - pos[sl_first])
    x[:, 152] = np.minimum(sl_k, 6) / 6.0
    x[:, 153] = (sl_k >= 2).astype(np.float32)
    x[:, 154] = (sl_k >= 3).astype(np.float32)
    x[:, 155] = np.where(sl_k >= 2, (pos - pos[sl_first]) / span_p, 0.0)
    x[:, 156] = np.where(sl_k >= 2, (pos[sl_last] - pos[sl_first]) / 14.0, 0.0)
    x[:, 157] = ((sl_k >= 2) & (idx == sl_first)).astype(np.float32) - ((sl_k >= 2) & (idx == sl_last)).astype(np.float32)

    # =========================================================================
    # Part 5 (158..165): Dual-hand simultaneous overlap & crossing context (8 dims)
    # =========================================================================
    other_notes = example.get("other_hand_notes")
    if other_notes:
        o_arr = np.asarray(other_notes, dtype=np.float64)
        if len(o_arr) > 0:
            o_t0 = (o_arr[:, 0] - ticks[0]) * sec - 0.08
            o_t1 = (o_arr[:, 0] + np.maximum(1.0, o_arr[:, 1]) - ticks[0]) * sec + 0.08
            o_pos = to_hand_frame_pos(o_arr[:, 2].astype(np.int64), hand_sign).astype(np.float32)
            o_ord = np.argsort(o_t0)
            o_t0, o_t1, o_pos = o_t0[o_ord], o_t1[o_ord], o_pos[o_ord]
            cursor = 0
            active_other: list[tuple[float, float]] = []
            m_o = len(o_t0)
            for st, en in zip(slice_starts, slice_ends):
                st_s = float(t_sec[st])
                en_s = float((end_ticks[st:en].max() - ticks[0]) * sec)
                while cursor < m_o and o_t0[cursor] <= en_s:
                    if o_t1[cursor] >= st_s:
                        active_other.append((float(o_t1[cursor]), float(o_pos[cursor])))
                    cursor += 1
                active_other = [(et, p_) for et, p_ in active_other if et >= st_s]
                if not active_other:
                    continue
                ap = np.array([p_ for _, p_ in active_other], dtype=np.float32)
                o_min = float(ap.min())
                o_max = float(ap.max())
                o_ctr = 0.5 * (o_min + o_max)
                cnt = min(len(ap), 4) / 4.0
                pg = pos[st:en]
                x[st:en, 158] = 1.0
                x[st:en, 159] = np.clip((o_min - pg) / 28.0, -2.0, 2.0)
                x[st:en, 160] = np.clip((o_max - pg) / 28.0, -2.0, 2.0)
                x[st:en, 161] = np.clip((o_ctr - pg) / 28.0, -2.0, 2.0)
                x[st:en, 162] = np.minimum(2.0, np.abs(ap[None, :] - pg[:, None]).min(1) / 14.0)
                x[st:en, 163] = ((o_min - 4.0 <= pg) & (pg <= o_max + 4.0)).astype(np.float32)
                x[st:en, 164] = (o_ctr > pg + 2.0).astype(np.float32)
                x[st:en, 165] = cnt

    # =========================================================================
    # Part 6 (166..174): Vectorized contour turning points & monotonic runs (9 dims)
    # =========================================================================
    nsl = len(slice_starts)
    slice_pos = np.add.reduceat(pos, slice_starts) / slice_counts.astype(np.float32)
    slice_t0 = t_sec[slice_starts]
    slice_end = np.maximum.reduceat(t_sec + dur_sec, slice_starts)
    dp_s = np.zeros(nsl, dtype=np.float32)
    dn_s = np.zeros(nsl, dtype=np.float32)
    gap_sp = np.zeros(nsl, dtype=np.float32)
    gap_sn = np.zeros(nsl, dtype=np.float32)
    if nsl > 1:
        diff_p = np.diff(slice_pos)
        dp_s[1:] = diff_p
        dn_s[:-1] = diff_p
        diff_g = slice_t0[1:] - slice_end[:-1]
        gap_sp[1:] = diff_g
        gap_sn[:-1] = diff_g

    eps_pos = 0.1
    peak_s = (dp_s > eps_pos) & (dn_s < -eps_pos)
    valley_s = (dp_s < -eps_pos) & (dn_s > eps_pos)
    mono_up_s = (dp_s > eps_pos) & (dn_s > eps_pos)
    mono_dn_s = (dp_s < -eps_pos) & (dn_s < -eps_pos)
    rep_s = (np.abs(dp_s) <= eps_pos) & (np.arange(nsl) > 0)

    is_turn = peak_s | valley_s | (gap_sp >= 0.5) | (gap_sn >= 0.5)
    is_turn[0] = True
    is_turn[-1] = True
    turns = np.flatnonzero(is_turn)
    s_arr = np.arange(nsl)
    pt_pos = np.maximum(0, np.searchsorted(turns, s_arr, side="left") - 1)
    prev_turn = turns[pt_pos]
    prev_turn[0] = 0
    nt_pos = np.minimum(len(turns) - 1, np.searchsorted(turns, s_arr, side="right"))
    next_turn = turns[nt_pos]

    x[:, 166] = peak_s.astype(np.float32)[slice_ids]
    x[:, 167] = valley_s.astype(np.float32)[slice_ids]
    x[:, 168] = mono_up_s.astype(np.float32)[slice_ids]
    x[:, 169] = mono_dn_s.astype(np.float32)[slice_ids]
    x[:, 170] = rep_s.astype(np.float32)[slice_ids]
    x[:, 171] = np.minimum(1.0, (s_arr - prev_turn) / 16.0).astype(np.float32)[slice_ids]
    x[:, 172] = np.minimum(1.0, (next_turn - s_arr) / 16.0).astype(np.float32)[slice_ids]
    x[:, 173] = np.clip((slice_pos - slice_pos[prev_turn]) / 14.0, -2.0, 2.0).astype(np.float32)[slice_ids]
    x[:, 174] = np.clip((slice_pos[next_turn] - slice_pos) / 14.0, -2.0, 2.0).astype(np.float32)[slice_ids]

    # =========================================================================
    # Part 7 (175): Domain flag
    # =========================================================================
    x[:, 175] = domain_val

    # =========================================================================
    # Part 8 (176..191): Strictly D4-symmetric run, scale/arpeggio & periodicity geometry
    # =========================================================================
    p8 = np.zeros((nsl, 16), dtype=np.float32)

    # 8a (176..181): Repeated-note run geometry
    r0 = 0
    while r0 < nsl:
        r1 = r0 + 1
        while (
            r1 < nsl
            and abs(float(slice_pos[r1] - slice_pos[r1 - 1])) <= 0.1
            and float(slice_t0[r1] - slice_t0[r1 - 1]) <= 1.2
        ):
            r1 += 1
        run_len = r1 - r0
        if run_len >= 2:
            for s in range(r0, r1):
                p8[s, 0] = min(run_len, 6) / 6.0
                p8[s, 1] = min(s - r0, 5) / 5.0
                p8[s, 2] = min(r1 - 1 - s, 5) / 5.0
                if r0 > 0:
                    p8[s, 3] = float(np.clip((slice_pos[s] - slice_pos[r0 - 1]) / 14.0, -2.0, 2.0))
                if r1 < nsl:
                    p8[s, 4] = float(np.clip((slice_pos[r1] - slice_pos[s]) / 14.0, -2.0, 2.0))
                fast_adj = (s > r0 and float(slice_t0[s] - slice_t0[s - 1]) <= 0.35) or (
                    s + 1 < r1 and float(slice_t0[s + 1] - slice_t0[s]) <= 0.35
                )
                p8[s, 5] = 1.0 if fast_adj else 0.0
        r0 = r1

    # 8b (182..186): Stepwise scale-run and arpeggio-run geometry
    def _encode_directional_runs(min_step: float, max_step: float, col_len: int, col_pos: int | None, col_rem: int) -> None:
        s0 = 0
        while s0 < nsl - 1:
            d0 = float(slice_pos[s0 + 1] - slice_pos[s0])
            if float(gap_sp[s0 + 1]) < 0.5 and min_step <= abs(d0) <= max_step:
                sgn = 1.0 if d0 > 0.0 else -1.0
                s1 = s0 + 2
                while s1 < nsl:
                    ds = float(slice_pos[s1] - slice_pos[s1 - 1])
                    if float(gap_sp[s1]) < 0.5 and min_step <= abs(ds) <= max_step and ds * sgn > 0.0:
                        s1 += 1
                    else:
                        break
                rlen = s1 - s0
                if rlen >= 3:
                    denom = 12.0 if col_len == 6 else 8.0
                    max_l = 12 if col_len == 6 else 8
                    max_off = 11 if col_len == 6 else 7
                    l_val = min(rlen, max_l) / denom
                    for s in range(s0, s1):
                        if l_val > p8[s, col_len]:
                            p8[s, col_len] = l_val
                            if col_pos is not None:
                                p8[s, col_pos] = min(s - s0, max_off) / denom
                            p8[s, col_rem] = min(s1 - 1 - s, max_off) / denom
                s0 = max(s0 + 1, s1 - 1)
            else:
                s0 += 1

    _encode_directional_runs(0.5, 2.5, 6, 7, 8)   # cols 182..184: stepwise scale runs
    _encode_directional_runs(2.5001, 6.5, 9, None, 10)  # cols 185..186: arpeggio runs

    # 8c (187..191): Alberti / ostinato / broken-octave local periodicity
    for s in range(nsl):
        eq_prev2 = s >= 2 and abs(float(slice_pos[s] - slice_pos[s - 2])) <= 0.1 and abs(float(slice_pos[s] - slice_pos[s - 1])) > 0.5
        eq_next2 = s + 2 < nsl and abs(float(slice_pos[s] - slice_pos[s + 2])) <= 0.1 and abs(float(slice_pos[s + 1] - slice_pos[s])) > 0.5
        eq_prev3 = s >= 3 and abs(float(slice_pos[s] - slice_pos[s - 3])) <= 0.1 and abs(float(slice_pos[s] - slice_pos[s - 1])) > 0.5
        eq_prev4 = s >= 4 and abs(float(slice_pos[s] - slice_pos[s - 4])) <= 0.1 and abs(float(slice_pos[s] - slice_pos[s - 1])) > 0.5
        if eq_prev2:
            p8[s, 11] = 1.0
        if eq_next2:
            p8[s, 12] = 1.0
        if eq_prev3:
            p8[s, 13] = 1.0
        if eq_prev4:
            p8[s, 14] = 1.0
        if (eq_prev2 or eq_next2) and (abs(float(dp_s[s])) >= 10.0 or abs(float(dn_s[s])) >= 10.0):
            p8[s, 15] = 1.0

    x[:, 176:192] = p8[slice_ids]

    # Voice-aligned inter-slice pairs (u -> v) and intra-chord pairs for TS solver & aux pair head
    voice_u: list[int] = []
    voice_v: list[int] = []
    for s_idx in range(nsl - 1):
        st0, en0 = int(slice_starts[s_idx]), int(slice_ends[s_idx])
        st1, en1 = int(slice_starts[s_idx + 1]), int(slice_ends[s_idx + 1])
        k0, k1 = en0 - st0, en1 - st1
        if k0 == 1 and k1 == 1:
            voice_u.append(st0)
            voice_v.append(st1)
            continue
        both_chords = k0 >= 2 and k1 >= 2
        m0_min, m0_max = int(midis[st0:en0].min()), int(midis[st0:en0].max())
        m1_min, m1_max = int(midis[st1:en1].min()), int(midis[st1:en1].max())
        disjoint = both_chords and (m1_max <= m0_min or m1_min >= m0_max)
        for j in range(k1):
            if both_chords and k0 == k1:
                best_i = j
            elif disjoint:
                best_i = round(j * (k0 - 1) / max(1, k1 - 1))
            else:
                best_i = int(np.argmin(np.abs(midis[st0:en0] - midis[st1 + j])))
            voice_u.append(st0 + best_i)
            voice_v.append(st1 + j)

    intra_u: list[int] = []
    intra_v: list[int] = []
    for st, en in zip(slice_starts, slice_ends):
        if en - st >= 2:
            for a in range(int(st), int(en)):
                for b in range(a + 1, int(en)):
                    intra_u.append(a)
                    intra_v.append(b)

    # =========================================================================
    # Part 9 (192..216): D4 pitch-class topography, register & semitone terrain (25 dims)
    # =========================================================================
    d4_pc = ((midis - 62) * hand_sign) % 12
    x[idx, 192 + d4_pc] = 1.0
    x[:, 204] = np.clip(pos / 42.0, -2.0, 2.0).astype(np.float32)

    for c_off, step_k in enumerate((-2, -1, 1, 2)):
        j_k = idx + step_k
        val_k = (j_k >= 0) & (j_k < n)
        jk_c = np.clip(j_k, 0, n - 1)
        x[:, 205 + c_off] = np.where(
            val_k, np.clip((p_semi[jk_c] - p_semi) / 12.0, -2.0, 2.0), 0.0
        ).astype(np.float32)

    j_p1 = np.clip(idx - 1, 0, n - 1)
    val_p1 = idx > 0
    j_n1 = np.clip(idx + 1, 0, n - 1)
    val_n1 = (idx + 1) < n
    is_semi_p1 = (val_p1 & (np.abs(p_semi[j_p1] - p_semi) == 1)).astype(np.float32)
    is_semi_n1 = (val_n1 & (np.abs(p_semi[j_n1] - p_semi) == 1)).astype(np.float32)
    x[:, 209] = is_semi_p1
    x[:, 210] = is_semi_n1
    x[:, 211] = (
        val_p1 & (np.abs(p_wk_int[j_p1] - p_wk_int) == 2) & (np.abs(p_semi[j_p1] - p_semi) == 2)
    ).astype(np.float32)
    x[:, 212] = (
        val_n1 & (np.abs(p_wk_int[j_n1] - p_wk_int) == 2) & (np.abs(p_semi[j_n1] - p_semi) == 2)
    ).astype(np.float32)

    win_b = idx[:, None] - np.arange(1, 9)[None, :]
    val_b = (win_b >= 0) & (win_b < n)
    clip_b = np.clip(win_b, 0, n - 1)
    cnt_b = np.maximum(1, val_b.sum(1)).astype(np.float32)
    x[:, 213] = (np.where(val_b, black[clip_b], 0.0).sum(1) / cnt_b).astype(np.float32)
    x[:, 215] = (np.where(val_b, is_semi_p1[clip_b], 0.0).sum(1) / cnt_b).astype(np.float32)

    win_f = idx[:, None] + np.arange(1, 9)[None, :]
    val_f = (win_f >= 0) & (win_f < n)
    clip_f = np.clip(win_f, 0, n - 1)
    cnt_f = np.maximum(1, val_f.sum(1)).astype(np.float32)
    x[:, 214] = (np.where(val_f, black[clip_f], 0.0).sum(1) / cnt_f).astype(np.float32)
    x[:, 216] = (np.where(val_f, is_semi_n1[clip_f], 0.0).sum(1) / cnt_f).astype(np.float32)

    # =========================================================================
    # Part 10 (217..239): Slice envelopes, voice-aligned neighbors & held span (23 dims)
    # =========================================================================
    sl_min_pos = np.minimum.reduceat(pos, slice_starts)
    sl_max_pos = np.maximum.reduceat(pos, slice_starts)

    sp = np.maximum(0, slice_ids - 1)
    has_p = (slice_ids > 0).astype(np.float32)
    x[:, 217] = has_p
    x[:, 218] = np.clip((sl_min_pos[sp] - pos) / 14.0, -2.0, 2.0) * has_p
    x[:, 219] = np.clip((sl_max_pos[sp] - pos) / 14.0, -2.0, 2.0) * has_p
    x[:, 220] = np.clip((slice_pos[sp] - pos) / 14.0, -2.0, 2.0) * has_p
    x[:, 221] = (np.minimum(slice_counts[sp], 6) / 6.0).astype(np.float32) * has_p
    x[:, 222] = np.minimum(1.0, np.maximum(0.0, t_sec - slice_t0[sp])).astype(np.float32) * has_p

    sn = np.minimum(nsl - 1, slice_ids + 1)
    has_n = (slice_ids + 1 < nsl).astype(np.float32)
    x[:, 223] = has_n
    x[:, 224] = np.clip((sl_min_pos[sn] - pos) / 14.0, -2.0, 2.0) * has_n
    x[:, 225] = np.clip((sl_max_pos[sn] - pos) / 14.0, -2.0, 2.0) * has_n
    x[:, 226] = np.clip((slice_pos[sn] - pos) / 14.0, -2.0, 2.0) * has_n
    x[:, 227] = (np.minimum(slice_counts[sn], 6) / 6.0).astype(np.float32) * has_n
    x[:, 228] = np.minimum(1.0, np.maximum(0.0, slice_t0[sn] - t_sec)).astype(np.float32) * has_n

    vprev = np.full(n, -1, dtype=np.int64)
    vnext = np.full(n, -1, dtype=np.int64)
    vnext_dist = np.full(n, np.inf, dtype=np.float64)
    for u, v in zip(voice_u, voice_v):
        vprev[v] = u
        dist = abs(float(pos[v] - pos[u]))
        if dist < vnext_dist[u] - 1e-6 or (abs(dist - vnext_dist[u]) <= 1e-6 and (vnext[u] < 0 or v < vnext[u])):
            vnext_dist[u] = dist
            vnext[u] = v

    has_vp = (vprev >= 0).astype(np.float32)
    vp = np.maximum(0, vprev)
    x[:, 229] = has_vp
    x[:, 230] = np.clip((pos[vp] - pos) / 14.0, -2.0, 2.0) * has_vp
    x[:, 231] = np.clip((p_semi[vp] - p_semi) / 12.0, -2.0, 2.0).astype(np.float32) * has_vp
    x[:, 232] = black[vp] * has_vp

    has_vn = (vnext >= 0).astype(np.float32)
    vn = np.maximum(0, vnext)
    x[:, 233] = has_vn
    x[:, 234] = np.clip((pos[vn] - pos) / 14.0, -2.0, 2.0) * has_vn
    x[:, 235] = np.clip((p_semi[vn] - p_semi) / 12.0, -2.0, 2.0).astype(np.float32) * has_vn
    x[:, 236] = black[vn] * has_vn

    active_held: list[tuple[int, float]] = []
    for st, en in zip(slice_starts, slice_ends):
        st_tick = int(ticks[st])
        active_held = [(et, p_h) for et, p_h in active_held if et > st_tick]
        if active_held:
            ah_pos = np.array([p_h for _, p_h in active_held], dtype=np.float32)
            x[st:en, 237] = min(len(active_held), 4) / 4.0
            x[st:en, 238] = np.clip((float(ah_pos.min()) - pos[st:en]) / 14.0, -2.0, 2.0)
            x[st:en, 239] = np.clip((float(ah_pos.max()) - pos[st:en]) / 14.0, -2.0, 2.0)
        for k_idx in range(int(st), int(en)):
            active_held.append((int(end_ticks[k_idx]), float(pos[k_idx])))

    return {
        "x": x,
        "y": y,
        "order": order.astype(np.int64),
        "slice_ids": slice_ids,
        "slice_starts": slice_starts.astype(np.int64),
        "slice_ends": slice_ends.astype(np.int64),
        "hand_sign": np.int64(hand_sign),
        "pos": pos,
        "t_sec": t_sec,
        "dur_sec": dur_sec,
        "midis": midis,
        "voice_u": np.asarray(voice_u, dtype=np.int64),
        "voice_v": np.asarray(voice_v, dtype=np.int64),
        "intra_u": np.asarray(intra_u, dtype=np.int64),
        "intra_v": np.asarray(intra_v, dtype=np.int64),
    }
