"""Build the exact sequence-model splits. No NumPy or PyTorch is needed."""

import hashlib
import json
from collections import Counter
from itertools import groupby
from pathlib import Path

from pdmx import annotations, mask_shared

LOCK = Path(__file__).with_name("dataset-v1.json")
SOURCES = ("mutopia", "ranote", "pdmx")
PARTS = ("train", "dev", "test")


def piece(row):
    return row["name"].rsplit("-", 1)[0]


def validate(row):
    """Each digit aligns to one distinct attack, including unmarked notes (0)."""
    name, hand = row["name"], row["hand"]
    notes, labels = row["notes"], row["labels"]
    if hand not in ("RH", "LH") or not name.endswith("-" + hand) or not row["sec"] > 0:
        raise ValueError(f"Invalid hand or time base in {name}")
    if len(labels) != 1 or len(labels[0]) != len(notes) or not any(labels[0]):
        raise ValueError(f"Missing or unaligned annotations in {name}")
    previous = (-1, -1)
    for (tick, duration, pitch), digit in zip(notes, labels[0], strict=True):
        if (
            not all(type(x) is int for x in (tick, duration, pitch, digit))
            or tick < 0
            or duration <= 0
            or not 21 <= pitch <= 108
            or not 0 <= digit <= 5
            or (tick, pitch) <= previous
        ):
            raise ValueError(f"Invalid or duplicate attack in {name} at {tick}")
        previous = tick, pitch


def assemble(folder):
    """Keep both hands together and remove labels shared with the comparison scores."""

    def read(name):
        return json.loads((folder / f"{name}.json").read_bytes())

    historical = [row for name in ("abc", "mut", "chopin") for row in read(name)]
    owners = {piece(row): "historical" for row in historical}
    parts = {name: [] for name in PARTS}
    seen = set()

    def add(source, filename, splits):
        for row in read(filename):
            part = row["cat"]
            if part not in splits:
                raise ValueError(f"Unexpected partition in {filename}")
            validate(row)
            if owners.setdefault(piece(row), part) != part:
                raise ValueError(f"{piece(row)} appears in multiple partitions")
            if row["name"] in seen:
                raise ValueError(f"Duplicate sequence {row['name']}")
            seen.add(row["name"])
            parts[part].append({**row, "source": source})

    add("mutopia", "complete", ("train", "dev"))
    for source in ("ranote", "pdmx"):
        for part in PARTS:
            add(source, f"{source}-{part}", (part,))

    # The overlap check reads pitches only. No held-out label or generated
    # fingering may enter the training batches or checkpoint selection.
    before = annotations(parts["train"])
    parts["train"] = mask_shared(
        parts["train"], parts["dev"] + parts["test"] + historical
    )
    print(
        "Training labels before masking:",
        before,
        "masked:",
        before - annotations(parts["train"]),
    )
    return parts


def describe(rows, digest):
    counts = Counter()
    for row in rows:
        counts[row["source"]] += sum(map(bool, row["labels"][0]))
    return {
        "scores": len({piece(row) for row in rows}),
        "hands": len(rows),
        "notes": sum(len(row["notes"]) for row in rows),
        "labels": sum(counts.values()),
        "labelsBySource": dict(counts),
        "sha256": digest,
    }


def export(folder):
    """Write a deterministic release candidate into a staging folder."""
    report = {}
    for part, rows in assemble(folder).items():
        payload = (
            json.dumps(rows, sort_keys=True, separators=(",", ":")).encode() + b"\n"
        )
        (folder / f"sequence-{part}.json").write_bytes(payload)
        report[part] = describe(rows, hashlib.sha256(payload).hexdigest())
    return report


def read_split(folder, part, expected):
    path = folder / f"sequence-{part}.json"
    payload = path.read_bytes()
    digest = hashlib.sha256(payload).hexdigest()
    if digest != expected["sha256"]:
        raise ValueError(
            f"Unexpected SHA-256 for {path}: {digest}. Check {LOCK.name} and rebuild."
        )
    rows = json.loads(payload)
    actual = describe(rows, digest)
    if actual != expected:
        raise ValueError(
            f"Unexpected dataset in {path} (expected {LOCK.name}). Got {actual}"
        )
    return rows


def verify(folder):
    expected = json.loads(LOCK.read_bytes())
    for part in PARTS:
        stats = expected[part]
        read_split(folder, part, stats)
        sources = ", ".join(f"{key} {n}" for key, n in stats["labelsBySource"].items())
        print(
            f"sequence-{part}.json: {stats['scores']} scores, {stats['hands']} hands, "
            f"{stats['notes']} notes, {stats['labels']} labels ({sources}), SHA-256 OK"
        )


def corpus(folder, sources=SOURCES):
    """Training reads only train and dev. Support the earlier individual extractors."""
    if any((folder / f"sequence-{part}.json").exists() for part in PARTS):
        expected = json.loads(LOCK.read_bytes())
        train = read_split(folder, "train", expected["train"])
        dev = read_split(folder, "dev", expected["dev"])
    else:
        parts = assemble(folder)
        train, dev = parts["train"], parts["dev"]
    train = [row for row in train if row["source"] in sources]
    for title, rows in (("Training", train), ("Validation", dev)):
        print(
            title,
            "hands, notes, labels",
            len(rows),
            sum(len(row["notes"]) for row in rows),
            annotations(rows),
        )
    return train, dev


def annotation_counts(rows):
    """Match evaluate.mjs's breakdown, including unlabelled notes in the held set."""
    counts = Counter()
    for row in rows:
        last_end = 0
        notes = zip(row["notes"], row["labels"][0], strict=True)
        for tick, group in groupby(notes, key=lambda pair: pair[0][0]):
            active = list(group)
            kind = (
                "chord"
                if len(active) > 1
                else "over held notes"
                if last_end > tick
                else "single"
            )
            counts[row["hand"], kind] += sum(bool(label) for _, label in active)
            last_end = max(last_end, max(n[0] + n[1] for n, _ in active))
    return counts
