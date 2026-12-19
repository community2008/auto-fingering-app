"""Extract only the pinned, enumerated training and evaluation files. No LilyPond execution."""

import argparse
import csv
import json
import re
from pathlib import Path
from zipfile import ZipFile

import ly.document
import ly.music
import ly.music.items as I
from archives import BERINGER, MUTOPIA, verify
from ly.music.event import Events
from ly.pitch.rel2abs import rel2abs

HANDS = ("RH", "LH")
NATURAL = (0, 2, 4, 5, 7, 9, 11)


class Collector(Events):
    def __init__(self, text):
        self.out = []
        self.text = text

    def traverse(self, n, time, scaling):
        if isinstance(n, (I.Chord, I.Note)) and scaling:
            chord = (
                [c for c in n if isinstance(c, I.Note)]
                if isinstance(n, I.Chord)
                else [n]
            )
            for note in chord:
                p = note.pitch
                midi = 48 + NATURAL[p.note] + 12 * p.octave + int(2 * p.alter)
                tail = self.text[note.end_position() : note.end_position() + 30]
                m = re.match(r"[.()~!<>\[\]_\-\^?]*?[-_^]([1-5])(?!\d)", tail)
                finger = int(m[1]) if m else 0
                onset = round(1920 * time)
                dur = round(1920 * scaling * n.length())
                tie = bool(
                    re.match(r"[.()!\[\]_\-\^1-5]*~", self.text[n.end_position() :])
                )
                if dur:
                    self.out.append([onset, dur, midi, finger, tie])
        return n.events(self, time, scaling)


def voices(text):
    d = ly.document.Document(text, mode="lilypond")
    rel2abs(ly.document.Cursor(d))
    t = d.plaintext()
    doc = ly.music.document(d)
    groups = {}
    for node in doc:
        if not isinstance(node, I.Assignment) or not isinstance(node.value(), I.Music):
            continue
        obj = Collector(t)
        obj.read(node.value())
        if obj.out:
            groups[str(node.name())] = obj.out
    return groups


def merge_contacts(name, cat, hand, notes):
    """Fold ties and unisons into one attack. A zero target is unlabelled."""
    out = []
    seen = {}
    ties = {}
    for n in sorted(notes, key=lambda a: (a[0], a[2])):
        t, duration, m, f, tie = n
        if m < 21 or m > 108:
            continue
        if (t, m) in seen:
            old = seen[t, m]
            old[1] = max(old[1], duration)
            if not old[3]:
                old[3] = f
        elif (t, m) in ties:
            old = ties[t, m]
            old[1] += duration
            if tie:
                ties[t + duration, m] = old
        else:
            seen[t, m] = n
            out.append(n)
            if tie:
                ties[t + duration, m] = n
    if not any(n[3] for n in out):
        return
    return {
        "name": name + "-" + hand,
        "cat": cat,
        "hand": hand,
        "sec": 0.5 / 480,
        "notes": [n[:3] for n in out],
        "labels": [[n[3] for n in out]],
    }


def join_score_tokens(text):
    """Read the split note, duration and finger lines in the additional editions."""
    text = re.sub(r"(?mi)%Note[ \t]*\r?\n[ \t]*(\d+\.*)%Dauer\b", r"\1%Note", text)
    text = re.sub(
        r"(?mi)(?:%N(?:ote)?)?[ \t]*\r?\n[ \t]*([-_^][1-5])[ \t]*%F(?:inger)?\b",
        r"\1%F",
        text,
    )
    # Tempo is normalized. Otherwise python-ly can interpret a metronome
    # mark's beat unit as the implicit note duration for the rest of a run.
    return re.sub(r'\\tempo\s*(?:"[^"]*"\s*)?\d+\.*\s*=\s*\d+\b', "", text)


def mutopia(path, complete=False):
    train, etudes, chopin = [], [], []
    targets = {
        "train": train,
        "dev": train,
        "burg": etudes,
        "czerny": etudes,
        "chopin": chopin,
    }
    root = f"MutopiaProject-{MUTOPIA}/ftp/"
    manifest = Path(__file__).with_name("sources.tsv")
    verify(path, "mutopia.zip")
    with ZipFile(path) as z, manifest.open(encoding="utf-8") as f:
        for row in csv.DictReader(f, delimiter="\t"):
            name, split = row["file"], row["split"]
            text = z.read(root + name).decode("utf-8")
            header = text
            if split == "czerny":
                # The etude is included in the corresponding .ly file.
                parent = Path(name).parent
                header = z.read(
                    root
                    + (parent / ("czerny-" + parent.parent.name + ".ly")).as_posix()
                ).decode()
            if not re.search(r'\blicense\s*=\s*"CC0-1.0"', header, re.IGNORECASE):
                raise ValueError(f"Unexpected license for {name}")
            # The first TCN used the unjoined training transcriptions. Retain
            # that option to reproduce its binary exactly.
            joined = split == "chopin" or (complete and split == "train")
            groups = voices(join_score_tokens(text) if joined else text)
            for hand, column in zip(HANDS, ("right", "left")):
                notes = []
                for source in row[column].split():
                    # Some scores transpose the named voice at the staff level.
                    voice, _, transpose = source.partition(":")
                    offset = int(transpose or 0)
                    notes.extend(
                        [t, dur, midi + offset, f, tie]
                        for t, dur, midi, f, tie in groups[voice]
                    )
                example = merge_contacts(Path(name).stem, split, hand, notes)
                if example:
                    targets[split].append(example)
    return train, etudes, chopin


def beringer(path):
    """The monophonic ABC subset used in these transcriptions, split by exercise."""
    prefix = f"pydactyl-{BERINGER}/data/corpora/beringer2/"
    cases = []
    verify(path, "beringer.zip")
    with ZipFile(path) as z:
        for name in sorted(z.namelist()):
            if not name.startswith(prefix) or not name.endswith(".abcd"):
                continue
            p = Path(name)
            s = z.read(name).decode()
            fing = [
                a.strip().replace("&", "").split("@")
                for a in re.findall(r"^% abcD fingering [12]: (.*)", s, re.MULTILINE)
            ]
            if fing[0] == ["x", "x"]:
                continue
            key = re.search(r"^K:(\S+)", s, re.MULTILINE)[1]
            degree = key[0]
            fifths = (
                "FCGDAEB".index(degree)
                - 1
                + (7 if "#" in key else -7 if "b" in key else 0)
                - (3 if "min" in key or key.endswith("m") else 0)
            )
            if abs(fifths) > 7:
                raise ValueError(key)
            adjustments = {
                c: (-1 if fifths < 0 else 1)
                for c in ("BEADGCF" if fifths < 0 else "FCGDAEB")[: abs(fifths)]
            }
            for h, hand in enumerate(HANDS):
                octave = re.search(r"V:" + str(h + 1) + r" [^\n]*?octave=(-?\d+)", s)
                transpose = int(octave[1]) * 12 if octave else 0
                block = re.split(r"^V:[12]\s*$", s, flags=re.MULTILINE)[1 + h]
                block = re.sub(
                    r'(".*?"|\[K:.*?\]|^L:.*$|[\s:\[\]])', "", block, flags=re.MULTILINE
                )
                notes = []
                labels = list(dict.fromkeys(f[h] for f in fing if f[h] != "x"))
                offset = 0
                for bar in block.split("|"):
                    alters = {}
                    for m in re.finditer(r"([\^_=]*)([A-Ga-g])([,']*)(\d*)", bar):
                        acc, letter, shift, dur = m.groups()
                        natural = letter.upper()
                        midi = (
                            60
                            + NATURAL["CDEFGAB".index(natural)]
                            + 12
                            * (
                                int(letter.islower())
                                + shift.count("'")
                                - shift.count(",")
                            )
                            + transpose
                        )
                        if acc:
                            alters[midi] = acc.count("^") - acc.count("_")
                        midi += alters.get(midi, adjustments.get(natural, 0))
                        notes.append([offset, int(dur or 1), midi])
                        offset += int(dur or 1)
                if not labels or any(len(label) != len(notes) for label in labels):
                    raise ValueError(f"Unaligned annotations in {p}")
                length = {
                    "scales": 29,
                    "arpeggios": 13 if "common" in p.stem else 17,
                    "broken_chords": 32,
                }[p.parent.name]
                for i in range(0, len(notes), length):
                    group = notes[i : i + length]
                    code = (
                        p.parent.name
                        + "/"
                        + p.stem
                        + "-"
                        + str(i // length)
                        + "-"
                        + hand
                    )
                    pitches = [n[2] for n in group]
                    if (
                        len(group) != length
                        or pitches != pitches[::-1]
                        or min(pitches) < 21
                        or max(pitches) > 108
                    ):
                        raise ValueError(f"Unexpected transcription in {code}")
                    cat = {
                        "scales": "scale",
                        "arpeggios": "arpeggio" if "common" in p.stem else "seventh",
                        "broken_chords": "broken",
                    }[p.parent.name]
                    cases.append(
                        {
                            "name": code,
                            "cat": cat,
                            "hand": hand,
                            "notes": [[n[0] - group[0][0], n[1], n[2]] for n in group],
                            "labels": [
                                [
                                    int(x) if x != "x" else 0
                                    for x in label[i : i + length]
                                ]
                                for label in labels
                            ],
                            "sec": 0.25,
                        }
                    )
    return cases


def save(directory, name, items, counts):
    labels = sum(sum(map(bool, item["labels"][0])) for item in items)
    actual = len(items), sum(len(item["notes"]) for item in items), labels
    if actual != counts:
        raise ValueError(
            f"Unexpected sequence, note or annotation count for {name}: {actual}"
        )
    (directory / f"{name}.json").write_text(json.dumps(items))
    print(name, *actual)


def build(directory, complete=False, *, output=None):
    destination = output or directory
    training, etudes, chopin = mutopia(directory / "mutopia.zip", complete)
    if complete:
        save(destination, "complete", training, (97, 81184, 7642))
    else:
        save(destination, "train", training, (97, 81184, 7045))
    save(destination, "mut", etudes, (56, 10310, 2047))
    save(destination, "chopin", chopin, (8, 6018, 2254))
    if (directory / "beringer.zip").exists():
        save(
            destination, "abc", beringer(directory / "beringer.zip"), (456, 8760, 8757)
        )


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument(
        "directory",
        type=Path,
        help="Input ZIP files and generated JSON, outside public/",
    )
    cli.add_argument(
        "--complete",
        action="store_true",
        help="Include split-line fingerings in the training scores for the sequence model",
    )
    args = cli.parse_args()
    build(args.directory, args.complete)
