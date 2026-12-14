"""Read notes and printed fingerings from selected CC BY 4.0 RANOTE editions."""

import argparse
import csv
import hashlib
import json
import re
import subprocess
import time
from bisect import bisect_right
from collections import defaultdict
from pathlib import Path
from xml.etree import ElementTree as ET

# Tick grid covers the binary subdivisions and triplets of these etudes.
PPQ = 96


def fingers(svg):
    """Read single, unambiguous printed digits using the score's note IDs."""
    labels = defaultdict(list)
    # Each engraved page has its own SVG root and coordinate system.
    for measure in ET.fromstring("<pages>" + svg + "</pages>").iter():
        if measure.get("class") != "measure":
            continue
        columns = defaultdict(list)
        staves = [g for g in measure if g.get("class") == "staff"]
        for staff, group in enumerate(staves):
            for note in group.iter():
                if note.get("class") != "note":
                    continue
                head = note.find("./*[@class='notehead']/*")
                if head is None:
                    continue
                # Verovio centres digits but left-aligns noteheads. E0A2 (whole)
                # is wider than the half and quarter glyphs at this scale.
                half_width = 145 if head.get("href", "").startswith("#E0A2-") else 113
                pos = re.match(
                    r"translate\((\d+), (\d+)\) scale\(0\.72, 0\.72\)",
                    head.get("transform", ""),
                )
                if pos:
                    columns[int(pos[1]) + half_width].append(
                        (int(pos[2]), staff, note.get("id"))
                    )
        digits = defaultdict(list)
        for mark in measure:
            if mark.get("class") != "fing" or not len(mark):
                continue
            value = "".join(mark.itertext()).strip()
            if not re.fullmatch("[1-5]", value):
                continue
            x, y = int(mark[0].get("x")), int(mark[0].get("y"))
            group = columns[x]
            if not group:
                continue
            nearest = sorted((abs(h - y), staff, uid) for h, staff, uid in group)
            distance, target, _ = nearest[0]
            if any(d == distance and staff != target for d, staff, _ in nearest):
                continue
            digits[x, target].append((y, int(value)))
        for (x, staff), marks in digits.items():
            # Refuse partial stacks. A complete stack follows the vertical
            # order of the notes, including the opposite order in the LH.
            chord = sorted((h, uid) for h, s, uid in columns[x] if s == staff)
            values = [f for _, f in sorted(marks)]
            if len(chord) != len(values) or values != sorted(
                set(values), reverse=staff == 0
            ):
                continue
            for (_, uid), value in zip(chord, values):
                labels[uid].append(value)
    return {uid: digits[0] for uid, digits in labels.items() if len(digits) == 1}


def hands(key, data, labels):
    """Keep written measures once and collapse repeated visits and unisons."""
    bars = data["measures"]
    starts = [b["q"] for b in bars] + [data["end"]]
    written = set()
    offsets = []
    skip = 0.0
    for i, bar in enumerate(bars):
        repeated = bar["id"] in written
        offsets.append(None if repeated else skip)
        if repeated:
            skip += starts[i + 1] - starts[i]
        written.add(bar["id"])
    events = {1: {}, 2: {}}
    for n in data["notes"]:
        # Beyer duets put the teacher's accompaniment on additional staves.
        if n["s"] not in events:
            continue
        offset = offsets[bisect_right(starts, n["q"]) - 1]
        if offset is None:
            continue
        t = round((n["q"] - offset) * PPQ)
        d = max(1, round(n["d"] * PPQ))
        notes = events[n["s"]]
        dur, f = notes.get((t, n["p"]), (0, 0))
        notes[t, n["p"]] = (max(dur, d), f or labels.get(n["id"], 0))
    result = []
    for hand, notes in zip(("RH", "LH"), events.values()):
        seq = sorted(notes.items())
        result.append(
            {
                "name": key + "-" + hand,
                "hand": hand,
                "sec": 0.5 / PPQ,
                "notes": [[t, d, p] for (t, p), (d, _) in seq],
                "labels": [[f for _, (_, f) in seq]],
            }
        )
    return result


def read(folder: Path, key: str):
    try:
        svg = (folder / f"{key}.svg").read_text(encoding="utf-8")
        notes = json.loads((folder / f"{key}.json").read_bytes())
        return hands(key, notes, fingers(svg))
    except (ET.ParseError, ValueError, KeyError, IndexError, TypeError) as error:
        raise ValueError(
            f"Invalid RANOTE data for {key} in {folder}: {error}"
        ) from error


def digest(pair):
    data = json.dumps(pair, sort_keys=True, separators=(",", ":")).encode()
    return hashlib.sha256(data).hexdigest()


def split_for(key):
    if not re.fullmatch(r"(czerny-op(299|599|849)|beyer-op101|hanon)-[0-9]{3}", key):
        raise ValueError(f"Unexpected RANOTE score key: {key}")
    if key.startswith("czerny-op849-"):
        return "test"
    return "dev" if int(key[-3:]) % 9 == 0 else "train"


def fetch(folder, key, version):
    """Cache the two public score files only. Do not execute page or SVG scripts."""
    folder.mkdir(exist_ok=True)
    for suffix, name in (("json", "notes.json"), ("svg", "score-1100.svg")):
        file = folder / f"{key}.{suffix}"
        if not file.exists():
            url = f"https://ranote.zzxxccvv.com/scores/{key}/{name}?v={version}"
            data = subprocess.check_output(
                [
                    "curl",
                    "-fsS",
                    "--compressed",
                    "--retry",
                    "2",
                    "--retry-delay",
                    "10",
                    "--max-time",
                    "60",
                    "--max-filesize",
                    "10000000",
                    url,
                ]
            )
            if not data or len(data) >= 10_000_000:
                raise ValueError(name)
            partial = file.with_suffix(file.suffix + ".part")
            partial.write_bytes(data)
            partial.replace(file)
            time.sleep(1)


def build(directory, download, *, output=None):
    folder = directory / "rn"
    groups = {"train": [], "dev": [], "test": []}
    seen = set()
    with Path(__file__).with_suffix(".tsv").open(encoding="utf-8") as src:
        rows = list(csv.DictReader(src, delimiter="\t"))
        for index, row in enumerate(rows, 1):
            key, split = row["key"], row["split"]
            if key in seen or split != split_for(key):
                raise ValueError(f"Duplicate or misplaced score: {key}")
            if not re.fullmatch("[a-f0-9]+", row["version"]):
                raise ValueError(f"Unexpected RANOTE version for {key}")
            seen.add(key)
            if download:
                fetch(folder, key, row["version"])
            pair = read(folder, key)
            if digest(pair) != row["sha256"]:
                raise ValueError(
                    f"Score data changed for {key} in {folder}. Check the edition and extracted fingerings."
                )
            groups[split].extend(
                {**e, "cat": split} for e in pair if any(e["labels"][0])
            )
            if download and (index % 10 == 0 or index == len(rows)):
                print(f"RANOTE verified {index}/{len(rows)}", flush=True)
    for split, rows in groups.items():
        path = (output or directory) / f"ranote-{split}.json"
        path.write_text(json.dumps(rows, separators=(",", ":")))
        print(
            path.name,
            len(rows),
            sum(len(e["notes"]) for e in rows),
            sum(sum(map(bool, e["labels"][0])) for e in rows),
        )


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("directory", type=Path)
    cli.add_argument(
        "--fetch",
        action="store_true",
        help="Download missing CC BY 4.0 score data into directory/rn",
    )
    args = cli.parse_args()
    build(args.directory, args.fetch)
