"""Build and validate a synthetic dataset without the network or training libraries."""

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import build_dataset
import corpus as dataset
from corpus import annotation_counts, corpus


class Splits(unittest.TestCase):
    def test_counts_only_printed_labels_and_keeps_unmarked_holds_as_context(self):
        rows = [
            {
                "hand": "LH",
                "notes": [[0, 4, 41], [1, 1, 45], [2, 1, 48], [2, 1, 52], [4, 1, 50]],
                "labels": [[0, 3, 2, 1, 3]],
            }
        ]
        self.assertEqual(
            annotation_counts(rows),
            {
                ("LH", "over held notes"): 1,
                ("LH", "chord"): 2,
                ("LH", "single"): 1,
            },
        )

    def test_training_subset_keeps_the_same_validation_and_never_includes_test(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)

            def write(file, source, parts):
                rows = [
                    {
                        "name": source + "-" + part + "-RH",
                        "hand": "RH",
                        "sec": 0.25,
                        "notes": [[0, 1, 60]],
                        "labels": [[4 if part == "test" else 2]],
                        "cat": part,
                    }
                    for part in parts
                ]
                (root / (file + ".json")).write_text(json.dumps(rows))

            write("complete", "mutopia", ["train", "dev"])
            for source in ("ranote", "pdmx"):
                for part in ("train", "dev", "test"):
                    write(source + "-" + part, source, [part])
            for name in ("abc", "mut", "chopin"):
                write(name, name, ["test"])
            train, dev = corpus(root)
            subset, same_dev = corpus(root, ["mutopia"])
            self.assertEqual(dev, same_dev)
            self.assertEqual(len(dev), 3)
            self.assertEqual(len(train), 3)
            self.assertTrue(all(e["cat"] == "train" for e in train))
            self.assertEqual([e["name"] for e in subset], ["mutopia-train-RH"])
            # Catch an accidentally renamed file before fitting.
            write("ranote-train", "ranote", ["test"])
            with self.assertRaises(ValueError):
                corpus(root)


class ExportedSplits(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.lock = self.root / "test-lock.json"
        self.enterContext(patch.object(dataset, "LOCK", self.lock))
        for name in ["complete", "mut", "abc", "chopin"]:
            self.save(name, [])
        for source in ["ranote", "pdmx"]:
            for part in ["train", "dev", "test"]:
                self.save(
                    source + "-" + part, [self.example(source + "-" + part, part)]
                )

    def example(self, name, split, pitches=(60,), digit=3):
        return {
            "cat": split,
            "hand": "RH",
            "name": name + "-RH",
            "notes": [[t, 1, p] for t, p in enumerate(pitches)],
            "labels": [[digit] * len(pitches)],
            "sec": 0.25,
        }

    def save(self, name, rows):
        (self.root / f"{name}.json").write_text(json.dumps(rows))

    def test_training_export_masks_shared_passages_but_preserves_the_unmarked_context(
        self,
    ):
        phrase = [60 + (i * 7 % 12) for i in range(20)]
        self.save("complete", [self.example("copy", "train", [40, *phrase, 42])])
        self.save(
            "pdmx-test", [self.example("reference", "test", [p + 4 for p in phrase], 5)]
        )
        expected_train, expected_dev = corpus(self.root)
        report = dataset.export(self.root)
        self.assertEqual(report["train"]["scores"], 3)
        self.assertEqual(report["train"]["hands"], 3)
        self.assertEqual(report["train"]["notes"], 24)
        self.assertEqual(report["train"]["labels"], 4)
        self.assertEqual(
            report["train"]["labelsBySource"], {"mutopia": 2, "ranote": 1, "pdmx": 1}
        )
        self.lock.write_text(json.dumps(report))
        dataset.verify(self.root)
        # A training machine only needs the masked train and dev files.
        with tempfile.TemporaryDirectory() as target:
            folder = Path(target)
            for name in ("sequence-train.json", "sequence-dev.json"):
                (folder / name).write_bytes((self.root / name).read_bytes())
            train, dev = corpus(folder)
            self.assertEqual((train, dev), (expected_train, expected_dev))
            self.assertEqual(train[0]["labels"], [[3] + [0] * 20 + [3]])
            self.assertEqual(train[0]["source"], "mutopia")
            self.assertEqual(corpus(folder, ["pdmx"]), ([train[-1]], dev))

    def test_swapping_fingers_without_changing_counts_invalidates_the_export(self):
        self.lock.write_text(json.dumps(dataset.export(self.root)))
        target = self.root / "sequence-train.json"
        rows = json.loads(target.read_bytes())
        rows[0]["labels"][0][0] = 5
        self.save("sequence-train", rows)
        with self.assertRaisesRegex(ValueError, "sequence-train.json"):
            dataset.verify(self.root)
        with self.assertRaisesRegex(ValueError, "sequence-train.json"):
            corpus(self.root)

    def test_failed_rebuild_leaves_the_last_verified_files_in_place(self):
        self.lock.write_text(json.dumps(dataset.export(self.root)))
        previous = (self.root / "sequence-train.json").read_bytes()

        def drift(folder, stage, offline, workers):
            self.assertTrue(offline)
            for path in folder.glob("*.json"):
                if not path.name.startswith("sequence-"):
                    (stage / path.name).write_bytes(path.read_bytes())
            (stage / "complete.json").write_text(
                json.dumps([self.example("new", "train")])
            )

        with (
            patch.object(build_dataset, "extract", side_effect=drift),
            self.assertRaisesRegex(ValueError, "sequence-train.json"),
        ):
            build_dataset.build(self.root, offline=True, workers=2)
        self.assertEqual((self.root / "sequence-train.json").read_bytes(), previous)
        self.assertEqual(json.loads((self.root / "complete.json").read_text()), [])

    def test_corrupt_file_is_identified_before_json_parsing(self):
        self.lock.write_text(json.dumps(dataset.export(self.root)))
        (self.root / "sequence-test.json").write_bytes(b"[")
        with self.assertRaisesRegex(ValueError, "sequence-test.json"):
            dataset.verify(self.root)

    def test_separate_hands_of_one_score_cannot_cross_partitions(self):
        self.save(
            "ranote-dev",
            [
                {
                    **self.example("ranote-train", "dev"),
                    "name": "ranote-train-LH",
                    "hand": "LH",
                }
            ],
        )
        with self.assertRaisesRegex(ValueError, "multiple partitions"):
            dataset.export(self.root)

    def test_rejects_wrong_split_and_misaligned_notes(self):
        self.save("complete", [self.example("unexpected", "test")])
        with self.assertRaisesRegex(ValueError, "complete"):
            dataset.export(self.root)
        for field, value in [
            ("labels", [[0, 3]]),
            ("labels", [[7]]),
            ("notes", [[0, 0, 60]]),
            ("notes", [[0, 1, 109]]),
        ]:
            self.save("complete", [{**self.example("invalid", "train"), field: value}])
            with self.assertRaisesRegex(ValueError, "invalid-RH"):
                dataset.export(self.root)


if __name__ == "__main__":
    unittest.main()
