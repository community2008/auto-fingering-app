"""Extract CC-BY-4.0 piano scores with **fing spines from NIFC Humdrum repositories."""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
from collections import Counter
from fractions import Fraction
from pathlib import Path

import numpy as np

V1_DIR = Path(__file__).resolve().parents[1]
if str(V1_DIR) not in sys.path:
    sys.path.insert(0, str(V1_DIR))

from common import is_clean_hand, normalize_notes, validate_sequence  # noqa: E402

TPQ = 10080  # Divides 1..64, triplets (3..96), quintuplets (5..40), septuplets (7..56)
NIFC_REPOS = (
    ("cfe", "https://github.com/pl-wnifc/humdrum-chopin-first-editions.git", "chopin-first-editions"),
    ("popc", "https://github.com/pl-wnifc/humdrum-polish-scores.git", "polish-scores"),
)
BAD_AIN_TERMS = (
    "organ",
    "physh",
    "viol",
    "cello",
    "cbass",
    "fagot",
    "flt",
    "oboe",
    "clar",
    "cor",
    "tromp",
    "tromb",
    "vox",
    "sopr",
    "canto",
    "alto",
    "tenor",
    "bass",
    "barit",
    "guit",
    "harp",
    "lute",
    "harm",
)
BAD_FILENAME_TERMS = ("violino", "violoncello", "viola", "organ")
LETTER_PC = {"c": 0, "d": 2, "e": 4, "f": 5, "g": 7, "a": 9, "b": 11}
DURATION_RE = re.compile(r"^[^A-Ga-gr]*?(\d+(?:%\d+)?|0+)(\.*)")
PITCH_RE = re.compile(r"([A-Ga-g]+)")
ACC_RE = re.compile(r"([#-]+|n)?")


def ensure_nifc_repos(raw_dir: Path) -> Path:
    """Shallow-clone NIFC Humdrum repositories into `raw_dir/nifc` if absent."""
    nifc_dir = raw_dir / "nifc"
    nifc_dir.mkdir(parents=True, exist_ok=True)
    for _, url, folder in NIFC_REPOS:
        dest = nifc_dir / folder
        if (dest / ".git").exists():
            continue
        print(f"[nifc] Cloning {url} -> {dest}", flush=True)
        subprocess.run(["git", "clone", "--depth", "1", url, str(dest)], check=True)
    return nifc_dir


def _parse_kern_duration_ticks(tok: str) -> int | None:
    """Return duration in ticks (`TPQ = 10080`), 0 for grace notes, or None for unparseable."""
    if not tok or tok == ".":
        return None
    if "q" in tok or "Q" in tok:
        return 0
    m = DURATION_RE.search(tok)
    if not m:
        return None
    num_str, dots_str = m.group(1), m.group(2)
    if set(num_str) == {"0"}:
        # '0' = breve (2 whole notes), '00' = longa (4), '000' = maxima (8)
        base = Fraction(4 * TPQ * (1 << len(num_str)), 1)
    elif "%" in num_str:
        a_str, b_str = num_str.split("%", 1)
        a, b = int(a_str), int(b_str)
        if a <= 0 or b <= 0:
            return None
        base = Fraction(4 * TPQ * b, a)
    else:
        d = int(num_str)
        if d <= 0:
            return None
        base = Fraction(4 * TPQ, d)
    nd = len(dots_str)
    if nd > 0:
        base = base * Fraction((1 << (nd + 1)) - 1, 1 << nd)
    return max(1, int(round(float(base))))


def _parse_kern_note(subtok: str) -> tuple[int, bool, bool, int] | None:
    """
    Parse one **kern note token (not chord-split).
    Returns `(midi, is_tie_start, is_tie_cont, dur_ticks)` or None for rests/grace/invalid.
    """
    if not subtok or subtok == "." or "q" in subtok or "Q" in subtok:
        return None
    # Rests may have staff position letters like '8rFyy'
    if "r" in subtok:
        return None
    dur = _parse_kern_duration_ticks(subtok)
    if not dur or dur <= 0:
        return None
    m = PITCH_RE.search(subtok)
    if not m:
        return None
    letters = m.group(1)
    ch = letters[0]
    n_rep = len(letters)
    # In Humdrum **kern, 'c' is middle C (MIDI 60), 'cc' is C5 (72), 'C' is C3 (48), 'CC' is C2 (36).
    base_pc = LETTER_PC[ch.lower()]
    octave_midi = (60 + 12 * (n_rep - 1)) if ch.islower() else (48 - 12 * (n_rep - 1))
    acc = 0
    m_acc = ACC_RE.match(subtok[m.end() :])
    if m_acc and m_acc.group(1):
        for sym in m_acc.group(1):
            if sym == "#":
                acc += 1
            elif sym == "-":
                acc -= 1
    midi = octave_midi + base_pc + acc
    if not (21 <= midi <= 108):
        return None
    # Check tie markers carefully (avoid '[' if used as slur? In **kern ties are '[', '_', ']')
    tie_start = "[" in subtok
    tie_stop_only = (("_" in subtok) or ("]" in subtok)) and not tie_start
    return midi, tie_start, tie_stop_only, dur


def _select_piano_kern_columns(lines: list[str], fname_lower: str) -> tuple[list[int], dict[int, int]] | None:
    """
    Identify the 2 piano **kern base spine columns (0=lower, 1=higher) and **fing->**kern map.
    Returns `(piano_kcols_2, fing_col_to_kcol)` or None if not a valid 2-hand piano score.
    """
    if any(b in fname_lower for b in BAD_FILENAME_TERMS):
        return None
    hdr = next((l for l in lines if l.startswith("**")), None)
    if hdr is None:
        return None
    cols = hdr.split("\t")
    if "**fing" not in cols or "**text" in cols:
        return None
    ain = next((l[7:].strip().lower() for l in lines if l.startswith("!!!AIN:")), "")
    if any(b in ain for b in BAD_AIN_TERMS):
        return None

    k_cols = [i for i, c in enumerate(cols) if c == "**kern"]
    if len(k_cols) == 2:
        # Check clefs if AIN is missing: reject obvious non-keyboard pairs like tenor/alto clefs
        piano_k = list(k_cols)
    elif len(k_cols) > 2:
        p_k: list[int] = []
        for l in lines[:120]:
            if not l.startswith("*"):
                continue
            ts = l.split("\t")
            if len(ts) != len(cols):
                continue
            for kc in k_cols:
                tl = ts[kc].lower()
                if tl.startswith("*i") and any(w in tl for w in ("piano", "forte", "'pf")):
                    if kc not in p_k:
                        p_k.append(kc)
        if len(p_k) != 2:
            return None
        piano_k = sorted(p_k)
    else:
        return None

    # Map each **fing column to nearest preceding piano **kern (checking *staff if unambiguous)
    staff_of_col: dict[int, str] = {}
    for l in lines[:80]:
        if not l.startswith("*"):
            continue
        ts = l.split("\t")
        if len(ts) != len(cols):
            continue
        for ci, tok in enumerate(ts):
            if tok.startswith("*staff") and "/" not in tok and ci not in staff_of_col:
                staff_of_col[ci] = tok

    staff_to_k = {staff_of_col[kc]: kc for kc in piano_k if kc in staff_of_col}
    piano_set = set(piano_k)
    fing_to_k: dict[int, int] = {}
    for ci, c in enumerate(cols):
        if c != "**fing":
            continue
        stf = staff_of_col.get(ci)
        if stf and stf in staff_to_k:
            fing_to_k[ci] = staff_to_k[stf]
            continue
        prev_k = [kc for kc in k_cols if kc < ci]
        if prev_k and prev_k[-1] in piano_set:
            fing_to_k[ci] = prev_k[-1]

    if not fing_to_k:
        return None
    return piano_k, fing_to_k


def _update_spines(
    state: list[tuple[str, int | None, int | None]],
    ts: list[str],
) -> list[tuple[str, int | None, int | None]]:
    """Track Humdrum spine splits (`*^`), merges (`*v`), swaps (`*x`), adds (`*+`), and ends (`*-`)."""
    nxt: list[tuple[str, int | None, int | None]] = []
    i = 0
    while i < len(ts):
        tok = ts[i]
        cur = state[i] if i < len(state) else ("?", None, None)
        if tok == "*^":
            nxt.append(cur)
            nxt.append(cur)
            i += 1
        elif tok == "*v":
            nxt.append(cur)
            i += 1
            while i < len(ts) and ts[i] == "*v":
                i += 1
        elif tok == "*-":
            i += 1
        elif tok == "*+":
            nxt.append(cur)
            nxt.append(("?", None, None))
            i += 1
        elif tok == "*x":
            cur2 = state[i + 1] if i + 1 < len(state) else ("?", None, None)
            nxt.append(cur2)
            nxt.append(cur)
            i += 2
        else:
            nxt.append(cur)
            i += 1
    return nxt


def _parse_single_fing_digits(ftok: str) -> list[int] | None:
    """Parse space/NBSP-separated single digits 1..5 in one **fing cell; reject substitutions/non-digits."""
    parts = ftok.replace("\xa0", " ").strip().split()
    if not parts:
        return None
    out: list[int] = []
    for p in parts:
        if len(p) != 1 or p not in "12345":
            return None
        out.append(int(p))
    return out


def parse_krn_piano_file(path: Path, repo_tag: str) -> list[dict]:
    """Parse one NIFC Humdrum .krn file into clean RH/LH hand sequences."""
    raw_bytes = path.read_bytes()
    if b"**fing" not in raw_bytes:
        return []
    lines = raw_bytes.decode("utf-8", errors="ignore").splitlines()
    sel = _select_piano_kern_columns(lines, path.name.lower())
    if sel is None:
        return []
    piano_k, fing_to_k = sel

    hdr_idx = next(i for i, l in enumerate(lines) if l.startswith("**"))
    cols = lines[hdr_idx].split("\t")
    # state entries: (spine_type, base_kcol_or_None, sub_info)
    state: list[tuple[str, int | None, int | None]] = []
    for ci, c in enumerate(cols):
        if c == "**kern" and ci in piano_k:
            state.append(("pkern", ci, None))
        elif c == "**kern":
            state.append(("okern", None, None))
        elif c == "**fing" and ci in fing_to_k:
            state.append(("pfing", fing_to_k[ci], None))
        else:
            state.append(("other", None, None))

    bpm = 120.0
    cur_tick = 0
    # Per base_kcol: raw_notes = [[tick, dur, midi, finger], ...]
    raw_by_k: dict[int, list[list[int]]] = {kc: [] for kc in piano_k}
    open_ties: dict[tuple[int, int], int] = {}  # (kc, midi) -> note_idx in raw_by_k[kc]
    # pending_chords entries: (group_tag, n_idxs, n_midis, f_digs)
    pending_chords: dict[int, list[tuple[str, list[int], list[int], list[int]]]] = {kc: [] for kc in piano_k}
    clefs_by_k: dict[int, list[str]] = {kc: [] for kc in piano_k}
    staff_by_k: dict[int, list[int]] = {kc: [] for kc in piano_k}

    for line in lines[hdr_idx + 1 :]:
        if not line or line.startswith(("!", "=")):
            continue
        ts = line.split("\t")
        if line.startswith("**"):
            break
        if line.startswith("*"):
            for ci, tok in enumerate(ts):
                if ci >= len(state):
                    break
                tp, bk, _ = state[ci]
                if tok.startswith("*MM") and tok[3:].replace(".", "", 1).isdigit():
                    val = float(tok[3:])
                    if 25.0 <= val <= 300.0:
                        bpm = val
                elif tp == "pkern" and bk is not None:
                    if tok.startswith("*clef"):
                        clefs_by_k[bk].append(tok)
                    elif tok.startswith("*staff") and tok[6:].isdigit():
                        staff_by_k[bk].append(int(tok[6:]))
            if any(t in ("*^", "*v", "*-", "*+", "*x") for t in ts):
                state = _update_spines(state, ts)
                if not state:
                    break
            continue

        # Data line: compute exact time advance across all rhythm spines (**kern)
        step_ticks = None
        has_grace = False
        per_k_cells: dict[int, list[tuple[int, list[int], list[int]]]] = {kc: [] for kc in piano_k}
        per_f_cells: dict[int, list[list[int]]] = {kc: [] for kc in piano_k}
        has_bad_f_cell: dict[int, bool] = {kc: False for kc in piano_k}

        for ci, tok in enumerate(ts):
            if ci >= len(state):
                break
            tp, bk, _ = state[ci]
            if tp in ("pkern", "okern") and tok != ".":
                subtoks = tok.split()
                for st in subtoks:
                    if "q" in st or "Q" in st:
                        has_grace = True
                        continue
                    dt = _parse_kern_duration_ticks(st)
                    if dt and dt > 0:
                        step_ticks = dt if step_ticks is None else min(step_ticks, dt)

            if tp == "pkern" and bk is not None and tok != ".":
                attack_idxs: list[int] = []
                attack_midis: list[int] = []
                for subtok in tok.split():
                    parsed = _parse_kern_note(subtok)
                    if parsed is None:
                        continue
                    midi, tie_start, tie_stop_only, dur = parsed
                    if tie_stop_only:
                        nidx = open_ties.get((bk, midi))
                        if nidx is not None:
                            n_item = raw_by_k[bk][nidx]
                            n_item[1] = max(n_item[1], (cur_tick + dur) - n_item[0])
                            if "]" in subtok:
                                open_ties.pop((bk, midi), None)
                        continue
                    idx_new = len(raw_by_k[bk])
                    raw_by_k[bk].append([cur_tick, dur, midi, 0])
                    if tie_start:
                        open_ties[(bk, midi)] = idx_new
                    attack_idxs.append(idx_new)
                    attack_midis.append(midi)
                if attack_idxs:
                    per_k_cells[bk].append((ci, attack_idxs, attack_midis))

            elif tp == "pfing" and bk is not None and tok != ".":
                digits = _parse_single_fing_digits(tok)
                if digits is None:
                    has_bad_f_cell[bk] = True
                else:
                    per_f_cells[bk].append(digits)

        # Match **fing cells to note attacks in each piano hand
        for kc in piano_k:
            f_cells = per_f_cells[kc]
            k_cells = per_k_cells[kc]
            if not f_cells or has_bad_f_cell[kc] or not k_cells:
                continue
            if len(k_cells) == len(f_cells):
                for (_, n_idxs, n_midis), f_digs in zip(k_cells, f_cells):
                    if len(f_digs) == 1 and len(set(n_midis)) == 1:
                        raw_by_k[kc][n_idxs[0]][3] = f_digs[0]
                    elif len(n_idxs) != len(f_digs):
                        continue
                    elif len(n_idxs) == 1:
                        raw_by_k[kc][n_idxs[0]][3] = f_digs[0]
                    else:
                        pending_chords[kc].append(("cell", n_idxs, n_midis, f_digs))
            else:
                flat_idxs = [i for _, idxs, _ in k_cells for i in idxs]
                flat_midis = [m for _, _, ms in k_cells for m in ms]
                flat_f = [d for fc in f_cells for d in fc]
                gtag = "split" if (len(k_cells) == 1 and len(f_cells) >= 2) else "cell"
                if len(flat_f) == 1 and len(set(flat_midis)) == 1:
                    raw_by_k[kc][flat_idxs[0]][3] = flat_f[0]
                elif len(flat_idxs) == len(flat_f):
                    if len(flat_idxs) == 1:
                        raw_by_k[kc][flat_idxs[0]][3] = flat_f[0]
                    else:
                        pending_chords[kc].append((gtag, flat_idxs, flat_midis, flat_f))

        if step_ticks is not None:
            cur_tick += step_ticks
        elif not has_grace:
            # Skip unexpected non-rhythm lines safely without advancing negative/zero forever
            pass

    if not any(raw_by_k.values()):
        return []

    # Determine LH vs RH from median pitches & clefs
    k0, k1 = piano_k[0], piano_k[1]
    med0 = float(np.median([x[2] for x in raw_by_k[k0]])) if raw_by_k[k0] else 48.0
    med1 = float(np.median([x[2] for x in raw_by_k[k1]])) if raw_by_k[k1] else 72.0
    if raw_by_k[k0] and raw_by_k[k1]:
        if med0 <= med1:
            hand_by_k = {k0: "LH", k1: "RH"}
        else:
            hand_by_k = {k1: "LH", k0: "RH"}
    else:
        hand_by_k = {k0: "LH", k1: "RH"}

    # Resolve multi-note chord alignment convention (asc / tok / desc) per (hand, group_tag)
    for kc in piano_k:
        hname = hand_by_k[kc]
        hsign = 1 if hname == "RH" else -1
        for gtag in ("cell", "split"):
            items_g = [(ni, ms, fs) for gt, ni, ms, fs in pending_chords[kc] if gt == gtag]
            if not items_g:
                continue
            mode_scores = {"asc": 0, "tok": 0, "desc": 0}
            for _n_idxs, n_midis, f_digs in items_g:
                k = len(n_midis)
                asc_perm = sorted(range(k), key=lambda i: n_midis[i])
                desc_perm = asc_perm[::-1]
                perms = {"asc": asc_perm, "tok": list(range(k)), "desc": desc_perm}
                for mode, perm in perms.items():
                    paired = sorted(zip(perm, f_digs), key=lambda p: n_midis[p[0]] * hsign)
                    fseq = [f for _, f in paired]
                    if all(a < b for a, b in zip(fseq, fseq[1:])):
                        mode_scores[mode] += 1

            # Precedence on ties: official Humdrum asc > token order > desc
            best_mode = max(("asc", "tok", "desc"), key=lambda m: (mode_scores[m], {"asc": 3, "tok": 2, "desc": 1}[m]))
            for n_idxs, n_midis, f_digs in items_g:
                k = len(n_idxs)
                if best_mode == "tok":
                    order_idxs = n_idxs
                elif best_mode == "asc":
                    order_idxs = sorted(n_idxs, key=lambda i: raw_by_k[kc][i][2])
                else:
                    order_idxs = sorted(n_idxs, key=lambda i: -raw_by_k[kc][i][2])
                for ni, f in zip(order_idxs, f_digs):
                    raw_by_k[kc][ni][3] = f

    sec = 60.0 / bpm / float(TPQ)
    pid = f"nifc_{repo_tag}_{path.stem}"
    norm_by_hand: dict[str, tuple[list[list[int]], list[int]]] = {}
    for kc in piano_k:
        if not raw_by_k[kc]:
            continue
        notes_norm, labels_norm = normalize_notes([(t, d, m, f) for t, d, m, f in raw_by_k[kc]])
        if notes_norm:
            hname = hand_by_k[kc]
            if hname in norm_by_hand:
                # Merge cleanly if degenerate same-hand detection occurred
                prev_n, prev_l = norm_by_hand[hname]
                combined = [(t, d, m, f) for (t, d, m), f in zip(prev_n + notes_norm, prev_l + labels_norm)]
                notes_norm, labels_norm = normalize_notes(combined)
            norm_by_hand[hname] = (notes_norm, labels_norm)

    out_rows: list[dict] = []
    for hname, (notes_norm, labels_norm) in norm_by_hand.items():
        if sum(1 for f in labels_norm if f > 0) < 5:
            continue
        other = "LH" if hname == "RH" else "RH"
        other_notes = norm_by_hand[other][0] if other in norm_by_hand else None
        row = {
            "name": f"{pid}-{hname}",
            "piece_id": pid,
            "hand": hname,
            "sec": sec,
            "notes": notes_norm,
            "labels": [labels_norm],
            "other_hand_notes": other_notes,
            "source": "nifc_humdrum_v2",
            "tier": 1,
            "domain": "score",
            "license": "CC-BY-4.0",
        }
        validate_sequence(row)
        out_rows.append(row)
    return out_rows


def extract_humdrum_nifc_v2(raw_dir: Path) -> tuple[list[dict], dict[str, int]]:
    """Clone/scan NIFC Chopin & Polish Scores Humdrum repos into validated piano sequences."""
    nifc_dir = ensure_nifc_repos(raw_dir)
    rows: list[dict] = []
    stats = Counter()
    for tag, _, folder in NIFC_REPOS:
        for p in sorted((nifc_dir / folder).rglob("*.krn")):
            stats[f"{tag}_files"] += 1
            parsed = parse_krn_piano_file(p, tag)
            if parsed:
                stats[f"{tag}_piano_files"] += 1
                rows.extend(parsed)
    stats["hands"] = len(rows)
    stats["labels"] = sum(sum(map(bool, r["labels"][0])) for r in rows)
    return rows, dict(stats)


def _audit_rows(rows: list[dict]) -> None:
    by_h: dict[str, list[dict]] = {"RH": [], "LH": []}
    for r in rows:
        by_h[r["hand"]].append(r)

    for tag, filt in (("ALL", lambda r: True), ("CLEAN_ONLY", lambda r: is_clean_hand(r)[0])):
        for hand, all_rs in by_h.items():
            rs = [r for r in all_rs if filt(r)]
            hsign = 1 if hand == "RH" else -1
            clean_ok = ch_ok = ch_bad = ch_dup = st_ok = st_bad = lbls = 0
            reasons = Counter()
            for r in all_rs:
                ok, reason = is_clean_hand(r)
                if ok:
                    if filt(r):
                        clean_ok += 1
                elif tag == "ALL":
                    reasons[reason] += 1
            for r in rs:
                notes, labs = r["notes"], r["labels"][0]
                lbls += sum(1 for f in labs if f > 0)
                by_t: dict[int, list[tuple[int, int]]] = {}
                for (t, _, m), f in zip(notes, labs):
                    if f > 0:
                        by_t.setdefault(t, []).append((m * hsign, f))
                for items in by_t.values():
                    if len(items) < 2:
                        continue
                    items.sort()
                    fs = [f for _, f in items]
                    if len(set(fs)) < len(fs):
                        ch_dup += 1
                    elif all(a < b for a, b in zip(fs, fs[1:])):
                        ch_ok += 1
                    else:
                        ch_bad += 1
                for i in range(len(notes) - 1):
                    t0, _, m0 = notes[i]
                    t1, _, m1 = notes[i + 1]
                    f0, f1 = labs[i], labs[i + 1]
                    if f0 and f1 and t1 > t0:
                        dm = (m1 - m0) * hsign
                        if 1 <= dm <= 4:
                            if f1 > f0:
                                st_ok += 1
                            elif f1 < f0:
                                st_bad += 1
            ch_tot = max(1, ch_ok + ch_bad + ch_dup)
            st_tot = max(1, st_ok + st_bad)
            print(
                f"[nifc_{tag} {hand}] hands={len(rs)} clean={clean_ok}/{len(all_rs)} labels={lbls} "
                f"ch_mono={ch_ok/ch_tot:.2%} ({ch_ok}/{ch_bad}/{ch_dup}) "
                f"st_mono={st_ok/st_tot:.2%} ({st_ok}/{st_bad}) drops={dict(reasons)}",
                flush=True,
            )


def main() -> None:
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--raw-dir", type=Path, default=Path(".scratch/fingering/v2/raw"))
    args = cli.parse_args()
    rows, stats = extract_humdrum_nifc_v2(args.raw_dir)
    print("NIFC Humdrum extraction stats:", stats, flush=True)
    _audit_rows(rows)


if __name__ == "__main__":
    main()
