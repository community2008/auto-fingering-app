"""Resumable parallel HTTP range downloader for Zenodo mxl.tar.gz, verified by exact SHA-256."""

from __future__ import annotations

import hashlib
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

URL = "https://zenodo.org/api/records/15571083/files/mxl.tar.gz/content"
TOTAL_SIZE = 1894335797
EXPECTED_SHA256 = "01949cc0d9215e2f30924eadc8b1dd148aca90c02e2cf1999bb83df5ffe4d7a4"


def download_chunk(idx: int, start: int, end: int, chunk_path: Path) -> int:
    expected = end - start + 1
    for attempt in range(12):
        cur = chunk_path.stat().st_size if chunk_path.exists() else 0
        if cur == expected:
            return expected
        if cur > expected:
            chunk_path.unlink(missing_ok=True)
            cur = 0
        req_start = start + cur
        part_tmp = chunk_path.with_suffix(".tmp")
        part_tmp.unlink(missing_ok=True)
        cmd = [
            "curl",
            "-fsSL",
            "--connect-timeout",
            "30",
            "--speed-limit",
            "2048",
            "--speed-time",
            "30",
            "-r",
            f"{req_start}-{end}",
            "-o",
            str(part_tmp),
            URL,
        ]
        res = subprocess.run(cmd, capture_output=True)
        if part_tmp.exists() and part_tmp.stat().st_size > 0:
            data = part_tmp.read_bytes()
            part_tmp.unlink(missing_ok=True)
            with chunk_path.open("ab") as f:
                f.write(data[: max(0, expected - cur)])
        if chunk_path.exists() and chunk_path.stat().st_size == expected:
            return expected
        time.sleep(min(10, 1 + attempt))
    raise RuntimeError(f"Chunk {idx} failed after retries")


def main() -> None:
    folder = Path(sys.argv[1] if len(sys.argv) > 1 else ".scratch/fingering").resolve()
    target = folder / "mxl.tar.gz"
    if target.exists() and target.stat().st_size == TOTAL_SIZE:
        with target.open("rb") as f:
            if hashlib.file_digest(f, "sha256").hexdigest() == EXPECTED_SHA256:
                print("mxl.tar.gz already verified!", flush=True)
                return

    chunks_dir = folder / ".mxl_chunks"
    chunks_dir.mkdir(parents=True, exist_ok=True)
    num_chunks = 64
    chunk_size = TOTAL_SIZE // num_chunks
    ranges = []
    for i in range(num_chunks):
        s = i * chunk_size
        e = (TOTAL_SIZE - 1) if i == num_chunks - 1 else (s + chunk_size - 1)
        ranges.append((i, s, e, chunks_dir / f"part_{i:03d}"))

    done = sum(p.stat().st_size for _, _, _, p in ranges if p.exists() and p.stat().st_size == (e - s + 1))
    # Count already complete chunks cleanly
    done = 0
    pending = []
    for i, s, e, p in ranges:
        if p.exists() and p.stat().st_size == (e - s + 1):
            done += e - s + 1
        else:
            pending.append((i, s, e, p))
    print(f"Resuming mxl.tar.gz: {done}/{TOTAL_SIZE} ({100*done/TOTAL_SIZE:.1f}%) already complete, {len(pending)} chunks left", flush=True)

    with ThreadPoolExecutor(max_workers=4) as pool:
        futs = {pool.submit(download_chunk, i, s, e, p): i for i, s, e, p in pending}
        for fut in as_completed(futs):
            done += fut.result()
            print(f"Downloaded {done}/{TOTAL_SIZE} ({100*done/TOTAL_SIZE:.1f}%)", flush=True)

    partial = folder / "mxl.tar.gz.part"
    h = hashlib.sha256()
    with partial.open("wb") as out:
        for _, _, _, p in ranges:
            data = p.read_bytes()
            h.update(data)
            out.write(data)
    digest = h.hexdigest()
    if partial.stat().st_size != TOTAL_SIZE or digest != EXPECTED_SHA256:
        raise RuntimeError(f"SHA-256 mismatch: {digest} != {EXPECTED_SHA256}")
    partial.replace(target)
    for _, _, _, p in ranges:
        p.unlink(missing_ok=True)
    chunks_dir.rmdir()
    print("Verified mxl.tar.gz OK:", digest, flush=True)


if __name__ == "__main__":
    main()
