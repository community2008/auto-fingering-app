"""Extract open symbolic corpora: madrisan/open-scores (.ly) & pagemarks public-set (.musicxml)."""

from __future__ import annotations

import json
import re
import subprocess
from pathlib import Path
from zipfile import ZipFile

from common import validate_sequence
from mutopia_v2 import expand_lilypond_includes, extract_pianostaff_from_ly

HERE = Path(__file__).resolve().parent


def extract_open_scores(zip_path: Path) -> list[dict]:
    if not zip_path.exists():
        return []
    rows: list[dict] = []
    with ZipFile(zip_path) as z:
        all_names = set(z.namelist())
        cache: dict[str, str] = {}

        def read_entry(path: str) -> str | None:
            if path not in all_names:
                return None
            if path not in cache:
                cache[path] = z.read(path).decode("utf-8", "ignore")
            return cache[path]

        for n in sorted(all_names):
            if not n.endswith(".ly") or "/lyinit/" in n:
                continue
            txt = read_entry(n) or ""
            if "\\score" not in txt and "PianoStaff" not in txt and "GrandStaff" not in txt:
                continue
            full_txt = expand_lilypond_includes(read_entry, n)
            if ("PianoStaff" not in full_txt and "GrandStaff" not in full_txt) or not re.search(r"[-_^][1-5](?!\d)", full_txt):
                continue
            stem = Path(n).stem
            rows.extend(
                extract_pianostaff_from_ly(
                    full_txt,
                    piece_base=f"os_{stem}",
                    source="open_scores",
                    license_name="gpl-or-open",
                )
            )
    return rows


def fetch_and_extract_pagemarks(raw_dir: Path) -> list[dict]:
    """Download justinliuforever/pagemarks repo zip (includes 12 PDMX fingered scores)."""
    pm_dir = raw_dir / "pagemarks"
    pm_dir.mkdir(parents=True, exist_ok=True)
    zip_path = raw_dir / "pagemarks.zip"
    if not zip_path.exists():
        r = subprocess.run(
            [
                "curl",
                "-fsSL",
                "--retry",
                "3",
                "--max-time",
                "45",
                "https://codeload.github.com/justinliuforever/pagemarks/zip/refs/heads/main",
                "-o",
                str(zip_path),
            ],
            capture_output=True,
            text=True,
        )
        if r.returncode != 0:
            print("Warning: could not fetch pagemarks.zip:", r.stderr.strip(), flush=True)
            return []

    req_list = []
    with ZipFile(zip_path) as z:
        for name in sorted(z.namelist()):
            if "/public-set/musicxml/" in name and name.endswith(".musicxml"):
                dest = pm_dir / Path(name).name
                if not dest.exists():
                    dest.write_bytes(z.read(name))
                req_list.append({"id": dest.stem, "path": str(dest)})
    if not req_list:
        return []
    proc = subprocess.run(
        ["node", str(HERE / "read-musicxml-v2.mjs"), str(pm_dir), "10"],
        input=json.dumps(req_list),
        text=True,
        stdout=subprocess.PIPE,
        check=True,
    )
    rows: list[dict] = []
    for line in proc.stdout.splitlines():
        if not line.strip():
            continue
        entry = json.loads(line)
        for part in entry["parts"]:
            for h in part["hands"]:
                row = {
                    "name": f"pm_{h['name']}",
                    "piece_id": f"pm_{h['piece_id']}",
                    "cat": "train",
                    "hand": h["hand"],
                    "sec": h["sec"],
                    "notes": h["notes"],
                    "labels": h["labels"],
                    "source": "pagemarks_public",
                    "tier": 1,
                    "domain": "score",
                    "license": "pdmx-open",
                }
                validate_sequence(row)
                rows.append(row)
    return rows


if __name__ == "__main__":
    v2_raw = Path(".scratch/fingering/v2/raw")
    os_rows = extract_open_scores(v2_raw / "open-scores.zip")
    pm_rows = fetch_and_extract_pagemarks(v2_raw)
    print(
        "open-scores:",
        len(os_rows),
        "labels:",
        sum(sum(map(bool, r["labels"][0])) for r in os_rows),
    )
    print(
        "pagemarks:",
        len(pm_rows),
        "labels:",
        sum(sum(map(bool, r["labels"][0])) for r in pm_rows),
    )
