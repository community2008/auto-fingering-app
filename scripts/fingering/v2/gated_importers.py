"""Plug-and-play importers for gated academic fingering corpora (PIG, PianoVid-R, ThumbSet, SKY-Piano)."""

from __future__ import annotations

import os
import subprocess
from pathlib import Path

from common import normalize_notes, validate_sequence

TICK_HZ = 200  # 5 ms tick resolution for performance/PIG timestamps


def parse_pig_file(path: Path) -> list[dict]:
    """
    Parse one PIG FingeringFiles/*.txt file into paired RH and LH sequence dicts.
    Format columns: noteID onset offset pitch velocity channel finger [extra...]
    channel 0 = RH, channel 1 = LH; finger can be e.g. '3', '-3', or '3_1' (substitution).
    """
    by_hand: dict[str, list[tuple[int, int, int, int]]] = {"RH": [], "LH": []}
    for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        s = line.strip()
        if not s or s.startswith(("#", "//")):
            continue
        cols = s.split()
        if len(cols) < 7:
            continue
        try:
            onset = float(cols[1])
            offset = max(float(cols[2]), onset + 0.05)
            midi = int(cols[3])
            ch = int(cols[5])
            f_tok = cols[6].split("_")[0]
            finger = abs(int(f_tok))
        except ValueError:
            continue
        if ch not in (0, 1) or not (21 <= midi <= 108) or not (1 <= finger <= 5):
            continue
        hand = "RH" if ch == 0 else "LH"
        t = max(0, round(onset * TICK_HZ))
        d = max(1, round((offset - onset) * TICK_HZ))
        by_hand[hand].append((t, d, midi, finger))

    pid = f"pig_{path.stem}"
    out: list[dict] = []
    for hand, raw in by_hand.items():
        notes, labels = normalize_notes(raw)
        if not notes or not any(labels):
            continue
        row = {
            "name": f"{pid}-{hand}",
            "piece_id": pid,
            "cat": "train",
            "hand": hand,
            "sec": 1.0 / TICK_HZ,
            "notes": notes,
            "labels": [labels],
            "source": "pig",
            "tier": 1,
            "domain": "score",
            "license": "pig-academic",
        }
        validate_sequence(row)
        out.append(row)
    return out


def import_pig(pig_dir: Path | None) -> list[dict]:
    """Load PIG FingeringFiles when manually placed by the user; otherwise print official URL."""
    if not pig_dir or not pig_dir.exists():
        print(
            "[gated] PIG directory not provided/found. Register & download at "
            "https://beam.kisarazu.ac.jp/saito/research/PianoFingeringDataset/",
            flush=True,
        )
        return []
    fdir = pig_dir / "FingeringFiles" if (pig_dir / "FingeringFiles").exists() else pig_dir
    rows: list[dict] = []
    for txt in sorted(fdir.glob("*.txt")):
        rows.extend(parse_pig_file(txt))
    print(f"[pig] Loaded {len(rows)} hands from {fdir}", flush=True)
    return rows


def evaluate_pig_metrics(
    predictions_by_piece_hand: dict[str, list[int]],
    references_by_piece_hand: dict[str, list[list[int]]],
) -> dict[str, float]:
    """Compute standard Nakamura et al. M_gen, M_high, and M_soft metrics across multi-annotator PIG pieces."""
    gen_hits = gen_total = 0
    high_hits = high_total = 0
    soft_hits = soft_total = 0
    for key, refs in references_by_piece_hand.items():
        pred = predictions_by_piece_hand.get(key)
        if not pred or not refs:
            continue
        n = len(pred)
        per_ref = [sum(1 for a, b in zip(pred, r) if a == b and b > 0) for r in refs]
        valid_counts = [sum(1 for b in r if b > 0) for r in refs]
        gen_hits += sum(per_ref)
        gen_total += sum(valid_counts)
        best_idx = max(range(len(refs)), key=lambda idx: per_ref[idx])
        high_hits += per_ref[best_idx]
        high_total += valid_counts[best_idx]
        for i in range(n):
            options = {r[i] for r in refs if r[i] > 0}
            if options:
                soft_total += 1
                if pred[i] in options:
                    soft_hits += 1
    return {
        "M_gen": gen_hits / max(1, gen_total),
        "M_high": high_hits / max(1, high_total),
        "M_soft": soft_hits / max(1, soft_total),
    }


def check_pianovidr_access() -> bool:
    """Check HF_TOKEN access to Timbermorph/PianoVid-R cleanly (never bypass 403 gate)."""
    token = os.environ.get("HF_TOKEN", "").strip()
    if not token:
        print(
            "[gated] HF_TOKEN not set; skipping Timbermorph/PianoVid-R "
            "(https://huggingface.co/datasets/Timbermorph/PianoVid-R).",
            flush=True,
        )
        return False
    r = subprocess.run(
        [
            "curl",
            "-sSI",
            "-o",
            "/dev/null",
            "-w",
            "%{http_code}",
            "--max-time",
            "15",
            "-H",
            f"Authorization: Bearer {token}",
            "https://huggingface.co/datasets/Timbermorph/PianoVid-R/resolve/main/README.md",
        ],
        capture_output=True,
        text=True,
    )
    code = r.stdout.strip()
    if code not in ("200", "302", "307"):
        print(
            f"[gated] Timbermorph/PianoVid-R returned HTTP {code} — accept license terms at "
            "https://huggingface.co/datasets/Timbermorph/PianoVid-R to unlock.",
            flush=True,
        )
        return False
    return True


def import_thumbset(thumbset_dir: Path | None) -> list[dict]:
    if not thumbset_dir or not thumbset_dir.exists():
        print(
            "[gated] ThumbSet directory not provided/found. Request access at "
            "https://zenodo.org/records/6433702",
            flush=True,
        )
        return []
    return []


def import_skypiano(skypiano_dir: Path | None) -> list[dict]:
    if not skypiano_dir or not skypiano_dir.exists():
        print(
            "[gated] SKY-Piano directory not provided/found. Request access at "
            "https://huggingface.co/datasets/SKY-Piano/SKY-Piano",
            flush=True,
        )
        return []
    return []
