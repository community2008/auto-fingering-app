"""Extract Tier 1 (Fingering_GT) and Tier 2 (Fingering) sequences from PianoVAM v1.2."""

from __future__ import annotations

import json
from pathlib import Path

from common import normalize_notes, validate_sequence

TICK_HZ = 200  # 5 ms resolution
SEC_PER_TICK = 1.0 / TICK_HZ
CHORD_CLUSTER_SEC = 0.025


def _cluster_hand_onsets(rows: list[tuple[float, float, int, int]]) -> list[tuple[int, int, int, int]]:
    """
    Cluster near-simultaneous performance chord attacks (<= 25 ms, distinct pitches,
    overlapping sustain) onto a common onset tick, masking non-monotonic noisy chords.
    rows: list of (onset_sec, offset_sec, midi, finger) sorted by onset_sec.
    """
    if not rows:
        return []
    clusters: list[list[tuple[float, float, int, int]]] = []
    for item in sorted(rows, key=lambda r: (r[0], r[2])):
        onset, offset, midi, finger = item
        if clusters:
            cur = clusters[-1]
            c_onset = cur[0][0]
            c_pitches = {x[2] for x in cur}
            c_min_off = min(x[1] for x in cur)
            if (
                onset - c_onset <= CHORD_CLUSTER_SEC
                and midi not in c_pitches
                and onset < c_min_off
            ):
                cur.append(item)
                continue
        clusters.append([item])

    out: list[tuple[int, int, int, int]] = []
    for cl in clusters:
        base_tick = max(0, round(cl[0][0] * TICK_HZ))
        for _, offset, midi, finger in cl:
            dur_tick = max(1, round((offset - cl[0][0]) * TICK_HZ))
            out.append((base_tick, dur_tick, midi, finger))
    return out


def _mask_nonmonotonic_chords(
    notes: list[list[int]], labels: list[int], hand: str, tier: int
) -> list[int]:
    """For Tier 2 video predictions, mask labels in chords that violate finger monotonicity."""
    if tier <= 1:
        return labels
    cleaned = list(labels)
    i = 0
    while i < len(notes):
        j = i + 1
        while j < len(notes) and notes[j][0] == notes[i][0]:
            j += 1
        if j - i >= 2:
            # Ordered thumb->pinky: RH ascending pitch, LH descending pitch
            slice_idxs = list(range(i, j))
            if hand == "LH":
                slice_idxs.reverse()
            assigned = [cleaned[k] for k in slice_idxs if cleaned[k] > 0]
            # Require strictly increasing (or equal for adjacent <=2 semitones) fingers
            valid = True
            for a, b in zip(assigned, assigned[1:]):
                if b < a:
                    valid = False
                    break
            if not valid:
                for k in range(i, j):
                    cleaned[k] = 0
        i = j
    return cleaned


def extract_pianovam(pv_dir: Path) -> tuple[list[dict], list[dict]]:
    """Return (tier1_gt_rows, tier2_auto_rows)."""
    meta_path = pv_dir / "metadata.json"
    if not meta_path.exists():
        return [], []
    meta_raw = json.loads(meta_path.read_text(encoding="utf-8"))
    by_rec = {v["record_time"]: v for v in meta_raw.values() if "record_time" in v}

    gt_dir = pv_dir / "Fingering_GT"
    auto_dir = pv_dir / "Fingering"
    gt_names = {p.stem for p in gt_dir.glob("*.tsv")} if gt_dir.exists() else set()

    def parse_tsv(path: Path, tier: int) -> list[dict]:
        rec_id = path.stem
        info = by_rec.get(rec_id, {})
        if info.get("performance_method") == "4Hands":
            return []
        raw_by_hand: dict[str, list[tuple[float, float, int, int]]] = {"RH": [], "LH": []}
        raw_all: list[tuple[float, float, int, str, int]] = []
        for line in path.read_text(encoding="utf-8").splitlines()[1:]:
            parts = line.split("\t")
            if len(parts) < 7:
                continue
            onset = float(parts[0])
            key_off = float(parts[1])
            frame_off = float(parts[2])
            offset = max(key_off, frame_off, onset + 0.05)
            midi = int(round(float(parts[3])))
            if not (21 <= midi <= 108):
                continue
            h_raw = parts[5].strip()
            f_raw = parts[6].strip()
            finger = int(f_raw) if f_raw in ("1", "2", "3", "4", "5") else 0
            raw_all.append((onset, offset, midi, h_raw, finger))

        # Estimate split point for "Noinfo" context notes from labeled hand medians
        rh_pitches = [r[2] for r in raw_all if r[3] == "R"]
        lh_pitches = [r[2] for r in raw_all if r[3] == "L"]
        split_midi = 60.0
        if rh_pitches and lh_pitches:
            split_midi = 0.5 * (
                sorted(lh_pitches)[len(lh_pitches) // 2]
                + sorted(rh_pitches)[len(rh_pitches) // 2]
            )
        for onset, offset, midi, h_raw, finger in raw_all:
            if h_raw == "R":
                raw_by_hand["RH"].append((onset, offset, midi, finger))
            elif h_raw == "L":
                raw_by_hand["LH"].append((onset, offset, midi, finger))
            else:
                # Preserve context without noisy label
                guess = "RH" if midi >= split_midi else "LH"
                raw_by_hand[guess].append((onset, offset, midi, 0))

        comp = (info.get("composer") or "unknown").strip()
        piece = (info.get("piece") or rec_id).strip()
        pid = f"pv_{rec_id}"
        out: list[dict] = []
        for hand in ("RH", "LH"):
            clustered = _cluster_hand_onsets(raw_by_hand[hand])
            notes, labels = normalize_notes(clustered)
            labels = _mask_nonmonotonic_chords(notes, labels, hand, tier)
            if sum(1 for f in labels if f > 0) < 10:
                continue
            row = {
                "name": f"{pid}-{hand}",
                "piece_id": pid,
                "cat": "train",
                "hand": hand,
                "sec": SEC_PER_TICK,
                "notes": notes,
                "labels": [labels],
                "source": "pianovam_gt" if tier == 1 else "pianovam_auto",
                "tier": tier,
                "domain": "performance",
                "license": "cc-by-nc-4.0",
                "title": f"{comp} - {piece}",
            }
            validate_sequence(row)
            out.append(row)
        return out

    t1_rows: list[dict] = []
    if gt_dir.exists():
        for p in sorted(gt_dir.glob("*.tsv")):
            t1_rows.extend(parse_tsv(p, tier=1))

    t2_rows: list[dict] = []
    if auto_dir.exists():
        for p in sorted(auto_dir.glob("*.tsv")):
            if p.stem in gt_names:
                continue
            t2_rows.extend(parse_tsv(p, tier=2))

    return t1_rows, t2_rows


if __name__ == "__main__":
    pv = Path(".scratch/fingering/v2/raw/pianovam")
    t1, t2 = extract_pianovam(pv)
    print("Tier1 GT:", len(t1), "hands, labels=", sum(sum(map(bool, r["labels"][0])) for r in t1))
    print("Tier2 Auto:", len(t2), "hands, labels=", sum(sum(map(bool, r["labels"][0])) for r in t2))
