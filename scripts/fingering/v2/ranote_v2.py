"""Expand RANOTE corpus beyond v1 ranote.tsv using public CC-BY / CC-BY-SA sitemap scores."""

from __future__ import annotations

import csv
import json
import re
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

V1_DIR = Path(__file__).resolve().parents[1]
if str(V1_DIR) not in sys.path:
    sys.path.insert(0, str(V1_DIR))

import ranote  # noqa: E402
from common import validate_sequence  # noqa: E402


def _fetch_text(url: str) -> str:
    return subprocess.check_output(
        ["curl", "-fsSL", "--compressed", "--retry", "2", "--max-time", "20", url],
        text=True,
    )


def _fetch_bytes(url: str, max_bytes: int = 10_000_000) -> bytes:
    data = subprocess.check_output(
        [
            "curl",
            "-fsSL",
            "--compressed",
            "--retry",
            "2",
            "--max-time",
            "45",
            "--max-filesize",
            str(max_bytes),
            url,
        ]
    )
    if not data or len(data) >= max_bytes:
        raise ValueError(f"Unexpected payload size for {url}")
    return data


def _inspect_and_download_key(cache_dir: Path, key: str) -> tuple[str, dict] | None:
    meta_file = cache_dir / f"{key}.meta.json"
    json_file = cache_dir / f"{key}.json"
    svg_file = cache_dir / f"{key}.svg"

    if meta_file.exists():
        meta = json.loads(meta_file.read_text(encoding="utf-8"))
        if not meta.get("ok"):
            return None
        if json_file.exists() and svg_file.exists():
            return key, meta

    try:
        html = _fetch_text(f"https://ranote.zzxxccvv.com/en/s/{key}")
    except Exception:
        return None

    m_ver = re.search(r"notes\.json\?v=([a-f0-9]+)", html)
    if not m_ver:
        m_ver = re.search(r"\?v=([a-f0-9]+)", html)
    if not m_ver:
        meta_file.write_text(json.dumps({"ok": False, "reason": "no_version"}))
        return None
    version = m_ver.group(1)

    src_m = re.search(r'<section[^>]*class="[^"]*pp-source[^"]*"[^>]*>.*?</section>', html, re.S | re.I)
    src_text = src_m.group(0) if src_m else html.split("<footer", 1)[0]
    rel_m = re.search(r"released under\s+([^<.]+)", src_text, re.I)
    lic_match = rel_m or re.search(r"(CC BY-SA [0-9.]+|CC BY [0-9.]+|CC0[^<.,;]*|public domain)", src_text, re.I)
    lic = lic_match.group(1).strip() if lic_match else "unknown"
    if "all rights reserved" in src_text.lower() or lic == "unknown":
        meta_file.write_text(json.dumps({"ok": False, "reason": "license", "lic": lic}))
        return None

    for suffix, fname in (("json", "notes.json"), ("svg", "score-1100.svg")):
        dest = cache_dir / f"{key}.{suffix}"
        if not dest.exists():
            try:
                data = _fetch_bytes(f"https://ranote.zzxxccvv.com/scores/{key}/{fname}?v={version}")
            except Exception:
                return None
            tmp = dest.with_suffix(dest.suffix + ".part")
            tmp.write_bytes(data)
            tmp.replace(dest)
            time.sleep(0.15)

    meta = {"ok": True, "version": version, "license": lic}
    meta_file.write_text(json.dumps(meta))
    return key, meta


def extract_ranote_v2(cache_dir: Path, workers: int = 4) -> list[dict]:
    """Fetch and extract all additional open-licensed RANOTE scores not in v1 ranote.tsv."""
    cache_dir.mkdir(parents=True, exist_ok=True)
    v1_keys = set()
    with (V1_DIR / "ranote.tsv").open(encoding="utf-8") as f:
        for row in csv.DictReader(f, delimiter="\t"):
            v1_keys.add(row["key"])

    sitemap_path = cache_dir / "sitemap.xml"
    if not sitemap_path.exists():
        sitemap_path.write_text(_fetch_text("https://ranote.zzxxccvv.com/sitemap.xml"), encoding="utf-8")
    all_keys = sorted(set(re.findall(r"/en/s/([a-z0-9-]+)", sitemap_path.read_text(encoding="utf-8"))))
    extra_keys = [k for k in all_keys if k not in v1_keys]
    print(f"RANOTE sitemap keys={len(all_keys)}, v1={len(v1_keys)}, new candidates={len(extra_keys)}", flush=True)

    ready: list[tuple[str, dict]] = []
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futs = {pool.submit(_inspect_and_download_key, cache_dir, k): k for k in extra_keys}
        for i, fut in enumerate(as_completed(futs), 1):
            res = fut.result()
            if res is not None:
                ready.append(res)
            if i % 40 == 0 or i == len(extra_keys):
                print(f"RANOTE v2 fetched {i}/{len(extra_keys)} (usable={len(ready)})", flush=True)

    rows: list[dict] = []
    for key, meta in sorted(ready):
        try:
            pair = ranote.read(cache_dir, key)
        except ValueError:
            continue
        pid = f"rn2_{key}"
        for entry in pair:
            if sum(1 for f in entry["labels"][0] if f) < 8:
                continue
            row = {
                **entry,
                "name": f"rn2_{entry['name']}",
                "piece_id": pid,
                "cat": "train",
                "source": "ranote_v2",
                "tier": 1,
                "domain": "score",
                "license": meta.get("license", "CC BY 4.0"),
            }
            try:
                validate_sequence(row)
                rows.append(row)
            except ValueError:
                pass
    return rows


if __name__ == "__main__":
    out_dir = Path(".scratch/fingering/v2/raw/rn_extra")
    rows = extract_ranote_v2(out_dir)
    print("RANOTE v2 hands:", len(rows), "labels:", sum(sum(map(bool, r["labels"][0])) for r in rows))
