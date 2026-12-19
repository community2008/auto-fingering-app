"""V2.3 pseudo-labeling & soft teacher-logit export over unlabeled PDMX & score rows."""

from __future__ import annotations

import argparse
import json
import multiprocessing as mp
import sys
from pathlib import Path

import numpy as np
import torch

ROOT = Path(__file__).resolve().parents[3]
V2_PY_DIR = ROOT / "python" / "fingering_v2"
if str(V2_PY_DIR) not in sys.path:
    sys.path.insert(0, str(V2_PY_DIR))

from crf import (  # noqa: E402
    crf_25_marginals_np,
    crf_25_viterbi_np,
    crf_125_marginals_np,
    crf_125_viterbi_np,
    lift_25_to_125_np,
)
from features import encode_sequence  # noqa: E402
from train import load_checkpoint_model, predict_full_sequence  # noqa: E402


def _filter_chord_integrity(
    row: dict,
    vit_orig: np.ndarray,
    q_orig: np.ndarray,
    conf_thresh: float,
    mask_repeat_same: bool = False,
) -> list[int]:
    """Keep pseudo-labels with P >= conf_thresh, strictly monotonic chords, and optional repeat-same masking."""
    hand = row["hand"]
    sec = float(row.get("sec", 0.0))
    notes = row["notes"]
    n = len(notes)
    kept = [0] * n
    for i in range(n):
        f = int(vit_orig[i])
        p = float(q_orig[i, f - 1])
        if p >= conf_thresh:
            kept[i] = f

    i = 0
    while i < n:
        t0 = notes[i][0]
        j = i + 1
        while j < n and notes[j][0] == t0:
            j += 1
        if j - i >= 2:
            idxs = list(range(i, j))
            if hand == "LH":
                idxs.sort(key=lambda idx: -notes[idx][2])
            else:
                idxs.sort(key=lambda idx: notes[idx][2])
            assigned = [kept[idx] for idx in idxs if kept[idx] > 0]
            if len(assigned) >= 2:
                if len(set(assigned)) != len(assigned) or any(a >= b for a, b in zip(assigned, assigned[1:])):
                    for idx in idxs:
                        kept[idx] = 0
        i = j

    if mask_repeat_same and sec > 0.0:
        for i in range(1, n):
            if (
                notes[i][0] != notes[i - 1][0]
                and notes[i][2] == notes[i - 1][2]
                and (notes[i][0] - notes[i - 1][0]) * sec < 0.6
                and kept[i] > 0
                and kept[i] == int(vit_orig[i - 1])
            ):
                kept[i] = 0
                if kept[i - 1] == int(vit_orig[i - 1]):
                    kept[i - 1] = 0
    return kept


def _worker_shard(
    gpu_id: int,
    shard_rows: list[dict],
    ckpt_paths: list[str],
    weights: list[float],
    conf_thresh: float,
    min_labels: int,
    save_teacher_logits: bool,
    save_teacher_vit: bool,
    mask_repeat_same: bool,
    out_q: mp.Queue,
) -> None:
    if gpu_id == 5:
        raise RuntimeError("GPU 5 is marked faulty and must never be used")
    device = torch.device(f"cuda:{gpu_id}" if torch.cuda.is_available() and gpu_id >= 0 else "cpu")
    models = []
    for p, w in zip(ckpt_paths, weights):
        m, ckpt = load_checkpoint_model(Path(p), device)
        temp = float(ckpt.get("temperature", 1.0))
        models.append((m, w, temp))
    w_sum = sum(w for _, w, _ in models)
    ens_order = 2 if any(getattr(m, "crf_order", 1) == 2 for m, _, _ in models) else 1
    out_dim = 125 if ens_order == 2 else 25

    out_rows: list[dict] = []
    teacher_logits: dict[str, np.ndarray] = {}
    teacher_vit: dict[str, np.ndarray] = {}
    kept_labels = 0
    total_notes = 0
    for row in shard_rows:
        try:
            enc = encode_sequence(row)
        except Exception:
            continue
        n = len(enc["x"])
        order = enc["order"]
        inv_order = np.argsort(order)
        lg_ens = np.zeros((n, out_dim), dtype=np.float64)
        for m, w, temp in models:
            wn = w / w_sum
            _, lg = predict_full_sequence(m, enc, device, tta=getattr(m, "use_tta_default", True))
            scaled = lg / temp
            if ens_order == 2 and scaled.shape[-1] == 25:
                scaled = lift_25_to_125_np(scaled)
            lg_ens += wn * scaled
        lg_ens = lg_ens - lg_ens.mean(axis=-1, keepdims=True)

        if ens_order == 2:
            q_ord = np.exp(crf_125_marginals_np(lg_ens)[0])
            vit_ord = crf_125_viterbi_np(lg_ens)
        else:
            q_ord = np.exp(crf_25_marginals_np(lg_ens))
            vit_ord = crf_25_viterbi_np(lg_ens)
        q_orig = q_ord[inv_order]
        vit_orig = vit_ord[inv_order]

        is_already_labeled = any(row.get("labels", [[]])[0])
        if is_already_labeled:
            if save_teacher_logits:
                teacher_logits[row["name"]] = lg_ens.astype(np.float16)
            if save_teacher_vit:
                teacher_vit[row["name"]] = vit_ord.astype(np.int8)
            continue

        kept = _filter_chord_integrity(row, vit_orig, q_orig, conf_thresh, mask_repeat_same=mask_repeat_same)
        cnt = sum(1 for f in kept if f > 0)
        total_notes += n
        if cnt >= min_labels:
            kept_labels += cnt
            out_rows.append(
                {
                    **row,
                    "labels": [kept],
                    "source": "pdmx_pseudo",
                    "tier": 2,
                    "domain": "score",
                }
            )
            if save_teacher_logits:
                teacher_logits[row["name"]] = lg_ens.astype(np.float16)
            if save_teacher_vit:
                teacher_vit[row["name"]] = vit_ord.astype(np.int8)
    out_q.put((gpu_id, out_rows, teacher_logits, teacher_vit, kept_labels, total_notes))


def main() -> None:
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--input-json", type=Path, required=True)
    cli.add_argument("--extra-teacher-json", type=Path, default=None, help="Optional labeled clean scores to also export teacher logits")
    cli.add_argument("--checkpoints", type=Path, nargs="+", required=True)
    cli.add_argument("--weights", type=float, nargs="*", default=None)
    cli.add_argument("--output-json", type=Path, required=True)
    cli.add_argument("--teacher-logits-pt", type=Path, default=None)
    cli.add_argument("--teacher-vit-pt", type=Path, default=None)
    cli.add_argument("--conf-thresh", type=float, default=0.85)
    cli.add_argument("--min-labels", type=int, default=12)
    cli.add_argument("--mask-repeat-same", action="store_true")
    cli.add_argument("--gpus", type=int, nargs="+", default=[0, 1, 2, 3, 4, 6, 7])
    args = cli.parse_args()

    for g in args.gpus:
        if g == 5:
            raise ValueError("Refusing to use faulty GPU 5")

    rows = json.loads(args.input_json.read_bytes())
    if args.extra_teacher_json and (args.teacher_logits_pt or args.teacher_vit_pt):
        rows.extend(
            r for r in json.loads(args.extra_teacher_json.read_bytes()) if r.get("domain", "score") == "score"
        )

    raw_weights = args.weights or [1.0] * len(args.checkpoints)
    ckpt_strs = [str(p) for p in args.checkpoints]
    save_t = args.teacher_logits_pt is not None
    save_v = args.teacher_vit_pt is not None

    ctx = mp.get_context("spawn")
    q: mp.Queue = ctx.Queue()
    shards = [rows[i :: len(args.gpus)] for i in range(len(args.gpus))]
    procs = []
    for gpu_id, shard in zip(args.gpus, shards):
        if not shard:
            continue
        p = ctx.Process(
            target=_worker_shard,
            args=(
                gpu_id,
                shard,
                ckpt_strs,
                raw_weights,
                args.conf_thresh,
                args.min_labels,
                save_t,
                save_v,
                args.mask_repeat_same,
                q,
            ),
        )
        p.start()
        procs.append(p)

    all_out: list[dict] = []
    all_teacher: dict[str, np.ndarray] = {}
    all_vit: dict[str, np.ndarray] = {}
    tot_kept = 0
    tot_notes = 0
    for _ in procs:
        _gid, sub_rows, sub_t, sub_v, kl, tn = q.get()
        all_out.extend(sub_rows)
        all_teacher.update(sub_t)
        all_vit.update(sub_v)
        tot_kept += kl
        tot_notes += tn
    for p in procs:
        p.join()

    args.output_json.parent.mkdir(parents=True, exist_ok=True)
    args.output_json.write_text(json.dumps(all_out, separators=(",", ":")), encoding="utf-8")
    if args.teacher_logits_pt:
        args.teacher_logits_pt.parent.mkdir(parents=True, exist_ok=True)
        torch.save(all_teacher, args.teacher_logits_pt)
        print(f"Saved {len(all_teacher)} teacher logit tensors -> {args.teacher_logits_pt}", flush=True)
    if args.teacher_vit_pt:
        args.teacher_vit_pt.parent.mkdir(parents=True, exist_ok=True)
        torch.save(all_vit, args.teacher_vit_pt)
        print(f"Saved {len(all_vit)} teacher Viterbi tensors -> {args.teacher_vit_pt}", flush=True)
    print(
        f"Pseudo-labeled {len(all_out)} hands with {tot_kept}/{max(1, tot_notes)} "
        f"({tot_kept/max(1,tot_notes):.1%}) high-confidence labels >= {args.conf_thresh:.2f} -> {args.output_json}",
        flush=True,
    )


if __name__ == "__main__":
    main()
