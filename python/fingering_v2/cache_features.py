"""Parallel V2.4 encoded-feature cache builder for fast multi-GPU training."""

from __future__ import annotations

import argparse
import json
import sys
import time
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import torch

ROOT = Path(__file__).resolve().parents[2]
V2_PY_DIR = ROOT / "python" / "fingering_v2"
if str(V2_PY_DIR) not in sys.path:
    sys.path.insert(0, str(V2_PY_DIR))

from augment import reverse_onset_groups  # noqa: E402
from features import encode_sequence  # noqa: E402


def _encode_train_row(task: tuple[dict, bool]) -> dict:
    row, include_reverse = task
    enc_orig = encode_sequence(row)
    entry = {
        "meta": {
            "name": row["name"],
            "source": row.get("source", "unknown"),
            "tier": int(row.get("tier", 1)),
            "domain": row.get("domain", "score"),
            "sec": float(row["sec"]),
        },
        "orig": enc_orig,
    }
    if include_reverse:
        entry["rev"] = encode_sequence(reverse_onset_groups(row))
    return entry


def _encode_dev_row(row: dict) -> dict:
    return {
        "meta": {
            "name": row["name"],
            "source": row.get("source", "unknown"),
            "tier": int(row.get("tier", 1)),
            "domain": row.get("domain", "score"),
            "sec": float(row["sec"]),
        },
        "orig": encode_sequence(row),
    }


def main() -> None:
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--train-json", type=Path, required=True)
    cli.add_argument("--extra-train-json", type=Path, nargs="*", default=[])
    cli.add_argument("--dev-json", type=Path, required=True)
    cli.add_argument("--output", type=Path, required=True)
    cli.add_argument("--workers", type=int, default=16)
    cli.add_argument("--no-reverse", action="store_true")
    args = cli.parse_args()

    t0 = time.time()
    train_rows = json.loads(args.train_json.read_bytes())
    for extra in args.extra_train_json:
        train_rows.extend(json.loads(extra.read_bytes()))
    dev_rows = json.loads(args.dev_json.read_bytes())

    include_rev = not args.no_reverse
    with ProcessPoolExecutor(max_workers=max(1, args.workers)) as pool:
        train_cached = list(pool.map(_encode_train_row, [(r, include_rev) for r in train_rows], chunksize=16))
        dev_cached = list(pool.map(_encode_dev_row, dev_rows, chunksize=8))

    payload = {
        "version": "v2.4",
        "include_reverse": include_rev,
        "train": train_cached,
        "dev": dev_cached,
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    torch.save(payload, args.output)
    elapsed = time.time() - t0
    size_mb = args.output.stat().st_size / (1024 * 1024)
    print(
        f"Cached {len(train_cached)} train hands (rev={include_rev}) + {len(dev_cached)} dev hands "
        f"-> {args.output} ({size_mb:.1f} MB) in {elapsed:.2f}s",
        flush=True,
    )


if __name__ == "__main__":
    main()
