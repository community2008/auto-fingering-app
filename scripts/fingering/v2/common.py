"""Shared schema validation, deduplication, and zero-leakage checks for v2 corpora."""

from __future__ import annotations

import hashlib
import itertools
import json
import sys
from collections import Counter, defaultdict
from pathlib import Path

V1_DIR = Path(__file__).resolve().parents[1]
if str(V1_DIR) not in sys.path:
    sys.path.insert(0, str(V1_DIR))

from pdmx import annotations, mask_shared, motifs  # noqa: E402


def piece_of(row: dict) -> str:
    return row.get("piece_id") or row["name"].rsplit("-", 1)[0]


def normalize_notes(raw_notes: list[tuple[int, int, int, int]]) -> tuple[list[list[int]], list[int]]:
    """Sort by (tick, pitch) and merge exact same-tick same-pitch unisons."""
    merged: dict[tuple[int, int], list[int]] = {}
    for tick, dur, midi, finger in sorted(raw_notes, key=lambda x: (x[0], x[2])):
        if not (21 <= midi <= 108) or dur <= 0 or tick < 0:
            continue
        f = finger if 1 <= finger <= 5 else 0
        key = (int(tick), int(midi))
        if key in merged:
            merged[key][0] = max(merged[key][0], int(dur))
            if merged[key][1] == 0 and f:
                merged[key][1] = f
        else:
            merged[key] = [int(dur), f]
    notes: list[list[int]] = []
    labels: list[int] = []
    for (tick, midi), (dur, f) in sorted(merged.items()):
        notes.append([tick, dur, midi])
        labels.append(f)
    return notes, labels


def validate_sequence(row: dict) -> None:
    name, hand = row["name"], row["hand"]
    notes, labels = row["notes"], row["labels"]
    if hand not in ("RH", "LH") or not row["sec"] > 0:
        raise ValueError(f"Invalid hand or sec in {name}")
    if not notes or not labels or any(len(line) != len(notes) for line in labels):
        raise ValueError(f"Missing or unaligned labels in {name}")
    if not any(labels[0]):
        raise ValueError(f"Zero active labels in {name}")
    prev = (-1, -1)
    for (tick, dur, pitch), digit in zip(notes, labels[0], strict=True):
        if (
            not all(type(x) is int for x in (tick, dur, pitch, digit))
            or tick < 0
            or dur <= 0
            or not (21 <= pitch <= 108)
            or not (0 <= digit <= 5)
            or (tick, pitch) <= prev
        ):
            raise ValueError(f"Invalid or unsorted note in {name} at {tick}, {pitch}")
        prev = (tick, pitch)


def group_by_piece(rows: list[dict]) -> dict[str, list[dict]]:
    by_piece: dict[str, list[dict]] = {}
    for row in rows:
        by_piece.setdefault(piece_of(row), []).append(row)
    return by_piece


def piece_fingerprint(pair: list[dict], length: int = 13) -> set[bytes]:
    return {m for row in pair for m in motifs(row, length)}


def filter_and_dedup_against_eval(
    candidate_rows: list[dict],
    eval_rows: list[dict],
    overlap_threshold_eval: float = 0.25,
    overlap_threshold_self: float = 0.30,
) -> tuple[list[dict], dict]:
    """
    Remove any training piece overlapping eval sets, deduplicate across training
    sources (preferring lower tier number = cleaner source, then more labels),
    and mask shared 13..20-gram interval motifs (including transpositions/inversions/retrogrades).
    """
    eval_pieces = group_by_piece(eval_rows)
    eval_piece_ids = set(eval_pieces.keys())
    eval_fps = [
        piece_fingerprint(pair, 13)
        for pair in eval_pieces.values()
        if sum(len(r["notes"]) for r in pair) >= 24
    ]
    eval_fps = [fp for fp in eval_fps if fp]

    cand_pieces = group_by_piece(candidate_rows)

    def sort_key(pid: str) -> tuple:
        pair = cand_pieces[pid]
        tier = min(int(r.get("tier", 1)) for r in pair)
        lbls = sum(sum(1 for f in r["labels"][0] if f) for r in pair)
        return (tier, -lbls, pid)

    accepted_fps: list[set[bytes]] = []
    kept_rows: list[dict] = []
    stats = Counter()

    for pid in sorted(cand_pieces, key=sort_key):
        pair = cand_pieces[pid]
        for row in pair:
            validate_sequence(row)
        if pid in eval_piece_ids:
            stats["dropped_eval_id"] += 1
            continue
        fp = piece_fingerprint(pair, 13)
        if fp:
            if any(
                len(fp & efp) >= overlap_threshold_eval * min(len(fp), len(efp))
                for efp in eval_fps
            ):
                stats["dropped_eval_overlap"] += 1
                continue
            if any(
                len(fp & afp) >= overlap_threshold_self * min(len(fp), len(afp))
                for afp in accepted_fps
            ):
                stats["dropped_self_dup"] += 1
                continue
            accepted_fps.append(fp)
        kept_rows.extend(pair)
        stats["kept_pieces"] += 1

    before_mask = annotations(kept_rows)
    masked_rows = mask_shared(kept_rows, eval_rows)
    after_mask = annotations(masked_rows)
    stats["labels_before_mask"] = before_mask
    stats["labels_masked"] = before_mask - after_mask
    stats["labels_after_mask"] = after_mask

    # Link paired hands metadata cleanly
    by_p = group_by_piece(masked_rows)
    final_rows: list[dict] = []
    for pid, pair in by_p.items():
        hand_map = {r["hand"]: r for r in pair}
        for r in pair:
            other = "LH" if r["hand"] == "RH" else "RH"
            other_row = hand_map.get(other)
            final_rows.append(
                {
                    **r,
                    "piece_id": pid,
                    "other_hand_notes": other_row["notes"] if other_row else r.get("other_hand_notes"),
                }
            )

    return final_rows, dict(stats)


def assert_zero_leakage(train_rows: list[dict], eval_rows: list[dict]) -> None:
    """Hard verification that no eval piece or unmasked shared 20-gram motif survives."""
    eval_ids = {piece_of(r) for r in eval_rows}
    train_ids = {piece_of(r) for r in train_rows}
    shared_ids = eval_ids & train_ids
    if shared_ids:
        raise AssertionError(f"Piece ID leakage detected: {sorted(shared_ids)[:5]}")
    eval_20 = {m for r in eval_rows for m in motifs(r, 20)}
    unmasked = 0
    for r in train_rows:
        labels = r["labels"][0]
        pitches = [n[2] for n in r["notes"]]
        steps = bytes(128 + b - a for a, b in itertools.pairwise(pitches))
        for i in range(len(pitches) - 19):
            if steps[i : i + 19] in eval_20 and any(labels[i : i + 20]):
                unmasked += 1
    if unmasked:
        raise AssertionError(f"Unmasked 20-gram motif labels leaked: {unmasked}")


def write_json(path: Path, obj: object) -> str:
    data = json.dumps(obj, separators=(",", ":"), sort_keys=True).encode("utf-8")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return hashlib.sha256(data).hexdigest()


def is_clean_hand(row: dict) -> tuple[bool, str]:
    """
    Pure-physical & musical hygiene filter (no eval data inspected).
    Rejects merged 4-hand/multi-staff hands (huge chord spans) and inverted/corrupt fingerings.
    """
    src = row.get("source", "")
    if src.startswith("v1_") or src in ("pagemarks_public", "pianovam_gt"):
        return True, "exempt"

    hand = 1 if row["hand"] == "RH" else -1
    notes = row["notes"]
    labels = row["labels"][0]
    by_tick_all: dict[int, list[int]] = defaultdict(list)
    by_tick_lbl: dict[int, list[tuple[int, int]]] = defaultdict(list)
    for (tick, _dur, midi), finger in zip(notes, labels, strict=True):
        by_tick_all[tick].append(midi)
        if finger:
            by_tick_lbl[tick].append((midi * hand, finger))

    tot_all_ch = sum(1 for ms in by_tick_all.values() if len(ms) >= 2)
    huge_chords = sum(
        1 for ms in by_tick_all.values() if len(ms) >= 2 and (max(ms) - min(ms)) > 16
    )

    ch_ok = ch_bad = ch_dup = 0
    for items in by_tick_lbl.values():
        if len(items) < 2:
            continue
        items.sort()
        fs = [f for _, f in items]
        if len(set(fs)) < len(fs):
            ch_dup += 1
        elif all(a < b for a, b in zip(fs, fs[1:])):
            ch_ok += 1
        else:
            ch_bad += 1
    tot_ch = ch_ok + ch_bad + ch_dup

    st_ok = st_bad = 0
    for i in range(len(notes) - 1):
        t0, _, m0 = notes[i]
        t1, _, m1 = notes[i + 1]
        f0, f1 = labels[i], labels[i + 1]
        if f0 and f1 and t1 > t0:
            dm = (m1 - m0) * hand
            if 1 <= dm <= 4:
                if f1 > f0:
                    st_ok += 1
                elif f1 < f0:
                    st_bad += 1
    tot_st = st_ok + st_bad

    if row.get("domain") == "performance":
        if tot_all_ch >= 10 and huge_chords / tot_all_ch > 0.12:
            return False, "huge_span_perf"
    else:
        if huge_chords >= 4 or (tot_all_ch >= 5 and huge_chords / tot_all_ch > 0.08):
            return False, "huge_span"

    if tot_ch >= 4 and ch_ok / tot_ch < 0.85:
        return False, "bad_chord_mono"
    if ch_dup >= 3 and ch_dup / max(1, tot_ch) > 0.10:
        return False, "dup_chord"
    if tot_st >= 10 and st_ok / tot_st < 0.55:
        return False, "bad_step_dir"
    return True, "ok"
