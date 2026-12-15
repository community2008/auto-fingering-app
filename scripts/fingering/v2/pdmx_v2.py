"""Exhaustive PDMX v9 scanner for v2 training (open licenses, multi-part piano isolation, text audit, unlabeled index)."""

from __future__ import annotations

import csv
import io
import json
import re
import subprocess
import tarfile
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from xml.etree import ElementTree as ET
from zipfile import ZipFile

from common import validate_sequence

HERE = Path(__file__).resolve().parent
OPEN_LICENSES = {
    "publicdomain",
    "cc-zero",
    "cc-by",
    "cc-by-sa",
    "cc-by-nc",
    "cc-by-nc-sa",
}


def align_text_digits(xml_bytes: bytes) -> bytes | None:
    """Strict alignment of standalone 1-5 <words> digits (like scripts/fingering/audit_text.py)."""
    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError:
        return None
    if root.find(".//fingering") is not None:
        return None

    standalone_1_5 = 0
    other_numeric = 0
    aligned = 0
    for measure in root.iter("measure"):
        heads: dict[tuple[int, str], list[ET.Element]] = {}
        marks: dict[tuple[int, str], list[str]] = {}
        cursor = onset = 0
        for item in measure:
            duration = int(item.findtext("duration", "0") or 0)
            staff = item.findtext("staff", "1")
            if item.tag == "note":
                if item.find("chord") is None:
                    onset = cursor
                    cursor += duration
                if item.find("pitch") is not None:
                    heads.setdefault((onset, staff), []).append(item)
            elif item.tag == "backup":
                cursor -= duration
            elif item.tag == "forward":
                cursor += duration
            elif item.tag == "direction":
                tick = cursor + int(item.findtext("offset", "0") or 0)
                for words in item.findall("direction-type/words"):
                    value = (words.text or "").strip()
                    if re.fullmatch(r"[1-5]", value):
                        standalone_1_5 += 1
                        marks.setdefault((tick, staff), []).append(value)
                    elif re.fullmatch(r"[0-9]+", value):
                        other_numeric += 1
        for loc, values in marks.items():
            if len(values) != 1 or len(heads.get(loc, [])) != 1:
                continue
            note = heads[loc][0]
            if note.find("grace") is not None or note.find("tie[@type='stop']") is not None:
                continue
            notation = note.find("notations")
            if notation is None:
                notation = ET.SubElement(note, "notations")
            ET.SubElement(ET.SubElement(notation, "technical"), "fingering").text = values[0]
            aligned += 1

    # Require >= 10 aligned digits and >= 80% purity against non-finger integers (rejects figured bass)
    if aligned < 10 or standalone_1_5 / max(1, standalone_1_5 + other_numeric) < 0.80:
        return None
    return ET.tostring(root, encoding="utf-8")


def _run_node_extractor(xml_dir: Path, items: list[dict], workers: int = 8) -> list[dict]:
    def run_chunk(chunk: list[dict]) -> list[dict]:
        proc = subprocess.run(
            ["node", str(HERE / "read-musicxml-v2.mjs"), str(xml_dir), "5"],
            input=json.dumps(chunk),
            text=True,
            stdout=subprocess.PIPE,
            check=True,
        )
        out = []
        for line in proc.stdout.splitlines():
            if line.strip():
                out.append(json.loads(line))
        return out

    results: list[dict] = []
    chunks = [items[i::workers] for i in range(workers)]
    chunks = [c for c in chunks if c]
    with ThreadPoolExecutor(max_workers=workers) as ex:
        for res in ex.map(run_chunk, chunks):
            results.extend(res)
    return results


def scan_pdmx_v2(
    v1_dir: Path,
    out_dir: Path,
    workers: int = 12,
    max_unlabeled_xml: int = 4000,
) -> tuple[list[dict], list[dict], dict]:
    """
    Stream PDMX v9 mxl.tar.gz once:
      - Extract Tier 1 <fingering> piano scores across all open licenses.
      - Extract Tier 3 <words> numeric fingerings (for ablation).
      - Save up to max_unlabeled_xml clean deduplicated solo piano scores for self-training ablation.
    """
    csv_path = v1_dir / "PDMX.csv"
    tar_path = v1_dir / "mxl.tar.gz"
    if not csv_path.exists() or not tar_path.exists():
        raise FileNotFoundError("Missing PDMX.csv or mxl.tar.gz in " + str(v1_dir))

    meta_by_mxl: dict[str, dict] = {}
    with csv_path.open(encoding="utf-8", newline="") as f:
        for row in csv.DictReader(f):
            lic = (row.get("license") or "").strip().lower()
            if lic not in OPEN_LICENSES:
                continue
            if row.get("subset:all_valid") != "True":
                continue
            if row.get("license_conflict") == "True":
                continue
            mxl_rel = (row.get("mxl") or "").removeprefix("./")
            key = Path(row.get("metadata") or "").stem
            if mxl_rel and re.fullmatch(r"[0-9]+", key):
                meta_by_mxl[mxl_rel] = {
                    "id": key,
                    "license": lic,
                    "tracks": row.get("tracks", ""),
                    "title": (row.get("title") or row.get("song_name") or "").strip(),
                    "dedup": row.get("subset:rated_deduplicated") == "True"
                    or row.get("subset:deduplicated") == "True",
                    "has_ann": row.get("has_annotations") == "True",
                }

    print(f"PDMX v2 eligible metadata rows: {len(meta_by_mxl)}", flush=True)
    counts = {"scanned": 0, "fing_candidates": 0, "text_candidates": 0, "unlabeled_saved": 0}
    unlabeled_dir = out_dir / "pdmx_unlabeled_xml"
    unlabeled_dir.mkdir(parents=True, exist_ok=True)
    unlabeled_meta: list[dict] = []

    with tempfile.TemporaryDirectory(dir=out_dir, prefix=".pdmx_v2-") as tmp:
        tmp_path = Path(tmp)
        fing_dir = tmp_path / "fing"
        text_dir = tmp_path / "text"
        fing_dir.mkdir()
        text_dir.mkdir()

        fing_items: list[dict] = []
        text_items: list[dict] = []

        with tarfile.open(tar_path, "r|gz") as tar:
            for member in tar:
                if not member.isfile() or member.name not in meta_by_mxl:
                    continue
                counts["scanned"] += 1
                info = meta_by_mxl[member.name]
                key = info["id"]
                if member.size > 16_000_000:
                    continue
                raw = tar.extractfile(member).read()
                try:
                    with ZipFile(io.BytesIO(raw)) as z:
                        for f_info in z.infolist():
                            fn = f_info.filename
                            if fn.startswith("META-INF/") or not fn.endswith((".xml", ".musicxml")):
                                continue
                            if f_info.file_size > 40_000_000:
                                break
                            xml = z.read(f_info)
                            has_two_staves = b"<staves>2</staves>" in xml
                            is_two_part_piano = (
                                xml.count(b"<part id=") == 2
                                and b"<midi-program>" in xml
                                and any(f"<midi-program>{k}</midi-program>".encode() in xml for k in range(1, 9))
                            )
                            if not has_two_staves and not (is_two_part_piano and b"<fingering" in xml):
                                break
                            if b"<fingering" in xml:
                                p = fing_dir / f"{key}.musicxml"
                                p.write_bytes(xml)
                                fing_items.append({"id": key, "path": str(p), **info})
                                counts["fing_candidates"] += 1
                            elif has_two_staves and b"<words" in xml and b">1<" in xml:
                                aligned_xml = align_text_digits(xml)
                                if aligned_xml is not None:
                                    p = text_dir / f"{key}.musicxml"
                                    p.write_bytes(aligned_xml)
                                    text_items.append({"id": key, "path": str(p), **info})
                                    counts["text_candidates"] += 1
                            elif (
                                has_two_staves
                                and counts["unlabeled_saved"] < max_unlabeled_xml
                                and info["dedup"]
                                and info["tracks"] == "0"
                                and b"<midi-program>1</midi-program>" in xml
                                and xml.count(b"<part id=") == 1
                            ):
                                up = unlabeled_dir / f"{key}.musicxml"
                                if not up.exists():
                                    up.write_bytes(xml)
                                unlabeled_meta.append({"id": key, "path": str(up), **info})
                                counts["unlabeled_saved"] += 1
                            break
                except Exception:
                    continue

        print(
            f"PDMX v2 candidates: fing={len(fing_items)}, text={len(text_items)}, unlabeled={len(unlabeled_meta)}",
            flush=True,
        )
        fing_parsed = _run_node_extractor(fing_dir, fing_items, workers=workers)
        text_parsed = _run_node_extractor(text_dir, text_items, workers=workers)

    meta_by_id = {x["id"]: x for x in meta_by_mxl.values()}

    def flatten(parsed: list[dict], source: str, tier: int) -> list[dict]:
        rows: list[dict] = []
        for entry in parsed:
            key = entry["id"]
            info = meta_by_id.get(key, {})
            for part in entry["parts"]:
                for h in part["hands"]:
                    pid = f"pdmx_{h['piece_id']}"
                    row = {
                        "name": f"pdmx_{h['name']}",
                        "piece_id": pid,
                        "cat": "train",
                        "hand": h["hand"],
                        "sec": h["sec"],
                        "notes": h["notes"],
                        "labels": h["labels"],
                        "source": source,
                        "tier": tier,
                        "domain": "score",
                        "license": info.get("license", "unknown"),
                        "title": info.get("title", ""),
                        "raw_id": key,
                    }
                    validate_sequence(row)
                    rows.append(row)
        return rows

    tier1_rows = flatten(fing_parsed, "pdmx_v2", 1)
    tier3_rows = flatten(text_parsed, "pdmx_text", 3)
    (out_dir / "pdmx_unlabeled_index.json").write_text(json.dumps(unlabeled_meta))
    return tier1_rows, tier3_rows, counts


if __name__ == "__main__":
    import sys

    v1 = Path(sys.argv[1] if len(sys.argv) > 1 else ".scratch/fingering")
    out = v1 / "v2" / "cache"
    out.mkdir(parents=True, exist_ok=True)
    t1, t3, stats = scan_pdmx_v2(v1, out)
    print("PDMX v2 stats:", stats)
    print("Tier1 hands:", len(t1), "labels:", sum(sum(map(bool, r["labels"][0])) for r in t1))
    print("Tier3 hands:", len(t3), "labels:", sum(sum(map(bool, r["labels"][0])) for r in t3))
