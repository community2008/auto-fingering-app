"""Versioned inputs shared by the dataset builder and individual parsers."""

import hashlib
import subprocess
import sys

MUTOPIA = "af5f362f7544c78691b66f72d1529ffa68c7e6cb"
BERINGER = "0ad656db9b778508453a7275dc698b9129ca765e"
PDMX = "https://zenodo.org/api/records/15571083/files"

# Using byte counts allows interrupted downloads to resume without mistaking
# an HTTP error page (or a truncated response) for a complete archive.
ARCHIVES = {
    "mutopia.zip": (
        f"https://codeload.github.com/MutopiaProject/MutopiaProject/zip/{MUTOPIA}",
        23059572,
        "c92f289f4a98618890a1ab1cce1abefc194ee0a961ba194aec852c0b3b814ebf",
    ),
    "beringer.zip": (
        f"https://codeload.github.com/dvdrndlph/pydactyl/zip/{BERINGER}",
        1017228,
        "aa2e0452f2a5ee3738e417422e45de5800e6aa64b7218eec45160616cfb0d94c",
    ),
    "PDMX.csv": (
        f"{PDMX}/PDMX.csv/content",
        225399738,
        "fc2187e7e09185f4b28be57b6478a96a1243a037f8fd13624f17de2d8bfd44bd",
    ),
    "mxl.tar.gz": (
        f"{PDMX}/mxl.tar.gz/content",
        1894335797,
        "01949cc0d9215e2f30924eadc8b1dd148aca90c02e2cf1999bb83df5ffe4d7a4",
    ),
}


def verify(path, name):
    _, size, digest = ARCHIVES[name]
    with path.open("rb") as f:
        if (
            path.stat().st_size != size
            or hashlib.file_digest(f, "sha256").hexdigest() != digest
        ):
            raise ValueError(
                f"Unexpected size or SHA-256 for {path}. Check the source version and cache."
            )


def prepare(folder, offline):
    """Reject damaged cached files before downloading the remaining inputs."""
    missing = []
    for name in ARCHIVES:
        path = folder / name
        if path.exists():
            verify(path, name)
        elif offline:
            raise FileNotFoundError(f"Missing {path} in offline mode")
        else:
            missing.append(name)
    for name in missing:
        path = folder / name
        url, size, _ = ARCHIVES[name]
        partial = folder / (name + ".part")
        start = partial.stat().st_size if partial.exists() else 0
        if start < size:
            print(f"Downloading {name} from byte {start} of {size}", flush=True)
            command = [
                "curl",
                "-q",
                "-fSL",
                "--progress-bar" if sys.stderr.isatty() else "--silent",
                "--retry",
                "3",
                "--connect-timeout",
                "30",
                "--speed-limit",
                "1024",
                "--speed-time",
                "90",
                "--max-filesize",
                str(size),
                "--output",
                str(partial),
            ]
            resume = ["--continue-at", "-"] if start else []
            try:
                subprocess.run([*command, *resume, url], check=True)
            except subprocess.CalledProcessError as error:
                # GitHub codeload can reject resume requests. Never throw
                # away progress on a timeout or other transient curl error.
                if error.returncode != 33 or not start:
                    raise
                print(
                    f"Server cannot resume {name}. Restarting the download.", flush=True
                )
                subprocess.run([*command, url], check=True)
        verify(partial, name)
        partial.replace(path)
