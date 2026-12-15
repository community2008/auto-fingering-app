"""V2.3 Ensemble inference with D4-Mirror TTA, temperature scaling, & structured potentials export."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
import torch

from crf import (
    crf_25_marginals_np,
    crf_25_transition_matrices_np,
    crf_25_viterbi_np,
    crf_125_marginals_np,
    crf_125_transition_matrices_np,
    crf_125_viterbi_np,
    lift_25_to_125_np,
)
from features import encode_sequence
from models import ArMotorNet, IterativeMotorRefiner, beam_search_ar_marginals, compute_motor_state_features
from models.heads import compute_pair_rel_features
from train import load_checkpoint_model, predict_full_sequence
from train_ar import load_ar_checkpoint_model


def load_any_checkpoint(ckpt_path: Path, device: torch.device) -> tuple[torch.nn.Module, dict]:
    ckpt = torch.load(ckpt_path, map_location="cpu", weights_only=False)
    if ckpt.get("config", {}).get("arch") == "armotor":
        return load_ar_checkpoint_model(ckpt_path, device)
    return load_checkpoint_model(ckpt_path, device)


def blend_ar_marginals_np(
    marg_orig: np.ndarray,
    ar_models: list[tuple[ArMotorNet, float, float]],
    enc: dict,
    device: torch.device,
    anc_ordered: np.ndarray | None,
    anchors_orig: np.ndarray | None,
    inv_order: np.ndarray,
    tta: bool,
    ar_alpha: float,
    beam_size: int = 8,
) -> np.ndarray:
    """Linearly pool calibrated ArMotorNet beam marginals with CRF marginals, preserving anchors."""
    if not ar_models or ar_alpha <= 0.0 or len(marg_orig) == 0:
        return marg_orig
    ar_w_sum = sum(w for _, w, _ in ar_models)
    p_ar_avg = np.zeros_like(marg_orig, dtype=np.float64)
    for ar_m, w_ar, t_ar in ar_models:
        q_ar, _ = beam_search_ar_marginals(
            ar_m,
            enc,
            device,
            beam_size=beam_size,
            anchors=anc_ordered,
            tta=(tta and getattr(ar_m, "use_tta_default", True)),
            temperature=1.0,
        )
        q_scaled = q_ar[inv_order].astype(np.float64) / max(1e-3, float(t_ar))
        m_ar = q_scaled.max(axis=1, keepdims=True)
        p_ar = np.exp(q_scaled - m_ar)
        p_ar /= p_ar.sum(axis=1, keepdims=True)
        p_ar_avg += (w_ar / ar_w_sum) * p_ar
    p_blend = (1.0 - float(ar_alpha)) * np.exp(marg_orig.astype(np.float64)) + float(ar_alpha) * p_ar_avg
    blended = np.log(np.maximum(1e-9, p_blend))
    if anchors_orig is not None:
        for i, a in enumerate(anchors_orig):
            if 1 <= a <= 5:
                blended[i] = -10.0
                blended[i, int(a) - 1] = 0.0
    m = blended.max(axis=1, keepdims=True)
    blended = blended - (m + np.log(np.exp(blended - m).sum(axis=1, keepdims=True)))
    return blended.astype(np.float32)


def _to_pmi_matrix(mat25: np.ndarray) -> np.ndarray:
    """Doubly-center 5x5 matrix to extract pure pairwise synergy without double-counting unary."""
    m = mat25.astype(np.float64).reshape(-1, 5, 5)
    m = m - m.mean(axis=-1, keepdims=True)
    m = m - m.mean(axis=-2, keepdims=True)
    return m.reshape(-1, 25)


def _apply_motif_pooling(
    lg_total: np.ndarray,
    pos: np.ndarray,
    slice_ids: np.ndarray,
    alpha: float,
) -> np.ndarray:
    """Blend CRF logits across repeated identical 4-note pitch-contour motifs within one hand."""
    if alpha <= 0.0 or len(lg_total) < 4:
        return lg_total
    n = len(lg_total)
    groups: dict[tuple[int, int, int], list[int]] = {}
    for i in range(1, n - 2):
        if not (slice_ids[i - 1] < slice_ids[i] < slice_ids[i + 1] < slice_ids[i + 2]):
            continue
        key = (
            int(round(float(pos[i] - pos[i - 1]) * 2.0)),
            int(round(float(pos[i + 1] - pos[i]) * 2.0)),
            int(round(float(pos[i + 2] - pos[i + 1]) * 2.0)),
        )
        groups.setdefault(key, []).append(i)
    out = lg_total.copy()
    for idxs in groups.values():
        if len(idxs) >= 2:
            mean_lg = lg_total[idxs].mean(axis=0)
            out[idxs] = (1.0 - alpha) * lg_total[idxs] + alpha * mean_lg[None, :]
    return out


@torch.no_grad()
def predict_ensemble_potentials(
    models_and_weights: list[tuple[torch.nn.Module, float, float]],
    refiners: list[tuple[torch.nn.Module, float, float]],
    example: dict,
    device: torch.device,
    anchors: np.ndarray | None = None,
    tta: bool = True,
    motif_pool: float = 0.0,
    ar_models: list[tuple[ArMotorNet, float, float]] | None = None,
    ar_alpha: float = 0.25,
    beam_size: int = 8,
) -> dict:
    """
    Run V2.4 ensemble prediction (supports mixed 1st/2nd-order CRF & 108/176-dim models)
    with optional D4-Mirror TTA, returning structured potentials in original note order (0..N-1).
    """
    enc = encode_sequence(example)
    n = len(enc["x"])
    order = enc["order"]
    inv_order = np.argsort(order)

    ens_order = 2 if any(getattr(m, "crf_order", 1) == 2 for m, _, _ in models_and_weights + refiners) else 1
    out_dim = 125 if ens_order == 2 else 25
    lg_total = np.zeros((n, out_dim), dtype=np.float64)
    voice_u, voice_v = enc["voice_u"], enc["voice_v"]
    intra_u, intra_v = enc["intra_u"], enc["intra_v"]
    vp_total = np.zeros((len(voice_u), 25), dtype=np.float64)
    ip_total = np.zeros((len(intra_u), 25), dtype=np.float64)

    w_sum = sum(w for _, w, _ in models_and_weights)
    black_t = torch.from_numpy(enc["x"][:, 1]).to(device)
    bpos = torch.from_numpy(enc["pos"]).to(device)
    bmid = torch.from_numpy(enc["midis"]).to(device)
    bt = torch.from_numpy(enc["t_sec"]).to(device)
    bdur = torch.from_numpy(enc["dur_sec"]).to(device)

    def add_pair_scores(model, h_np: np.ndarray, weight: float, temp: float):
        nonlocal vp_total, ip_total
        h_t = torch.from_numpy(h_np).to(device)
        if len(voice_u) > 0:
            vu_t = torch.from_numpy(voice_u).to(device)
            vv_t = torch.from_numpy(voice_v).to(device)
            rel = compute_pair_rel_features(
                bpos[vu_t], bpos[vv_t], bmid[vu_t], bmid[vv_t], bt[vu_t], bt[vv_t], black_t[vu_t], black_t[vv_t],
                dur_u=bdur[vu_t],
            )
            vp = model.heads.score_pairs(h_t[vu_t], h_t[vv_t], rel).float().cpu().numpy()
            vp = _to_pmi_matrix(vp) / temp
            vp_total += weight * vp
        if len(intra_u) > 0:
            iu_t = torch.from_numpy(intra_u).to(device)
            iv_t = torch.from_numpy(intra_v).to(device)
            rel = compute_pair_rel_features(
                bpos[iu_t], bpos[iv_t], bmid[iu_t], bmid[iv_t], bt[iu_t], bt[iv_t], black_t[iu_t], black_t[iv_t],
                dur_u=bdur[iu_t],
            )
            ip = model.heads.score_pairs(h_t[iu_t], h_t[iv_t], rel).float().cpu().numpy()
            ip = _to_pmi_matrix(ip) / temp
            ip_total += weight * ip

    for model, w, temp in models_and_weights:
        wn = w / w_sum
        h_np, lg_np = predict_full_sequence(model, enc, device, tta=(tta and getattr(model, "use_tta_default", True)))
        scaled = lg_np / temp
        if ens_order == 2 and scaled.shape[-1] == 25:
            scaled = lift_25_to_125_np(scaled)
        lg_total += wn * scaled
        add_pair_scores(model, h_np, wn, temp)

    anc_ordered = anchors[order] if anchors is not None else None
    if refiners:
        rw_sum = sum(w for _, w, _ in refiners)
        if ens_order == 2:
            q_cur = np.exp(crf_125_marginals_np(lg_total, anchors=anc_ordered)[0])
        else:
            q_cur = np.exp(crf_25_marginals_np(lg_total, anchors=anc_ordered))
        enc["motor_x"] = compute_motor_state_features(q_cur, enc["pos"], enc["t_sec"], enc["slice_ids"])
        dl_sum = np.zeros_like(lg_total)
        for ref_m, rw, rtemp in refiners:
            rwn = rw / rw_sum
            h_r, dl = predict_full_sequence(ref_m, enc, device, tta=(tta and getattr(ref_m, "use_tta_default", True)))
            dl_s = dl / rtemp
            if ens_order == 2 and dl_s.shape[-1] == 25:
                dl_s = lift_25_to_125_np(dl_s)
            dl_sum += rwn * dl_s
            add_pair_scores(ref_m, h_r, rwn, rtemp)
        lg_total = lg_total + dl_sum
        lg_total = lg_total - lg_total.mean(axis=-1, keepdims=True)

    if motif_pool > 0.0:
        lg_total = _apply_motif_pooling(lg_total, enc["pos"], enc["slice_ids"], motif_pool)

    if ens_order == 2:
        marg_orig = crf_125_marginals_np(lg_total, anchors=anc_ordered)[0][inv_order]
        vit_orig = crf_125_viterbi_np(lg_total, anchors=anc_ordered)[inv_order]
        crf_tr_pmi = _to_pmi_matrix(crf_125_transition_matrices_np(lg_total).reshape(-1, 25))
    else:
        marg_orig = crf_25_marginals_np(lg_total, anchors=anc_ordered)[inv_order]
        vit_orig = crf_25_viterbi_np(lg_total, anchors=anc_ordered)[inv_order]
        crf_tr_pmi = _to_pmi_matrix(crf_25_transition_matrices_np(lg_total).reshape(-1, 25))

    if ar_models and ar_alpha > 0.0:
        marg_orig = blend_ar_marginals_np(
            marg_orig, ar_models, enc, device, anc_ordered, anchors, inv_order, tta, ar_alpha, beam_size
        )

    # Blend consecutive CRF transition PMI with voice-pair head for clean adjacent transitions
    tr_by_edge = {
        (int(order[t]), int(order[t + 1])): crf_tr_pmi[t]
        for t in range(max(0, n - 1))
    }

    voice_pairs = []
    seen_vp = set()
    for idx, (u, v) in enumerate(zip(voice_u, voice_v)):
        uo, vo = int(order[u]), int(order[v])
        mat = vp_total[idx]
        if (uo, vo) in tr_by_edge:
            mat = 0.5 * mat + 0.5 * tr_by_edge[(uo, vo)]
        voice_pairs.append((uo, vo, mat.round(4).tolist()))
        seen_vp.add((uo, vo))

    for t in range(n - 1):
        uo, vo = int(order[t]), int(order[t + 1])
        if (uo, vo) not in seen_vp:
            voice_pairs.append((uo, vo, tr_by_edge[(uo, vo)].round(4).tolist()))

    intra_pairs = [
        (int(order[u]), int(order[v]), ip_total[idx].round(4).tolist())
        for idx, (u, v) in enumerate(zip(intra_u, intra_v))
    ]

    return {
        "name": example["name"],
        "hand": example["hand"],
        "unary": marg_orig.round(5).tolist(),
        "marg_log_probs": marg_orig.round(5).tolist(),
        "viterbi": vit_orig.tolist(),
        "voice_pairs": voice_pairs,
        "intra_pairs": intra_pairs,
    }


def main() -> None:
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--data-json", type=Path, required=True)
    cli.add_argument("--checkpoints", type=Path, nargs="+", required=True)
    cli.add_argument("--weights", type=float, nargs="*", default=None)
    cli.add_argument("--temps", type=float, nargs="*", default=None, help="Optional per-checkpoint temperature override")
    cli.add_argument("--no-tta", action="store_true")
    cli.add_argument("--motif-pool", type=float, default=0.0)
    cli.add_argument("--ar-alpha", type=float, default=0.25)
    cli.add_argument("--ar-beam", type=int, default=8)
    cli.add_argument("--output-json", type=Path, required=True)
    cli.add_argument("--locks", action="store_true")
    cli.add_argument("--gpu", type=int, default=0)
    args = cli.parse_args()

    device = torch.device(f"cuda:{args.gpu}" if torch.cuda.is_available() and args.gpu >= 0 else "cpu")
    raw_weights = args.weights or [1.0] * len(args.checkpoints)
    assert len(raw_weights) == len(args.checkpoints)

    base_models = []
    refiners = []
    ar_models = []
    for idx, (path, w) in enumerate(zip(args.checkpoints, raw_weights)):
        m, ckpt = load_any_checkpoint(path, device)
        temp = float(args.temps[idx]) if args.temps and idx < len(args.temps) else float(ckpt.get("temperature", 1.0))
        if isinstance(m, IterativeMotorRefiner):
            refiners.append((m, w, temp))
        elif isinstance(m, ArMotorNet):
            ar_models.append((m, w, temp))
        else:
            base_models.append((m, w, temp))

    rows = json.loads(args.data_json.read_bytes())
    out = {}
    nll = marg_hits = vit_hits = count = 0
    for row in rows:
        labels = np.asarray(row["labels"][0], dtype=np.int64)
        anchors = None
        eval_mask = labels > 0
        if args.locks:
            anchors = np.zeros_like(labels)
            c = 0
            for i, f in enumerate(labels):
                if f > 0:
                    c += 1
                    if c % 4 == 0:
                        anchors[i] = f
            eval_mask = (labels > 0) & (anchors == 0)

        pred = predict_ensemble_potentials(
            base_models,
            refiners,
            row,
            device,
            anchors=anchors,
            tta=(not args.no_tta),
            motif_pool=args.motif_pool,
            ar_models=ar_models,
            ar_alpha=args.ar_alpha,
            beam_size=args.ar_beam,
        )
        out[row["name"]] = pred
        if eval_mask.any():
            q = np.asarray(pred["marg_log_probs"], dtype=np.float64)
            v = np.asarray(pred["viterbi"], dtype=np.int64)
            nll -= float(q[eval_mask, labels[eval_mask] - 1].sum())
            marg_hits += int((q.argmax(1)[eval_mask] + 1 == labels[eval_mask]).sum())
            vit_hits += int((v[eval_mask] == labels[eval_mask]).sum())
            count += int(eval_mask.sum())

    print(
        f"Ensemble ({len(base_models)} base + {len(refiners)} refiner + {len(ar_models)} ar, tta={not args.no_tta}): "
        f"NLL={nll/max(1,count):.5f}, marg={marg_hits/max(1,count):.2%}, "
        f"viterbi={vit_hits/max(1,count):.2%} ({vit_hits}/{count})",
        flush=True,
    )
    args.output_json.write_text(json.dumps(out, separators=(",", ":")), encoding="utf-8")


if __name__ == "__main__":
    main()
