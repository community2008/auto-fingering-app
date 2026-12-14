"""Small synthetic cases. Never download a corpus in a test."""

import hashlib
import io
import tarfile
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from xml.etree import ElementTree as ET
from zipfile import ZipFile

import archives
from audit_text import align_digits
from pdmx import eligible, mask_shared, read_manifest, scan, select_scores, split_for


def line(name, pitches, hand="RH", cat="train"):
    return {
        "name": f"{name}-{hand}",
        "hand": hand,
        "notes": [[i, 1, m] for i, m in enumerate(pitches)],
        "labels": [[1 + i % 5 for i in range(len(pitches))]],
        "cat": cat,
    }


class CorpusSelection(unittest.TestCase):
    def test_inventory_and_reviewed_subset_use_the_same_archive_filters(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            index = root / "PDMX.csv"
            bundle = root / "mxl.tar.gz"
            index.write_text(
                "license,license_conflict,subset:no_license_conflict,subset:all_valid,tracks,mxl,metadata\n"
                + "".join(
                    f"cc-zero,{key == 2},True,True,0,./{key}.mxl,meta/{key}.json\n"
                    for key in range(1, 6)
                )
            )
            with tarfile.open(bundle, "w:gz") as tar:
                for key in range(1, 6):
                    score = io.BytesIO()
                    with ZipFile(score, "w") as mxl:
                        mxl.writestr("META-INF/container.xml", "<container/>")
                        mxl.writestr(
                            "score.musicxml",
                            '<part id="P"><midi-program>1</midi-program>'
                            + (
                                "<staves>1</staves>"
                                if key == 3
                                else "<staves>2</staves>"
                            )
                            + (
                                "<words>1</words>"
                                if key == 4
                                else "<fingering>1</fingering>"
                            )
                            + "</part>",
                        )
                    member = tarfile.TarInfo(f"{key}.mxl")
                    member.size = score.tell()
                    score.seek(0)
                    tar.addfile(member, score)
            pinned = {
                f.name: (
                    "",
                    f.stat().st_size,
                    hashlib.sha256(f.read_bytes()).hexdigest(),
                )
                for f in (index, bundle)
            }
            with patch.dict(archives.ARCHIVES, pinned):
                reviewed = root / "reviewed"
                reviewed.mkdir()
                self.assertEqual(scan(root, root), ["1", "5"])
                self.assertEqual(scan(root, reviewed, {"2", "3", "4", "5"}), ["5"])
                self.assertEqual(list(reviewed.iterdir()), [reviewed / "5.musicxml"])

    def test_manifest_preserves_pre_dedup_ids_and_checks_the_kept_splits(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "pdmx.tsv"
            kept = split_for("23")
            path.write_text(f"id\tsplit\n23\t{kept}\n42\toverlap\n")
            self.assertEqual(read_manifest(path), {"23": kept, "42": "overlap"})
            for wrong in ["23\toverlap", "42\tmissing", "../42\toverlap"]:
                path.write_text(f"id\tsplit\n23\t{kept}\n{wrong}\n")
                with self.assertRaises(ValueError):
                    read_manifest(path)

    def test_text_audit_does_not_label_chords_or_follow_other_voices(self):
        def note(staff, extra=""):
            return f"""<note>{extra}<pitch/><duration>1</duration>
            <staff>{staff}</staff></note>"""

        def mark(digit, staff, offset=0):
            return f"""<direction><direction-type><words>{digit}</words></direction-type>
            <offset>{offset}</offset><staff>{staff}</staff></direction>"""

        score = ET.fromstring(f"""<part><measure>
          {mark(3, 1)}{note(1)}
          {mark(4, 1)}{note(1)}{note(1, "<chord/>")}
          {mark(1, 1)}{mark(2, 1)}{note(1)}
          {mark(5, 1)}{note(1, '<tie type="stop"/>')}
          <backup><duration>4</duration></backup>
          {mark(7, 2)}{mark(5, 2, 1)}{note(2)}{note(2)}
          <forward><duration>1</duration></forward>{note(2)}
        </measure></part>""")
        align_digits(score)
        self.assertEqual(
            [n.findtext("notations/technical/fingering") for n in score.iter("note")],
            ["3", None, None, None, None, None, "5", None],
        )

    def test_fails_closed_on_missing_or_conflicting_rights(self):
        row = {
            "license": "publicdomain",
            "license_conflict": "False",
            "subset:no_license_conflict": "True",
            "subset:all_valid": "True",
            "tracks": "0",
        }
        self.assertTrue(eligible(row))
        self.assertTrue(eligible({**row, "license": "cc-zero"}))
        for key, value in [
            ("license_conflict", "True"),
            ("subset:no_license_conflict", ""),
            ("tracks", "24"),
            ("license", "unknown"),
        ]:
            self.assertFalse(eligible({**row, key: value}))

    def test_common_passage_hides_only_shared_targets(self):
        a = [
            60,
            64,
            66,
            65,
            67,
            69,
            72,
            68,
            67,
            66,
            61,
            62,
            63,
            65,
            67,
            72,
            76,
            74,
            77,
            78,
        ]
        train = line("new", [55, 62] + a + [52, 65, 66, 65] * 50)
        test = line("ref", [n + 2 for n in a] + [68, 65, 69, 66, 67] * 50)
        (row,) = mask_shared([train], [test])
        self.assertEqual(row["labels"][0][2:22], [0] * 20)
        self.assertEqual(row["labels"][0][22:], train["labels"][0][22:])
        self.assertEqual(row["notes"], train["notes"])
        reverse = line("return", [n[2] for n in reversed(test["notes"])])
        self.assertEqual(mask_shared([train], [reverse]), [row])

    def test_blocks_other_editions_before_splitting_hands(self):
        pitches = [60, 64, 67, 66, 62, 61, 64, 65, 69, 72, 68, 67, 66] * 4
        bass = [45, 41, 48, 47, 42, 44, 50, 51, 53] * 6
        other = [60, 62, 60, 61, 62, 63, 62, 61] * 6
        corpus = {
            "a": [line("a", pitches), line("a", bass, "LH")],
            "b": [line("b", [n + 4 for n in pitches]), line("b", bass, "LH")],
            "c": [line("c", other)],
        }
        selected = select_scores(corpus, [line("ref", pitches, cat="burg")])
        self.assertEqual(list(selected), ["c"])
        unique = select_scores(corpus, [])
        self.assertEqual(len(unique), 2)
        self.assertEqual(
            unique, select_scores(dict(reversed(list(corpus.items()))), [])
        )


if __name__ == "__main__":
    unittest.main()
