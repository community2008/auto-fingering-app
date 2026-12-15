"""Exhaustive Mutopia & LilyPond AST-based piano fingering extractor."""

from __future__ import annotations

import posixpath
import re
import sys
from pathlib import Path
from zipfile import ZipFile

V1_DIR = Path(__file__).resolve().parents[1]
if str(V1_DIR) not in sys.path:
    sys.path.insert(0, str(V1_DIR))

import ly.document  # noqa: E402
import ly.music  # noqa: E402
import ly.music.items as I  # noqa: E402
from data import Collector, join_score_tokens, merge_contacts  # noqa: E402
from ly.pitch.rel2abs import rel2abs  # noqa: E402

from common import validate_sequence  # noqa: E402


def expand_lilypond_includes(
    read_file,
    entry_path: str,
    visited: set[str] | None = None,
) -> str:
    """Recursively inline local \\include directives inside a zip or folder."""
    if visited is None:
        visited = set()
    norm = posixpath.normpath(entry_path)
    if norm in visited:
        return ""
    visited.add(norm)
    text = read_file(norm)
    if text is None:
        return ""
    parent = posixpath.dirname(norm)

    def repl(match: re.Match) -> str:
        inc = match.group(1)
        cand = posixpath.normpath(posixpath.join(parent, inc))
        if read_file(cand) is not None:
            return expand_lilypond_includes(read_file, cand, visited)
        return match.group(0)

    return re.sub(r'\\include\s+"([^"]+)"', repl, text)


def extract_pianostaff_from_ly(
    text: str,
    piece_base: str,
    source: str,
    license_name: str,
) -> list[dict]:
    """Parse LilyPond text via python-ly AST, finding all PianoStaff (RH, LH) pairs."""
    joined = join_score_tokens(text)
    d = ly.document.Document(joined, mode="lilypond")
    try:
        rel2abs(ly.document.Cursor(d))
    except Exception:
        pass
    plain = d.plaintext()
    doc = ly.music.document(d)

    seen_hashes: set[tuple[int, int, int, int]] = set()
    rows: list[dict] = []
    p_idx = 0

    for ps in doc.find(I.Context):
        if ps.context() not in ("PianoStaff", "GrandStaff"):
            continue
        staves = [s for s in ps.find(I.Context) if s.context() == "Staff"]
        if len(staves) != 2:
            continue
        staff_outs: list[list] = []
        for s in staves:
            obj = Collector(plain)
            try:
                obj.read(s)
            except Exception:
                obj.out = []
            staff_outs.append(obj.out)
        rh_raw, lh_raw = staff_outs
        if not rh_raw and not lh_raw:
            continue
        sig = (
            len(rh_raw),
            sum(n[3] > 0 for n in rh_raw),
            len(lh_raw),
            sum(n[3] > 0 for n in lh_raw),
        )
        if sig in seen_hashes:
            continue
        seen_hashes.add(sig)

        pid = f"{piece_base}_{p_idx}"
        p_idx += 1
        for hand, raw in (("RH", rh_raw), ("LH", lh_raw)):
            if not raw:
                continue
            ex = merge_contacts(pid, "train", hand, [list(n) for n in raw])
            if not ex or sum(1 for f in ex["labels"][0] if f) < 8:
                continue
            ex.update(
                {
                    "piece_id": pid,
                    "source": source,
                    "tier": 1,
                    "domain": "score",
                    "license": license_name,
                }
            )
            try:
                validate_sequence(ex)
                rows.append(ex)
            except ValueError:
                pass
    return rows


def extract_mutopia_v2(zip_path: Path) -> list[dict]:
    """Scan all solo/duet PianoStaff .ly scores in mutopia.zip."""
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

        ly_files = sorted(n for n in all_names if n.endswith(".ly") and "/ftp/" in n)
        ly_set = set(ly_files)

        for n in ly_files:
            # Skip redundant Letter edition when A4 edition sits beside it
            if n.endswith("-let.ly") and (n[:-7] + "-a4.ly") in ly_set:
                continue
            raw_txt = read_entry(n) or ""
            if "\\score" not in raw_txt and "PianoStaff" not in raw_txt and "GrandStaff" not in raw_txt:
                continue
            full_txt = expand_lilypond_includes(read_entry, n)
            if "PianoStaff" not in full_txt and "GrandStaff" not in full_txt:
                continue
            if "Guitar" in full_txt or "guitar" in n.lower() or "Pedal" in full_txt:
                continue
            if "\\lyrics" in full_txt or "\\lyricmode" in full_txt or "ChoirStaff" in full_txt:
                continue
            m_inst = re.search(r'instrument\s*=\s*"([^"]*)"', full_txt, re.I)
            inst = m_inst.group(1) if m_inst else ""
            if inst and not re.search(
                r"piano|harpsichord|klavier|clavier|cembalo|fortepiano|pianoforte|keyboard",
                inst,
                re.I,
            ):
                continue
            if not re.search(r"[-_^][1-5](?!\d)", full_txt):
                continue
            rel = n.split("/ftp/", 1)[1][:-3].replace("/", "_")
            rows.extend(
                extract_pianostaff_from_ly(
                    full_txt,
                    piece_base=f"mut2_{rel}",
                    source="mutopia_v2",
                    license_name="mutopia-open",
                )
            )
    return rows


if __name__ == "__main__":
    p = Path(".scratch/fingering/mutopia.zip")
    if p.exists():
        res = extract_mutopia_v2(p)
        print(
            "Mutopia v2 hands:",
            len(res),
            "labels:",
            sum(sum(map(bool, r["labels"][0])) for r in res),
        )
