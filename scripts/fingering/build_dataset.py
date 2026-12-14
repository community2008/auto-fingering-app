"""Rebuild the fingering dataset used by sequence-v1, or verify a local copy."""

import argparse
import hashlib
import shutil
import subprocess
import tempfile
from pathlib import Path

import archives
import corpus
import pdmx
import ranote

ROOT = Path(__file__).resolve().parents[2]
DEFAULT = ROOT / ".scratch" / "fingering"


def extract(folder, stage, offline, workers):
    # Verification of an existing export needs only the standard library.
    try:
        import data
    except ModuleNotFoundError as error:
        if error.name != "ly":
            raise
        raise RuntimeError(
            "Install python-ly in your virtual environment with "
            "python3 -m pip install -r scripts/fingering/requirements-data.txt"
        ) from error
    if not offline and not shutil.which("curl"):
        raise RuntimeError("curl is needed to download missing sources")
    # Check before starting a multi-gigabyte download.
    node = subprocess.run(
        ["node", "-e", "require.resolve('jiti'); require.resolve('jsdom')"],
        cwd=ROOT,
        capture_output=True,
        check=False,
    )
    if node.returncode:
        raise RuntimeError("Run npm ci in the project root to install jiti and jsdom")

    archives.prepare(folder, offline)
    print("Parsing Mutopia and Beringer", flush=True)
    data.build(folder, complete=True, output=stage)
    print("Checking RANOTE score data", flush=True)
    ranote.build(folder, download=not offline, output=stage)
    print("Checking PDMX v9 archives and extracting reviewed scores", flush=True)
    pdmx.build(folder, workers, output=stage)


def build(folder, offline, workers):
    folder.mkdir(parents=True, exist_ok=True)
    # Never mix stale extractions with a new run. Keep downloads for resuming,
    # and publish only after all three splits match the checked-in metadata.
    with tempfile.TemporaryDirectory(dir=folder, prefix=".extract-") as tmp:
        stage = Path(tmp)
        extract(folder, stage, offline, workers)
        corpus.export(stage)
        corpus.verify(stage)
        for path in stage.iterdir():
            path.replace(folder / path.name)


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument(
        "directory",
        nargs="?",
        type=Path,
        default=DEFAULT,
        help="local cache and output folder (default .scratch/fingering)",
    )
    cli.add_argument(
        "--offline", action="store_true", help="rebuild only from cached originals"
    )
    cli.add_argument(
        "--verify",
        action="store_true",
        help="only verify the three exported splits, without downloading or writing files",
    )
    cli.add_argument(
        "--workers", type=int, default=2, help="parallel MusicXML readers (default 2)"
    )
    args = cli.parse_args()
    if not hasattr(hashlib, "file_digest"):
        cli.error("Use Python 3.11 or later")
    if args.workers < 1:
        cli.error("--workers must be positive")
    folder = args.directory.expanduser().resolve()
    print("Dataset folder:", folder, flush=True)
    try:
        if args.verify:
            corpus.verify(folder)
        else:
            build(folder, args.offline, args.workers)
    except (OSError, RuntimeError, ValueError, subprocess.CalledProcessError) as error:
        cli.exit(1, f"Dataset error: {error}\n")


if __name__ == "__main__":
    main()
