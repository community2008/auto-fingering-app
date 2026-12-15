"""Build unified, deduplicated, zero-leakage v2 training corpus & summary report."""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from collections import Counter
from pathlib import Path

V1_DIR = Path(__file__).resolve().parents[1]
if str(V1_DIR) not in sys.path:
    sys.path.insert(0, str(V1_DIR))

from common import (  # noqa: E402
    assert_zero_leakage,
    filter_and_dedup_against_eval,
    is_clean_hand,
    piece_of,
    validate_sequence,
    write_json,
)
from gated_importers import check_pianovidr_access, import_pig, import_skypiano, import_thumbset  # noqa: E402
from humdrum_nifc_v2 import extract_humdrum_nifc_v2  # noqa: E402
from lumikey_pig_v2 import extract_lumikey_pig_v2  # noqa: E402
from mutopia_v2 import extract_mutopia_v2  # noqa: E402
from open_corpora import extract_open_scores, fetch_and_extract_pagemarks  # noqa: E402
from pdmx_v2 import scan_pdmx_v2  # noqa: E402
from pianovam import extract_pianovam  # noqa: E402
from ranote_v2 import extract_ranote_v2  # noqa: E402

HERE = Path(__file__).resolve().parent


def attack_breakdown(rows: list[dict]) -> dict[str, int]:
    from itertools import groupby

    counts = Counter()
    for row in rows:
        last_end = 0
        for tick, group in groupby(
            zip(row["notes"], row["labels"][0], strict=True), key=lambda p: p[0][0]
        ):
            active = list(group)
            kind = (
                "chord"
                if len(active) > 1
                else "over_held"
                if last_end > tick
                else "single"
            )
            counts[f"{row['hand']}_{kind}"] += sum(1 for _, f in active if f)
            last_end = max(last_end, max(n[0] + n[1] for n, _ in active))
    return dict(counts)


def build_unlabeled_sequences(
    unlabeled_index_path: Path,
    forbidden_rows: list[dict],
    out_path: Path,
    workers: int = 8,
    limit: int = 2500,
) -> int:
    if not unlabeled_index_path.exists():
        return 0
    items = json.loads(unlabeled_index_path.read_text(encoding="utf-8"))[:limit]
    if not items:
        return 0
    # Use relaxed minDigits=0 via a tiny inline wrapper or read-pdmx.mjs since unlabeled has 0 fingerings
    from concurrent.futures import ThreadPoolExecutor

    node_script = (
        'import { readFileSync } from "node:fs";'
        'import { createJiti } from "jiti";'
        'import { JSDOM } from "jsdom";'
        'const { parseMusicXml } = createJiti(import.meta.url)("./src/musicxml/parser.ts");'
        'const { DOMParser } = new JSDOM("").window;'
        'const items = JSON.parse(readFileSync(0, "utf8"));'
        'for (const it of items) {'
        '  try {'
        '    const xml = readFileSync(it.path, "utf8");'
        '    const { noteEvents, ticksPerQuarter } = parseMusicXml(xml, { DOMParser });'
        '    const ends = new Map();'
        '    for (const n of noteEvents) {'
        '      const u = n.tieChainRootUid ?? n.noteUid;'
        '      ends.set(u, Math.max(ends.get(u) ?? 0, n.onsetTick + n.durationTick));'
        '    }'
        '    const hands = ["RH", "LH"].map(hand => {'
        '      const notes = [];'
        '      for (const n of noteEvents) {'
        '        if (n.hand !== hand || n.isTieStop || n.isGrace || n.durationTick <= 0 || n.midi < 21 || n.midi > 108) continue;'
        '        const dur = ends.get(n.noteUid) - n.onsetTick;'
        '        if (!(dur > 0)) continue;'
        '        const last = notes.at(-1);'
        '        if (last && last[0] === n.onsetTick && last[2] === n.midi) last[1] = Math.max(last[1], dur);'
        '        else notes.push([n.onsetTick, dur, n.midi]);'
        '      }'
        '      return { name: `unl_${it.id}-${hand}`, piece_id: `unl_${it.id}`, hand, sec: 0.5 / ticksPerQuarter, notes, labels: [new Array(notes.length).fill(0)] };'
        '    }).filter(h => h.notes.length >= 24);'
        '    if (hands.length) console.log(JSON.stringify(hands));'
        '  } catch {}'
        '}'
    )
    repo_root = HERE.parents[2]
    chunks = [items[i : i + 100] for i in range(0, len(items), 100)]

    def run_batch(batch: list[dict]) -> list[dict]:
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", node_script],
            cwd=repo_root,
            input=json.dumps(batch),
            text=True,
            stdout=subprocess.PIPE,
            check=True,
        )
        out = []
        for line in proc.stdout.splitlines():
            if line.strip():
                out.extend(json.loads(line))
        return out

    raw_rows = []
    with ThreadPoolExecutor(max_workers=workers) as ex:
        for res in ex.map(run_batch, chunks):
            raw_rows.extend(res)

    # Deduplicate unlabeled pieces against BOTH eval_rows and labeled train_rows
    from common import group_by_piece, piece_fingerprint

    forb_pieces = group_by_piece(forbidden_rows)
    forb_fps = [
        piece_fingerprint(p, 13)
        for p in forb_pieces.values()
        if sum(len(r["notes"]) for r in p) >= 24
    ]
    forb_fps = [fp for fp in forb_fps if fp]
    kept = []
    for pid, pair in group_by_piece(raw_rows).items():
        fp = piece_fingerprint(pair, 13)
        if fp and any(len(fp & efp) >= 0.25 * min(len(fp), len(efp)) for efp in forb_fps):
            continue
        hand_map = {r["hand"]: r for r in pair}
        for r in pair:
            other = "LH" if r["hand"] == "RH" else "RH"
            kept.append(
                {
                    **r,
                    "source": "pdmx_unlabeled",
                    "tier": 3,
                    "domain": "score",
                    "other_hand_notes": hand_map[other]["notes"] if other in hand_map else None,
                }
            )
    write_json(out_path, kept)
    return len(kept)


def main() -> None:
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("directory", nargs="?", type=Path, default=Path(".scratch/fingering"))
    cli.add_argument("--workers", type=int, default=12)
    cli.add_argument("--pig-dir", type=Path, default=None)
    cli.add_argument("--thumbset-dir", type=Path, default=None)
    cli.add_argument("--skypiano-dir", type=Path, default=None)
    cli.add_argument("--skip-ranote-extra", action="store_true")
    cli.add_argument("--skip-pdmx", action="store_true")
    cli.add_argument(
        "--reuse-pdmx-json",
        type=Path,
        default=None,
        help="Optional prior train_v2 JSON from which to reuse pdmx_v2/pdmx_text rows without rescanning tar.",
    )
    args = cli.parse_args()

    v1_dir = args.directory.resolve()
    v2_dir = v1_dir / "v2"
    raw_dir = v2_dir / "raw"
    cache_dir = v2_dir / "cache"
    raw_dir.mkdir(parents=True, exist_ok=True)
    cache_dir.mkdir(parents=True, exist_ok=True)

    # 1. Load frozen v1 splits & historical eval sets (STRICTLY IMMUTABLE)
    v1_train = json.loads((v1_dir / "sequence-train.json").read_bytes())
    v1_dev = json.loads((v1_dir / "sequence-dev.json").read_bytes())
    v1_test = json.loads((v1_dir / "sequence-test.json").read_bytes())
    hist_eval = [
        row
        for name in ("abc", "mut", "chopin")
        if (v1_dir / f"{name}.json").exists()
        for row in json.loads((v1_dir / f"{name}.json").read_bytes())
    ]
    eval_rows = v1_dev + v1_test + hist_eval

    # Tag v1_train with tier=0 so original verified training pieces win deduplication
    candidates: list[dict] = []
    for r in v1_train:
        row = {
            **r,
            "piece_id": piece_of(r),
            "tier": 0,
            "domain": "score",
            "source": f"v1_{r['source']}",
        }
        validate_sequence(row)
        candidates.append(row)

    # 2. Extract all v2 sources
    if args.reuse_pdmx_json is not None and args.reuse_pdmx_json.exists() and not args.skip_pdmx:
        prior_rows = json.loads(args.reuse_pdmx_json.read_bytes())
        reused = [r for r in prior_rows if r.get("source") in ("pdmx_v2", "pdmx_text")]
        print(f"[pdmx_v2] Reused {len(reused)} hands from {args.reuse_pdmx_json}", flush=True)
        candidates.extend(reused)
    elif not args.skip_pdmx:
        pdmx_t1, pdmx_t3, pdmx_stats = scan_pdmx_v2(v1_dir, cache_dir, workers=args.workers)
        print(f"[pdmx_v2] Tier1={len(pdmx_t1)} hands, Tier3_text={len(pdmx_t3)} hands", flush=True)
        candidates.extend(pdmx_t1)
        candidates.extend(pdmx_t3)

    mut_v2 = extract_mutopia_v2(v1_dir / "mutopia.zip")
    print(f"[mutopia_v2] {len(mut_v2)} hands", flush=True)
    candidates.extend(mut_v2)

    if not args.skip_ranote_extra:
        rn_v2 = extract_ranote_v2(raw_dir / "rn_extra", workers=4)
        print(f"[ranote_v2] {len(rn_v2)} hands", flush=True)
        candidates.extend(rn_v2)

    os_rows = extract_open_scores(raw_dir / "open-scores.zip")
    pm_rows = fetch_and_extract_pagemarks(raw_dir)
    print(f"[open_corpora] open_scores={len(os_rows)}, pagemarks={len(pm_rows)}", flush=True)
    candidates.extend(os_rows)
    candidates.extend(pm_rows)

    pv_t1, pv_t2 = extract_pianovam(raw_dir / "pianovam")
    print(f"[pianovam] Tier1_GT={len(pv_t1)}, Tier2_Auto={len(pv_t2)}", flush=True)
    candidates.extend(pv_t1)
    candidates.extend(pv_t2)

    # Open PIG + Lumikey + Scale reconstructed datasets
    lk_rows, lk_stats = extract_lumikey_pig_v2(raw_dir)
    print(f"[lumikey_pig] {len(lk_rows)} hands, stats={lk_stats}", flush=True)
    candidates.extend(lk_rows)

    # CC-BY-4.0 NIFC Humdrum Chopin First Editions & Polish Scores (**fing)
    nifc_rows, nifc_stats = extract_humdrum_nifc_v2(raw_dir)
    print(f"[nifc_humdrum_v2] {len(nifc_rows)} hands, stats={nifc_stats}", flush=True)
    candidates.extend(nifc_rows)

    # Gated plug-and-play sources
    candidates.extend(import_pig(args.pig_dir))
    check_pianovidr_access()
    candidates.extend(import_thumbset(args.thumbset_dir))
    candidates.extend(import_skypiano(args.skypiano_dir))

    # 3. Strict deduplication + eval motif masking + zero-leakage assertion
    final_train, dedup_stats = filter_and_dedup_against_eval(candidates, eval_rows)
    assert_zero_leakage(final_train, eval_rows)

    # Apply pure-physical & musical hygiene filter -> clean_train
    hygiene_stats: dict[str, dict[str, int]] = {}
    clean_train: list[dict] = []
    for r in final_train:
        src = r.get("source", "unknown")
        st = hygiene_stats.setdefault(src, {"kept_hands": 0, "dropped_hands": 0, "kept_labels": 0, "dropped_labels": 0})
        lbl_cnt = sum(1 for f in r["labels"][0] if f)
        ok, reason = is_clean_hand(r)
        if ok:
            st["kept_hands"] += 1
            st["kept_labels"] += lbl_cnt
            clean_train.append(r)
        else:
            st["dropped_hands"] += 1
            st["dropped_labels"] += lbl_cnt
            st[f"drop_{reason}"] = st.get(f"drop_{reason}", 0) + 1
    assert_zero_leakage(clean_train, eval_rows)
    print("Hygiene filter per source:", json.dumps(hygiene_stats, indent=2), flush=True)

    # Also attach other_hand_notes to frozen v1_dev & v1_test copies in v2/ (preserve existing byte-exact files!)
    def enrich_eval(rows: list[dict]) -> list[dict]:
        by_p = {}
        for r in rows:
            by_p.setdefault(piece_of(r), {})[r["hand"]] = r
        out = []
        for r in rows:
            pid = piece_of(r)
            other = "LH" if r["hand"] == "RH" else "RH"
            other_row = by_p[pid].get(other)
            out.append(
                {
                    **r,
                    "piece_id": pid,
                    "other_hand_notes": other_row["notes"] if other_row else None,
                }
            )
        return out

    dev_v2 = enrich_eval(v1_dev)
    test_v2 = enrich_eval(v1_test)

    train_sha = write_json(v2_dir / "train_v2.json", final_train)
    clean_sha = write_json(v2_dir / "train_v2_clean.json", clean_train)
    dev_path = v2_dir / "dev_v2.json"
    test_path = v2_dir / "test_v2.json"
    import hashlib
    dev_sha = hashlib.sha256(dev_path.read_bytes()).hexdigest() if dev_path.exists() else write_json(dev_path, dev_v2)
    test_sha = hashlib.sha256(test_path.read_bytes()).hexdigest() if test_path.exists() else write_json(test_path, test_v2)

    unlabeled_count = 0
    unlabeled_out = v2_dir / "pdmx_unlabeled.json"
    if unlabeled_out.exists():
        unlabeled_count = len(json.loads(unlabeled_out.read_bytes()))
    elif (cache_dir / "pdmx_unlabeled_index.json").exists():
        unlabeled_count = build_unlabeled_sequences(
            cache_dir / "pdmx_unlabeled_index.json",
            eval_rows + final_train,
            unlabeled_out,
            workers=args.workers,
        )

    by_src = Counter()
    hands_by_src = Counter()
    for r in clean_train:
        lbl = sum(1 for f in r["labels"][0] if f)
        by_src[r["source"]] += lbl
        hands_by_src[r["source"]] += 1

    summary = {
        "train": {
            "pieces": len({r["piece_id"] for r in final_train}),
            "hands": len(final_train),
            "notes": sum(len(r["notes"]) for r in final_train),
            "labels": sum(sum(map(bool, r["labels"][0])) for r in final_train),
            "sha256": train_sha,
        },
        "train_clean": {
            "pieces": len({r["piece_id"] for r in clean_train}),
            "hands": len(clean_train),
            "notes": sum(len(r["notes"]) for r in clean_train),
            "labels": sum(by_src.values()),
            "labelsBySource": dict(by_src),
            "handsBySource": dict(hands_by_src),
            "attackBreakdown": attack_breakdown(clean_train),
            "sha256": clean_sha,
        },
        "hygieneStats": hygiene_stats,
        "dedupStats": dedup_stats,
        "devSha256": dev_sha,
        "testSha256": test_sha,
        "unlabeledHands": unlabeled_count,
    }
    (v2_dir / "summary_clean.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(json.dumps(summary, indent=2), flush=True)


if __name__ == "__main__":
    main()
