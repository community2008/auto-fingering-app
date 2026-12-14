"""Download and cache behavior with a tiny local stand-in for the pinned files."""

import hashlib
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import archives


class ArchiveCache(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.file = self.root / "demo.tar.gz"
        self.partial = self.root / "demo.tar.gz.part"
        self.data = b"pinned"
        self.enterContext(
            patch.dict(
                archives.ARCHIVES,
                {
                    self.file.name: (
                        "https://example.invalid/data",
                        len(self.data),
                        hashlib.sha256(self.data).hexdigest(),
                    )
                },
                clear=True,
            )
        )

    @patch("archives.subprocess.run")
    def test_offline_never_contacts_upstream_or_discards_partial_download(self, run):
        self.partial.write_bytes(b"pin")
        with self.assertRaisesRegex(FileNotFoundError, "demo.tar.gz"):
            archives.prepare(self.root, offline=True)
        self.assertEqual(self.partial.read_bytes(), b"pin")
        self.file.write_bytes(self.data)
        archives.prepare(self.root, offline=True)
        archives.prepare(self.root, offline=False)
        run.assert_not_called()

    @patch("archives.subprocess.run")
    def test_a_corrupt_cached_input_stops_before_download(self, run):
        self.file.write_bytes(b"spoilt")
        with self.assertRaisesRegex(ValueError, "demo.tar.gz"):
            archives.prepare(self.root, offline=False)
        self.assertEqual(self.file.read_bytes(), b"spoilt")
        run.assert_not_called()

    @patch("archives.subprocess.run")
    def test_incomplete_download_resumes_and_is_only_published_after_verification(
        self, run
    ):
        self.partial.write_bytes(b"pin")

        def finish(command, **_kwargs):
            self.assertIn("--continue-at", command)
            self.assertEqual(command[-1], "https://example.invalid/data")
            self.assertFalse(self.file.exists())
            with self.partial.open("ab") as out:
                out.write(b"ned")

        run.side_effect = finish
        archives.prepare(self.root, offline=False)
        self.assertEqual(self.file.read_bytes(), self.data)
        self.assertFalse(self.partial.exists())
        run.assert_called_once()

    @patch("archives.subprocess.run")
    def test_restarts_when_codeload_does_not_support_byte_ranges(self, run):
        self.partial.write_bytes(b"pin")

        def server(command, **_kwargs):
            if "--continue-at" in command:
                raise subprocess.CalledProcessError(33, command)
            self.partial.write_bytes(self.data)

        run.side_effect = server
        archives.prepare(self.root, offline=False)
        self.assertEqual(run.call_count, 2)
        self.assertEqual(self.file.read_bytes(), self.data)

    @patch("archives.subprocess.run")
    def test_does_not_restart_a_large_file_on_other_network_errors(self, run):
        self.partial.write_bytes(b"pin")
        run.side_effect = subprocess.CalledProcessError(28, "curl")
        with self.assertRaises(subprocess.CalledProcessError):
            archives.prepare(self.root, offline=False)
        self.assertEqual(self.partial.read_bytes(), b"pin")
        self.assertFalse(self.file.exists())
        run.assert_called_once()

    @patch("archives.subprocess.run")
    def test_unexpected_hash_is_rejected_even_with_correct_size(self, run):
        self.partial.write_bytes(b"spoilt")
        with self.assertRaisesRegex(ValueError, "demo.tar.gz"):
            archives.prepare(self.root, offline=False)
        self.assertFalse(self.file.exists())
        run.assert_not_called()
        self.file.write_bytes(b"spoilt")
        with self.assertRaisesRegex(ValueError, "demo.tar.gz"):
            archives.verify(self.file, self.file.name)


if __name__ == "__main__":
    unittest.main()
