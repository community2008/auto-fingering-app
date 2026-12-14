"""Optional audit of two CC0 Bach scores. Text marks never enter training or the app."""

import argparse
import json
import re
import tempfile
from collections import defaultdict
from pathlib import Path
from xml.etree import ElementTree as ET

from pdmx import annotations, mask_shared, parse, scan, select_scores

SCORES = {"3629956", "3646826"}


def align_digits(score):
    """Only use a single digit with one notehead on that staff at that time."""
    for measure in score.iter("measure"):
        heads = defaultdict(list)
        marks = defaultdict(list)
        cursor = onset = 0
        for item in measure:
            duration = int(item.findtext("duration", "0"))
            staff = item.findtext("staff", "1")
            if item.tag == "note":
                if item.find("chord") is None:
                    onset = cursor
                    cursor += duration
                if item.find("pitch") is not None:
                    heads[onset, staff].append(item)
            elif item.tag == "backup":
                cursor -= duration
            elif item.tag == "forward":
                cursor += duration
            elif item.tag == "direction":
                tick = cursor + int(item.findtext("offset", "0"))
                for words in item.findall("direction-type/words"):
                    value = (words.text or "").strip()
                    if re.fullmatch("[1-5]", value):
                        marks[tick, staff].append(value)
        for location, values in marks.items():
            if len(values) != 1 or len(heads[location]) != 1:
                continue
            note = heads[location][0]
            if (
                note.find("grace") is not None
                or note.find("tie[@type='stop']") is not None
            ):
                continue
            notation = note.find("notations")
            if notation is None:
                notation = ET.SubElement(note, "notations")
            ET.SubElement(
                ET.SubElement(notation, "technical"), "fingering"
            ).text = values[0]


def audit(folder):
    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        ids = scan(folder, Path(tmp), SCORES, required_tag=b"<words")
        for key in ids:
            path = Path(tmp) / (key + ".musicxml")
            tree = ET.parse(path)
            if tree.find(".//fingering") is not None:
                raise ValueError("Expected text-only scores")
            align_digits(tree)
            tree.write(path, encoding="utf-8")
        pairs = parse(tmp, ids, 2)

    # The model has already been trained. Mask shared runs on this side.
    names = ["complete", "abc", "mut", "chopin"]
    for source in ("pdmx", "ranote"):
        names.extend(source + "-" + part for part in ("train", "dev", "test"))
    refs = [
        e
        for name in names
        for e in json.loads((folder / (name + ".json")).read_bytes())
    ]
    if set(select_scores(pairs, refs)) != SCORES:
        raise ValueError("Missing or overlapping text-only score")
    rows = mask_shared([e for key in ids for e in pairs[key]], refs)
    if annotations(rows) != 1727:
        raise ValueError("Unexpected text label count")
    (folder / "text.json").write_text(json.dumps(rows))
    print("Exploratory labels after masking", annotations(rows))


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("directory", type=Path)
    audit(cli.parse_args().directory)
