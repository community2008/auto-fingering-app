"""Prepare a reviewed subset of PDMX v9. No score is bundled in the application."""

import argparse
import csv
import hashlib
import io
import itertools
import json
import re
import subprocess
import tarfile
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from zipfile import ZipFile

from archives import verify

HERE = Path(__file__).resolve().parent


def eligible(row):
    return (
        row["license"] in ("publicdomain", "cc-zero")
        and row["license_conflict"] == "False"
        and row["subset:no_license_conflict"] == "True"
        and row["subset:all_valid"] == "True"
        and row["tracks"] == "0"
    )


def scan(folder, out, keep=None, required_tag=b"<fingering"):
    """Never extract archives to disk. Write only selected XML with checked IDs."""
    for name in ("PDMX.csv", "mxl.tar.gz"):
        verify(folder / name, name)
    with (folder / "PDMX.csv").open(encoding="utf-8", newline="") as f:
        selected = {
            row["mxl"].removeprefix("./"): Path(row["metadata"]).stem
            for row in csv.DictReader(f)
            if eligible(row)
        }
    print(f"PDMX eligible metadata rows: {len(selected)}", flush=True)
    ids = []
    with tarfile.open(folder / "mxl.tar.gz", "r|gz") as tar:
        for member in tar:
            if not member.isfile() or member.name not in selected:
                continue
            key = selected[member.name]
            if keep is not None and key not in keep:
                continue
            if not re.fullmatch(r"[0-9]+", key) or member.size > 16_000_000:
                raise ValueError(member.name)
            with ZipFile(io.BytesIO(tar.extractfile(member).read())) as z:
                for file in z.infolist():
                    path = file.filename
                    if path.startswith("META-INF/") or not path.endswith(
                        (".xml", ".musicxml")
                    ):
                        continue
                    if file.file_size > 40_000_000:
                        raise ValueError(path)
                    xml = z.read(file)
                    if (
                        required_tag in xml
                        and b"<staves>2</staves>" in xml
                        and b"<midi-program>1</midi-program>" in xml
                        and xml.count(b"<part id=") == 1
                    ):
                        (out / (key + ".musicxml")).write_bytes(xml)
                        ids.append(key)
                    break
    if len(ids) != len(set(ids)):
        raise ValueError("Duplicate score IDs")
    return sorted(ids)


def parse(folder, ids, workers):
    def run(group):
        command = ["node", str(HERE / "read-pdmx.mjs"), str(folder)]
        result = subprocess.run(
            command,
            input=json.dumps(group),
            text=True,
            stdout=subprocess.PIPE,
            check=True,
        )
        return [json.loads(row) for row in result.stdout.splitlines()]

    with ThreadPoolExecutor(max_workers=workers) as executor:
        groups = [ids[n::workers] for n in range(workers)]
        return dict(pair for result in executor.map(run, groups) for pair in result)


def motifs(example, length=20):
    """Fingerprint ordered note intervals, independent of key, hand and tempo."""
    pitches = [n[2] for n in example["notes"]]
    steps = bytes(128 + b - a for a, b in itertools.pairwise(pitches))
    return [steps[i : i + length - 1] for i in range(len(pitches) - length + 1)]


def annotations(pair):
    return sum(sum(map(bool, e["labels"][0])) for e in pair)


def select_scores(corpus, references):
    """Keep one edition, preferring a higher annotation count. Split both hands together."""

    def fingerprint(pair):
        return {m for row in pair for m in motifs(row, 13)}

    # Compare distinct interval sequences to catch copies and transpositions.
    # A single shared accompaniment pattern does not make two works identical.
    by_piece = {}
    for row in references:
        if len(row["notes"]) >= 40:
            by_piece.setdefault(row["name"].rsplit("-", 1)[0], []).append(row)
    known = [fingerprint(pair) for pair in by_piece.values()]
    accepted = {}
    for key in sorted(corpus, key=lambda k: (-annotations(corpus[k]), k)):
        pair = corpus[key]
        fp = fingerprint(pair)
        if not fp or not annotations(pair):
            continue
        if any(len(fp & prev) >= 0.30 * min(len(fp), len(prev)) for prev in known):
            continue
        accepted[key] = pair
        known.append(fp)
    return accepted


def mask_shared(training, references):
    """Withhold annotations in runs also found in held-out or comparison scores."""
    # Protect whole short exercises, and any 20 consecutive pitches of longer
    # works, even if the run appears transposed or at another tempo.
    hidden = {}
    for e in references:
        length = min(20, len(e["notes"]))
        if length >= 13:
            # Protect transpositions, hand reflection and time reversal.
            reserved = hidden.setdefault(length, set())
            for m in motifs(e, length):
                reflected = bytes(256 - i for i in m)
                reserved.update((m, m[::-1], reflected, reflected[::-1]))
    rows = []
    for e in training:
        labels = e["labels"][0].copy()
        for length, reserved in hidden.items():
            for i, m in enumerate(motifs(e, length)):
                if m in reserved:
                    labels[i : i + length] = [0] * length
        if any(labels):
            rows.append({**e, "labels": [labels]})
    return rows


def split_for(key):
    # Set aside 1/8 of scores for validation and 1/8 for a final test.
    bucket = hashlib.sha256(key.encode()).digest()[0] % 8
    return {0: "test", 1: "dev"}.get(bucket, "train")


def read_manifest(path):
    with path.open(encoding="utf-8") as src:
        manifest = {}
        for row in csv.DictReader(src, delimiter="\t"):
            key = row["id"]
            if (
                key in manifest
                or not re.fullmatch(r"[0-9]+", key)
                or row["split"] not in ("overlap", split_for(key))
            ):
                raise ValueError(f"Duplicate or misplaced score: {key}")
            manifest[key] = row["split"]
    return manifest


def inventory(folder):
    """Recreate the review pool, including scores outside the approved manifest."""
    manifest = read_manifest(HERE / "pdmx.tsv")
    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        ids = scan(folder, Path(tmp))
        counts = {
            key: (Path(tmp) / f"{key}.musicxml").read_bytes().count(b"<fingering")
            for key in ids
        }
    if missing := manifest.keys() - counts.keys():
        raise ValueError(f"Missing candidates: {sorted(missing)}")
    rows = []
    with (folder / "PDMX.csv").open(encoding="utf-8", newline="") as f:
        for row in csv.DictReader(f):
            key = Path(row["metadata"]).stem
            if key in counts and eligible(row):
                rows.append(
                    {
                        "id": key,
                        "tags": counts[key],
                        "license": row["license"],
                        "title": row["title"],
                        "composer": row["composer_name"],
                        "song": row["song_name"],
                        "artist": row["artist_name"],
                        "decision": manifest.get(key, "not selected"),
                    }
                )
    rows.sort(key=lambda r: (-r["tags"], r["id"]))
    report = folder / "candidate-scores.json"
    report.write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")
    print(report, len(rows), "scores,", sum(counts.values()), "fingering tags")


def build(folder, workers, *, output=None):
    destination = output or folder
    manifest = read_manifest(HERE / "pdmx.tsv")
    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        ids = scan(folder, Path(tmp), manifest)
        if set(ids) != set(manifest):
            raise ValueError("Missing or ineligible PDMX scores")
        print(f"Reading {len(ids)} reviewed MusicXML scores", flush=True)
        pairs = parse(tmp, ids, workers)
    refs = [
        e
        for name in (
            "complete",
            "abc",
            "mut",
            "chopin",
            "ranote-train",
            "ranote-dev",
            "ranote-test",
        )
        for e in json.loads((destination / (name + ".json")).read_bytes())
    ]
    # Recompute all exclusions from the notes. Only then compare with the
    # reviewed snapshot, so changes to de-duplication cannot silently leak in.
    accepted = select_scores(pairs, refs)
    expected = {key for key, split in manifest.items() if split != "overlap"}
    if changed := expected ^ accepted.keys():
        raise ValueError(f"Unexpected score overlap: {sorted(changed)}")
    print(f"PDMX after overlap removal: {len(accepted)} of {len(ids)}")
    for split in ("train", "dev", "test"):
        keys = [k for k in ids if manifest[k] == split]
        rows = [
            {**e, "cat": split}
            for k in keys
            for e in accepted[k]
            if any(e["labels"][0])
        ]
        path = destination / f"pdmx-{split}.json"
        path.write_text(json.dumps(rows, separators=(",", ":")))
        print(
            path.name,
            len(keys),
            len(rows),
            sum(len(e["notes"]) for e in rows),
            annotations(rows),
        )


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("directory", type=Path)
    cli.add_argument("--workers", type=int, default=2)
    cli.add_argument(
        "--inventory",
        action="store_true",
        help="List all eligible marked piano scores for review, without building the splits",
    )
    opts = cli.parse_args()
    if opts.inventory:
        inventory(opts.directory)
    else:
        build(opts.directory, opts.workers)
