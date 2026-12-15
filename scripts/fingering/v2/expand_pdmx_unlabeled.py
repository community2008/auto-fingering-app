"""Expand unlabeled solo-piano PDMX extraction up to 14,000 deduplicated open-license XMLs."""

from __future__ import annotations

import argparse
import io
import json
import os
import re
import tarfile
from pathlib import Path
from zipfile import ZipFile

from build_corpus_v2 import build_unlabeled_sequences
from common import assert_zero_leakage
from pdmx_v2 import OPEN_LICENSES


def extract_unlabeled_xmls(
    v1_dir: Path,
    cache_dir: Path,
    max_xml: int = 14000,
) -> Path:
    import csv

    csv_path = v1_dir / "PDMX.csv"
    tar_path = v1_dir / "mxl.tar.gz"
    if not csv_path.exists() or not tar_path.exists():
        raise FileNotFoundError(f"Missing PDMX.csv or mxl.tar.gz in {v1_dir}")

    meta_by_mxl: dict[str, dict] = {}
    with csv_path.open(encoding="utf-8", newline="") as f:
        for row in csv.DictReader(f):
            lic = (row.get("license") or "").strip().lower()
            if lic not in OPEN_LICENSES:
                continue
            if row.get("subset:all_valid") != "True" or row.get("license_conflict") == "True":
                continue
            if row.get("tracks", "") != "0":
                continue
            dedup = (
                row.get("subset:rated_deduplicated") == "True"
                or row.get("subset:deduplicated") == "True"
            )
            if not dedup:
                continue
            mxl_rel = (row.get("mxl") or "").removeprefix("./")
            key = Path(row.get("metadata") or "").stem
            if mxl_rel and re.fullmatch(r"[0-9]+", key):
                meta_by_mxl[mxl_rel] = {
                    "id": key,
                    "license": lic,
                    "tracks": "0",
                    "title": (row.get("title") or row.get("song_name") or "").strip(),
                    "dedup": True,
                }

    print(f"Eligible deduplicated tracks=0 open-license PDMX rows: {len(meta_by_mxl)}", flush=True)
    old_dir = cache_dir / "pdmx_unlabeled_xml"
    out_xml_dir = cache_dir / "pdmx_unlabeled_xml_14k"
    out_xml_dir.mkdir(parents=True, exist_ok=True)
    index_path = cache_dir / "pdmx_unlabeled_index_14k.json"

    unlabeled_meta: list[dict] = []
    seen_ids: set[str] = set()
    scanned = 0

    with tarfile.open(tar_path, "r|gz") as tar:
        for member in tar:
            if len(unlabeled_meta) >= max_xml:
                break
            if not member.isfile() or member.name not in meta_by_mxl:
                continue
            scanned += 1
            info = meta_by_mxl[member.name]
            key = info["id"]
            if key in seen_ids or member.size > 16_000_000:
                continue

            up = out_xml_dir / f"{key}.musicxml"
            old_up = old_dir / f"{key}.musicxml"
            if up.exists():
                unlabeled_meta.append({"id": key, "path": str(up), **info})
                seen_ids.add(key)
                continue
            if old_up.exists():
                try:
                    os.link(old_up, up)
                except OSError:
                    up.write_bytes(old_up.read_bytes())
                unlabeled_meta.append({"id": key, "path": str(up), **info})
                seen_ids.add(key)
                continue

            f_obj = tar.extractfile(member)
            if f_obj is None:
                continue
            raw = f_obj.read()
            try:
                with ZipFile(io.BytesIO(raw)) as z:
                    for f_info in z.infolist():
                        fn = f_info.filename
                        if fn.startswith("META-INF/") or not fn.endswith((".xml", ".musicxml")):
                            continue
                        if f_info.file_size > 40_000_000:
                            break
                        xml = z.read(f_info)
                        if (
                            b"<fingering" not in xml
                            and b"<staves>2</staves>" in xml
                            and b"<midi-program>1</midi-program>" in xml
                            and xml.count(b"<part id=") == 1
                        ):
                            up.write_bytes(xml)
                            unlabeled_meta.append({"id": key, "path": str(up), **info})
                            seen_ids.add(key)
                        break
            except Exception:
                continue

    index_path.write_text(json.dumps(unlabeled_meta, separators=(",", ":")), encoding="utf-8")
    print(f"Scanned {scanned} tar entries -> saved {len(unlabeled_meta)} XMLs -> {index_path}", flush=True)
    return index_path


def main() -> None:
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--v1-dir", type=Path, default=Path(".scratch/fingering"))
    cli.add_argument("--v2-dir", type=Path, default=Path(".scratch/fingering/v2"))
    cli.add_argument("--max-xml", type=int, default=14000)
    cli.add_argument("--workers", type=int, default=32)
    args = cli.parse_args()

    cache_dir = args.v2_dir / "cache"
    cache_dir.mkdir(parents=True, exist_ok=True)
    index_path = extract_unlabeled_xmls(args.v1_dir, cache_dir, max_xml=args.max_xml)

    eval_rows: list[dict] = []
    for p in (
        args.v2_dir / "dev_v2.json",
        args.v2_dir / "test_v2.json",
        args.v1_dir / "abc.json",
        args.v1_dir / "mut.json",
        args.v1_dir / "chopin.json",
    ):
        if p.exists():
            eval_rows.extend(json.loads(p.read_bytes()))

    train_rows = json.loads((args.v2_dir / "train_v2_clean.json").read_bytes())
    forbidden_rows = eval_rows + train_rows
    out_path = args.v2_dir / "pdmx_unlabeled_14k.json"
    items_cnt = len(json.loads(index_path.read_bytes()))
    n_hands = build_unlabeled_sequences(
        index_path,
        forbidden_rows=forbidden_rows,
        out_path=out_path,
        workers=args.workers,
        limit=items_cnt,
    )
    unl_rows = json.loads(out_path.read_bytes())
    assert_zero_leakage(unl_rows, eval_rows)
    print(f"Built {n_hands} deduplicated unlabeled solo-piano hands -> {out_path} (zero leakage verified)", flush=True)


if __name__ == "__main__":
    main()
