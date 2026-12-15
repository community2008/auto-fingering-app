"""Download pre-trained auto-fingering v2 ensemble weights from HuggingFace Hub."""

from __future__ import annotations

import argparse
import os
from pathlib import Path

from huggingface_hub import snapshot_download

DEFAULT_REPO = "strike333/auto-fingering-v2"


def main() -> None:
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--repo-id", default=os.environ.get("FINGERING_HF_REPO", DEFAULT_REPO))
    cli.add_argument("--target-dir", type=Path, default=Path("models/local-service"))
    cli.add_argument("--revision", default=None)
    args = cli.parse_args()

    token = os.environ.get("HF_TOKEN") or None
    args.target_dir.mkdir(parents=True, exist_ok=True)
    local_dir = snapshot_download(
        repo_id=args.repo_id,
        revision=args.revision,
        local_dir=str(args.target_dir),
        token=token,
    )
    print(f"Downloaded ensemble weights from {args.repo_id} -> {local_dir}")


if __name__ == "__main__":
    main()
