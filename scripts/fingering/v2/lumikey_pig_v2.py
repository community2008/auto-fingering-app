"""Download and reconstruct sequence-level open-source .npz datasets from lumikey/piano-fingering-model."""

from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

import numpy as np

V1_DIR = Path(__file__).resolve().parents[1]
if str(V1_DIR) not in sys.path:
    sys.path.insert(0, str(V1_DIR))

from common import validate_sequence  # noqa: E402

BLACK_PCS = {1, 4, 6, 9, 11}
BASE_URL = "https://raw.githubusercontent.com/lumikey/piano-fingering-model/main/data"

SPECS = [
    ("pig_fingering_data_left.npz", "LH", "pig_v2", 0),
    ("pig_fingering_data_right.npz", "RH", "pig_v2", 0),
    ("fingering_data_left.npz", "LH", "lumikey_base_v2", 1),
    ("fingering_data_right.npz", "RH", "lumikey_base_v2", 1),
    ("scale_fingering_data_left.npz", "LH", "lumikey_scale_v2", 1),
    ("scale_fingering_data_right.npz", "RH", "lumikey_scale_v2", 1),
]


def download_lumikey_npz(raw_dir: Path) -> Path:
    dest_dir = raw_dir / "lumikey"
    dest_dir.mkdir(parents=True, exist_ok=True)
    for fn, _, _, _ in SPECS:
        p = dest_dir / fn
        if p.exists() and p.stat().st_size > 1000:
            continue
        url = f"{BASE_URL}/{fn}"
        print(f"[lumikey_pig] Downloading {url} -> {p}", flush=True)
        subprocess.run(["curl", "-fsSL", "--retry", "3", "-o", str(p), url], check=True)
    return dest_dir


def _reconstruct_55_sequences(
    X: np.ndarray,
    Y: np.ndarray,
    hand: str,
    source: str,
    tier: int,
    stem: str,
    min_len: int = 8,
) -> tuple[list[dict], dict[str, float]]:
    """Reconstruct contiguous hand sequences from 55-feature / 5-slot chord Lumikey .npz tensors."""
    n = len(X)
    if n == 0:
        return [], {"npz_notes": 0, "segments": 0, "kept_notes": 0, "black_match": 1.0}

    starts = [0]
    for i in range(1, n):
        is_reset = bool(
            np.allclose(X[i, :5], -1.0, atol=1e-4)
            and np.allclose(X[i, 5:10], 1.0, atol=1e-4)
        )
        if is_reset:
            starts.append(i)
            continue
        cur0 = float(X[i, 15])
        next0 = float(X[i - 1, 25])
        dt_val = float(X[i - 1, 35])
        continuous = (
            cur0 > -0.5
            and next0 > -0.5
            and dt_val >= -1e-4
            and abs(round(cur0 * 87.0) - round(next0 * 87.0)) == 0
        )
        if not continuous:
            starts.append(i)
    starts.append(n)

    rows: list[dict] = []
    tot_notes = 0
    black_hits = 0
    skipped_short = 0

    for seg_id, (st, en) in enumerate(zip(starts, starts[1:])):
        notes: list[list[int]] = []
        labels_1: list[int] = []
        tick = 0
        for r_idx in range(st, en):
            dt_ms = max(0, int(round(float(X[r_idx, 35]) * 10000.0))) if r_idx + 1 < en else 0
            slot_entries = []
            for k in range(5):
                m_norm = float(X[r_idx, 15 + k])
                yk = int(Y[r_idx, k])
                if m_norm < -0.5 or yk < 0 or yk > 4:
                    continue
                midi = int(round(m_norm * 87.0)) + 21
                if not (21 <= midi <= 108):
                    continue
                exp_black = 1 if ((midi - 21) % 12) in BLACK_PCS else 0
                obs_black = 1 if float(X[r_idx, 20 + k]) > 0.5 else 0
                tot_notes += 1
                if exp_black == obs_black:
                    black_hits += 1
                if r_idx + 1 < en:
                    t_rel_ms = int(round(float(X[r_idx + 1, 5 + yk]) * 10000.0))
                    if dt_ms > 0 and t_rel_ms < 9900:
                        dur_ms = max(50, min(4000, dt_ms - t_rel_ms))
                    else:
                        dur_ms = max(80, min(500, dt_ms if dt_ms > 0 else 250))
                else:
                    dur_ms = 250
                slot_entries.append((midi, int(dur_ms), yk + 1))

            # Sort simultaneous onset notes strictly by MIDI and deduplicate unisons
            slot_entries.sort(key=lambda it: it[0])
            seen_m: dict[int, int] = {}
            for midi, dur_ms, finger in slot_entries:
                if midi in seen_m:
                    idx_ex = seen_m[midi]
                    notes[idx_ex][1] = max(notes[idx_ex][1], dur_ms)
                else:
                    seen_m[midi] = len(notes)
                    notes.append([int(tick), int(dur_ms), int(midi)])
                    labels_1.append(int(finger))
            tick += dt_ms

        if len(notes) < min_len:
            skipped_short += 1
            continue

        row = {
            "name": f"{source}_{stem}_s{seg_id:04d}-{hand}",
            "piece_id": f"{source}_{stem}_s{seg_id:04d}",
            "hand": hand,
            "sec": 0.001,
            "notes": notes,
            "labels": [labels_1],
            "source": source,
            "tier": tier,
            "domain": "performance" if source == "lumikey_base_v2" else "score",
        }
        validate_sequence(row)
        rows.append(row)

    black_match = black_hits / max(1, tot_notes)
    stats = {
        "npz_notes": n,
        "segments": len(rows),
        "kept_notes": sum(len(r["notes"]) for r in rows),
        "skipped_short": skipped_short,
        "skipped_span": 0,
        "black_match": round(black_match, 6),
    }
    if tot_notes > 0 and black_match < 0.995:
        raise AssertionError(f"Black-key mismatch in {stem}: {black_match:.4f} < 0.995")
    return rows, stats


def reconstruct_npz_sequences(
    npz_path: Path,
    hand: str,
    source: str,
    tier: int,
    min_len: int = 8,
) -> tuple[list[dict], dict[str, float]]:
    """
    Reconstruct contiguous hand sequences from Lumikey (N, 26, 5) or (N, 55) .npz tensors.
    Returns (rows, stats_dict) verifying reconstructed black-key pitch consistency.
    """
    data = np.load(npz_path)
    X = data["X"].astype(np.float64)
    Y = data["Y"].astype(np.int64)
    n = len(X)
    if n == 0:
        return [], {"notes": 0, "segments": 0, "black_match": 1.0}
    if X.ndim == 2 and X.shape[1] == 55:
        return _reconstruct_55_sequences(X, Y, hand, source, tier, npz_path.stem.replace("_fingering_data", ""), min_len)

    # Pre-check consecutive step continuity i-1 -> i
    starts = [0]
    for i in range(1, n):
        is_reset = bool(
            np.allclose(X[i, :5, 0], -1.0, atol=1e-4)
            and np.allclose(X[i, :5, 1], 1.0, atol=1e-4)
        )
        if is_reset:
            starts.append(i)
            continue

        pc_prev = int(round(float(X[i - 1, 5, 0]) * 11.0))
        pc_cur = int(round(float(X[i, 5, 0]) * 11.0))
        has_next = float(X[i - 1, 6, 3]) > 0.5 and float(X[i - 1, 6, 0]) > -0.99
        dm_raw = float(X[i - 1, 6, 0]) * 87.0
        dm = int(round(dm_raw))
        continuous = (
            has_next
            and ((pc_prev + dm) % 12 == pc_cur % 12)
            and abs(dm_raw - dm) < 0.25
        )
        if not continuous:
            starts.append(i)

    starts.append(n)
    target_med = 67.0 if hand == "RH" else 50.0
    stem = npz_path.stem.replace("_fingering_data", "")

    rows: list[dict] = []
    tot_notes = 0
    black_hits = 0
    skipped_span = 0
    skipped_short = 0

    for seg_id, (st, en) in enumerate(zip(starts, starts[1:])):
        L = en - st
        if L < min_len:
            skipped_short += 1
            continue

        rel_m = [0]
        for idx in range(st, en - 1):
            dm = int(round(float(X[idx, 6, 0]) * 87.0))
            rel_m.append(rel_m[-1] + dm)

        span = max(rel_m) - min(rel_m)
        if span > 87:
            skipped_span += 1
            continue

        pc0 = int(round(float(X[st, 5, 0]) * 11.0)) % 12
        base_pitch0 = 21 + pc0  # smallest MIDI >= 21 matching pc0
        lo_m0 = base_pitch0 - ((min(rel_m) + base_pitch0 - 21) // 12) * 12
        # Enumerate valid m0 anchors in 21..108 keeping all notes within [21, 108]
        valid_m0s = []
        cand = 21 + pc0
        while cand <= 108:
            lo = cand + min(rel_m)
            hi = cand + max(rel_m)
            if lo >= 21 and hi <= 108:
                valid_m0s.append(cand)
            cand += 12
        if not valid_m0s:
            skipped_span += 1
            continue

        rel_med = float(np.median(rel_m))
        m0 = min(valid_m0s, key=lambda c: abs((c + rel_med) - target_med))
        midis = [int(m0 + r) for r in rel_m]

        # Reconstruct millisecond ticks and durations
        ticks = [0]
        dts = []
        for idx in range(st, en - 1):
            dt_ms = max(0, int(round(float(X[idx, 6, 1]) * 10000.0)))
            dts.append(dt_ms)
            ticks.append(ticks[-1] + dt_ms)

        durs = []
        for k in range(L):
            if k < L - 1:
                idx = st + k
                dt_ms = dts[k]
                yk = int(Y[idx])
                t_rel_ms = int(round(float(X[idx + 1, yk, 1]) * 10000.0)) if 0 <= yk <= 4 else 9999
                if dt_ms > 0 and t_rel_ms < 9900:
                    dur_ms = max(50, min(4000, dt_ms - t_rel_ms))
                else:
                    dur_ms = max(80, min(500, dt_ms if dt_ms > 0 else 250))
            else:
                dur_ms = 250
            durs.append(int(dur_ms))

        notes = [[int(ticks[k]), int(durs[k]), int(midis[k])] for k in range(L)]
        labels = [[int(Y[st + k]) + 1 for k in range(L)]]

        # Ensure strict sort by (tick, midi) while reordering notes+labels identically if a chord had duplicate/reversed order
        # Notice notes inside simultaneous onsets may come in arbitrary order; sort (tick, midi) cleanly.
        order = sorted(range(L), key=lambda k: (notes[k][0], notes[k][2]))
        notes_s = [notes[k] for k in order]
        labels_s = [labels[0][k] for k in order]

        # Deduplicate exact simultaneous duplicate pitches (same tick, same midi) if any
        dedup_n: list[list[int]] = []
        dedup_l: list[int] = []
        for n_item, f_item in zip(notes_s, labels_s):
            if dedup_n and dedup_n[-1][0] == n_item[0] and dedup_n[-1][2] == n_item[2]:
                dedup_n[-1][1] = max(dedup_n[-1][1], n_item[1])
                if not dedup_l[-1] and f_item:
                    dedup_l[-1] = f_item
            else:
                dedup_n.append(n_item)
                dedup_l.append(f_item)

        if len(dedup_n) < min_len:
            skipped_short += 1
            continue

        # Check black key accuracy on non-reordered original positions
        for k in range(L):
            expected_black = 1 if ((midis[k] - 21) % 12) in BLACK_PCS else 0
            obs_black = 1 if float(X[st + k, 5, 2]) > 0.5 else 0
            tot_notes += 1
            if expected_black == obs_black:
                black_hits += 1

        row = {
            "name": f"{source}_{stem}_s{seg_id:04d}-{hand}",
            "piece_id": f"{source}_{stem}_s{seg_id:04d}",
            "hand": hand,
            "sec": 0.001,
            "notes": dedup_n,
            "labels": [dedup_l],
            "source": source,
            "tier": tier,
            "domain": "performance" if source == "lumikey_base_v2" else "score",
        }
        validate_sequence(row)
        rows.append(row)

    black_match = black_hits / max(1, tot_notes)
    stats = {
        "npz_notes": n,
        "segments": len(rows),
        "kept_notes": sum(len(r["notes"]) for r in rows),
        "skipped_short": skipped_short,
        "skipped_span": skipped_span,
        "black_match": round(black_match, 6),
    }
    if tot_notes > 0 and black_match < 0.995:
        raise AssertionError(f"Black-key mismatch in {npz_path.name}: {black_match:.4f} < 0.995")
    return rows, stats


def extract_lumikey_pig_v2(raw_dir: Path) -> tuple[list[dict], dict[str, dict]]:
    npz_dir = download_lumikey_npz(raw_dir)
    all_rows: list[dict] = []
    all_stats: dict[str, dict] = {}
    for fn, hand, source, tier in SPECS:
        rows, st = reconstruct_npz_sequences(npz_dir / fn, hand=hand, source=source, tier=tier)
        all_rows.extend(rows)
        all_stats[fn] = st
    return all_rows, all_stats


def main() -> None:
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--raw-dir", type=Path, default=Path(".scratch/fingering/v2/raw"))
    args = cli.parse_args()
    rows, stats = extract_lumikey_pig_v2(args.raw_dir)
    for fn, st in stats.items():
        print(f"{fn:32s}: {st}", flush=True)
    print(f"TOTAL reconstructed sequences={len(rows)}, labels={sum(sum(map(bool, r['labels'][0])) for r in rows)}", flush=True)


if __name__ == "__main__":
    main()
