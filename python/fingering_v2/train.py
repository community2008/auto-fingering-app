"""Multi-architecture V2.3 training script (Unified 25-dim CRF, detached aux pairs, distillation & annealing)."""

from __future__ import annotations

import argparse
import json
import math
import random
import time
from copy import deepcopy
from pathlib import Path

import numpy as np
import torch
from torch import nn
from torch.nn import functional as F

from augment import reverse_onset_groups
from crf import (
    crf_25_marginals_np,
    crf_25_viterbi_np,
    crf_125_marginals_np,
    crf_125_viterbi_np,
    lift_25_to_125_np,
    partial_crf_25_loss,
    partial_crf_125_loss,
)
from features import F_DIM, encode_sequence
from models import (
    MOTOR_STATE_DIM,
    BiGRUConvCRF,
    BiLSTMChordCRF,
    ConformerCRF,
    IterativeMotorRefiner,
    WaveNetSliceCRF,
    compute_motor_state_features,
)
from models.heads import chord_tuple_loss, collect_batch_chord_meta, compute_pair_rel_features

DEFAULT_WINDOW = 96
POS_TIME_COLS = (2, 9, 37, 73, 74, 87, 88, 222, 228)
SIGNED_GAP_COLS = (11, 39, 114, 130)


def build_model(
    arch: str,
    d_model: int,
    n_layers: int,
    n_heads: int,
    dropout: float,
    drop_path: float = 0.08,
    local_window: int = 32,
    in_dim: int = F_DIM,
    crf_order: int = 1,
    use_top_attn: bool = False,
    use_head_norm: bool | None = None,
    flip_hand_p: float = 0.5,
) -> nn.Module:
    resolved_head_norm = (
        bool(use_head_norm) if use_head_norm is not None else (not (arch == "bilstm" and not use_top_attn))
    )
    if arch == "bilstm":
        m = BiLSTMChordCRF(
            in_dim,
            d_model=d_model,
            n_layers=n_layers,
            n_heads=n_heads,
            dropout=dropout,
            drop_path=drop_path,
            local_window=local_window,
            crf_order=crf_order,
            use_top_attn=use_top_attn,
            use_head_norm=resolved_head_norm,
        )
    elif arch == "bigru":
        m = BiGRUConvCRF(
            in_dim,
            d_model=d_model,
            n_layers=n_layers,
            n_heads=n_heads,
            dropout=dropout,
            drop_path=drop_path,
            local_window=local_window,
            crf_order=crf_order,
            use_top_attn=use_top_attn,
        )
    elif arch == "conformer":
        m = ConformerCRF(
            in_dim,
            d_model=d_model,
            n_layers=n_layers,
            n_heads=n_heads,
            dropout=dropout,
            drop_path=drop_path,
            local_window=local_window,
            crf_order=crf_order,
            use_top_attn=use_top_attn,
        )
    elif arch == "wavenet":
        m = WaveNetSliceCRF(
            in_dim,
            d_model=d_model,
            n_layers=n_layers,
            n_heads=n_heads,
            dropout=dropout,
            drop_path=drop_path,
            local_window=local_window,
            crf_order=crf_order,
            use_top_attn=use_top_attn,
        )
    elif arch == "refiner":
        m = IterativeMotorRefiner(
            in_dim,
            d_model=d_model,
            n_layers=n_layers,
            n_heads=n_heads,
            dropout=dropout,
            drop_path=drop_path,
            local_window=local_window,
            crf_order=crf_order,
            use_top_attn=use_top_attn,
        )
    else:
        raise ValueError(f"Unknown arch: {arch}")
    m.in_dim = int(in_dim)
    m.use_head_norm = resolved_head_norm
    m.use_tta_default = float(flip_hand_p) > 0.25
    return m


def _slice_encoded(enc: dict, start: int, end: int) -> dict:
    sub = {
        "x": enc["x"][start:end],
        "y": enc["y"][start:end],
        "pos": enc["pos"][start:end],
        "midis": enc["midis"][start:end],
        "t_sec": enc["t_sec"][start:end],
        "dur_sec": enc["dur_sec"][start:end],
        "slice_ids": enc["slice_ids"][start:end] - enc["slice_ids"][start],
    }
    if "motor_x" in enc:
        sub["motor_x"] = enc["motor_x"][start:end]
    if "teacher_logits" in enc and enc["teacher_logits"] is not None:
        sub["teacher_logits"] = enc["teacher_logits"][start:end]
    vu, vv = enc["voice_u"], enc["voice_v"]
    keep_v = (vu >= start) & (vu < end) & (vv >= start) & (vv < end)
    sub["voice_u"] = vu[keep_v] - start
    sub["voice_v"] = vv[keep_v] - start
    return sub


def collate_windows(items: list[tuple[dict, float, float, float]]) -> dict[str, torch.Tensor]:
    """Pad variable-length windows up to batch max T."""
    B = len(items)
    max_t = max(len(it[0]["x"]) for it in items)
    x = torch.zeros((B, max_t, F_DIM), dtype=torch.float32)
    y = torch.zeros((B, max_t), dtype=torch.long)
    pos = torch.zeros((B, max_t), dtype=torch.float32)
    midis = torch.zeros((B, max_t), dtype=torch.long)
    t_sec = torch.zeros((B, max_t), dtype=torch.float32)
    dur_sec = torch.zeros((B, max_t), dtype=torch.float32)
    slice_ids = torch.zeros((B, max_t), dtype=torch.long)
    valid = torch.zeros((B, max_t), dtype=torch.bool)
    weights = torch.zeros(B, dtype=torch.float32)
    noises = torch.zeros(B, dtype=torch.float32)
    tempo_scales = torch.ones(B, dtype=torch.float32)
    has_motor = "motor_x" in items[0][0]
    motor_x = torch.zeros((B, max_t, items[0][0]["motor_x"].shape[-1]), dtype=torch.float32) if has_motor else None

    t_dim = next((it[0]["teacher_logits"].shape[-1] for it in items if it[0].get("teacher_logits") is not None), 0)
    teacher_logits = torch.zeros((B, max_t, t_dim), dtype=torch.float32) if t_dim > 0 else None
    distill_mask = torch.zeros((B, max_t), dtype=torch.bool) if t_dim > 0 else None

    vu_b, vu_i, vv_i = [], [], []
    lengths: list[int] = []
    for b, (enc, w, ns, ts) in enumerate(items):
        L = len(enc["x"])
        lengths.append(L)
        x[b, :L] = torch.from_numpy(enc["x"])
        y[b, :L] = torch.from_numpy(enc["y"])
        pos[b, :L] = torch.from_numpy(enc["pos"])
        midis[b, :L] = torch.from_numpy(enc["midis"])
        t_sec[b, :L] = torch.from_numpy(enc["t_sec"])
        dur_sec[b, :L] = torch.from_numpy(enc["dur_sec"])
        slice_ids[b, :L] = torch.from_numpy(enc["slice_ids"])
        valid[b, :L] = True
        weights[b] = w
        noises[b] = ns
        tempo_scales[b] = ts
        if motor_x is not None:
            motor_x[b, :L] = torch.from_numpy(enc["motor_x"])
        if teacher_logits is not None and enc.get("teacher_logits") is not None:
            tl = enc["teacher_logits"]
            teacher_logits[b, :L] = torch.from_numpy(tl).float()
            distill_mask[b, :L] = True
        if len(enc["voice_u"]) > 0:
            vu_b.append(torch.full((len(enc["voice_u"]),), b, dtype=torch.long))
            vu_i.append(torch.from_numpy(enc["voice_u"]))
            vv_i.append(torch.from_numpy(enc["voice_v"]))

    chord_meta = collect_batch_chord_meta(slice_ids.numpy(), y.numpy(), lengths, weights.numpy())
    out: dict = {
        "x": x,
        "y": y,
        "pos": pos,
        "midis": midis,
        "t_sec": t_sec,
        "dur_sec": dur_sec,
        "slice_ids": slice_ids,
        "valid": valid,
        "weights": weights,
        "noises": noises,
        "tempo_scales": tempo_scales,
        "vu_b": torch.cat(vu_b) if vu_b else torch.empty(0, dtype=torch.long),
        "vu_i": torch.cat(vu_i) if vu_i else torch.empty(0, dtype=torch.long),
        "vv_i": torch.cat(vv_i) if vv_i else torch.empty(0, dtype=torch.long),
        "chord_meta": chord_meta,
    }
    if motor_x is not None:
        out["motor_x"] = motor_x
    if teacher_logits is not None:
        out["teacher_logits"] = teacher_logits
        out["distill_mask"] = distill_mask
    return out


@torch.no_grad()
def predict_full_sequence(
    model: nn.Module,
    enc: dict,
    device: torch.device,
    window: int = 2048,
    stride: int = 1024,
    tta: bool = True,
    base_logits: np.ndarray | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """
    Sliding-window overlap-averaged inference for arbitrarily long sequences.
    When `tta=True`, runs exact D4-mirror TTA in a single B=2 batch (col 3 flipped)
    so predictions and pair states are 100% RH/LH mirror invariant.
    Returns (h_avg [N, repr_dim], centered_crf_logits [N, 25 or 125]).
    """
    n = len(enc["x"])
    d_model = getattr(model, "repr_dim", model.d_model)
    m_in_dim = getattr(model, "in_dim", F_DIM)
    out_dim = 125 if getattr(model, "crf_order", 1) == 2 else 25
    h_sum = np.zeros((n, d_model), dtype=np.float64)
    l_sum = np.zeros((n, out_dim), dtype=np.float64)
    cnt = np.zeros(n, dtype=np.float64)

    if n <= window:
        starts = [0]
    else:
        starts = list(range(0, n - window + 1, stride))
        if starts[-1] + window < n:
            starts.append(n - window)

    is_refiner = isinstance(model, IterativeMotorRefiner)
    bs_eval = 2 if tta else 1

    for st in starts:
        en = min(n, st + window)
        L = en - st
        x_slice = enc["x"][st:en, :m_in_dim]
        bx = torch.from_numpy(x_slice).unsqueeze(0).expand(bs_eval, -1, -1).clone().to(device)
        if tta:
            bx[1, :, 3] = -bx[1, :, 3]
        bpos = torch.from_numpy(enc["pos"][st:en]).unsqueeze(0).expand(bs_eval, -1).to(device)
        bmid = torch.from_numpy(enc["midis"][st:en]).unsqueeze(0).expand(bs_eval, -1).to(device)
        bt = torch.from_numpy(enc["t_sec"][st:en]).unsqueeze(0).expand(bs_eval, -1).to(device)
        bdur = torch.from_numpy(enc["dur_sec"][st:en]).unsqueeze(0).expand(bs_eval, -1).to(device)
        bsl = torch.from_numpy(enc["slice_ids"][st:en] - enc["slice_ids"][st]).unsqueeze(0).expand(bs_eval, -1).to(device)
        bval = torch.ones((bs_eval, L), dtype=torch.bool, device=device)

        with torch.amp.autocast(device.type, dtype=torch.bfloat16, enabled=(device.type == "cuda")):
            if is_refiner:
                bmx = torch.from_numpy(enc["motor_x"][st:en]).unsqueeze(0).expand(bs_eval, -1, -1).to(device)
                h, lg = model(bx, bmx, bpos, bmid, bt, bsl, bval, dur_sec=bdur)
            else:
                h, lg = model(bx, bpos, bmid, bt, bsl, bval, dur_sec=bdur)

        w = np.ones(L, dtype=np.float64)
        if len(starts) > 1:
            fade = min(64, L // 4)
            if st > 0 and fade > 0:
                w[:fade] = np.linspace(0.2, 1.0, fade)
            if en < n and fade > 0:
                w[-fade:] = np.linspace(1.0, 0.2, fade)

        h_np = h[0].float().cpu().numpy() if not tta else 0.5 * (h[0].float() + h[1].float()).cpu().numpy()
        lg_f = lg.float()
        lg_f = lg_f - lg_f.mean(dim=-1, keepdim=True)
        lg_np = lg_f[0].cpu().numpy() if not tta else 0.5 * (lg_f[0] + lg_f[1]).cpu().numpy()

        h_sum[st:en] += h_np * w[:, None]
        l_sum[st:en] += lg_np * w[:, None]
        cnt[st:en] += w

    h_avg = (h_sum / cnt[:, None]).astype(np.float32)
    l_avg = (l_sum / cnt[:, None]).astype(np.float32)
    if base_logits is not None:
        if base_logits.shape[-1] == 125 and l_avg.shape[-1] == 25:
            l_avg = base_logits + lift_25_to_125_np(l_avg)
        elif base_logits.shape[-1] == 25 and l_avg.shape[-1] == 125:
            l_avg = lift_25_to_125_np(base_logits) + l_avg
        else:
            l_avg = base_logits + l_avg
    l_avg = l_avg - l_avg.mean(axis=-1, keepdims=True)
    return h_avg, l_avg


def _decode_marginals(lg: np.ndarray) -> np.ndarray:
    if lg.shape[-1] == 125:
        return crf_125_marginals_np(lg)[0]
    return crf_25_marginals_np(lg)


def _decode_viterbi(lg: np.ndarray) -> np.ndarray:
    if lg.shape[-1] == 125:
        return crf_125_viterbi_np(lg)
    return crf_25_viterbi_np(lg)


@torch.no_grad()
def evaluate_dev(
    model: nn.Module,
    dev_encoded: list[dict],
    device: torch.device,
    base_potentials: list[np.ndarray] | None = None,
) -> dict[str, float]:
    """Compute raw and calibrated dev NLL, marginal match%, and Viterbi match%."""
    model.eval()
    raw_preds: list[tuple[np.ndarray, np.ndarray]] = []
    tta_preds: list[tuple[np.ndarray, np.ndarray]] = []
    raw_nll = raw_mh = raw_vh = tta_vh = count = 0
    tta_eval = getattr(model, "use_tta_default", True)

    for idx, enc in enumerate(dev_encoded):
        bl = base_potentials[idx] if base_potentials is not None else None
        y = enc["y"]
        known = y > 0
        if not known.any():
            continue
        _, lg_raw = predict_full_sequence(model, enc, device, tta=False, base_logits=bl)
        lg_tta = predict_full_sequence(model, enc, device, tta=True, base_logits=bl)[1] if tta_eval else lg_raw
        raw_preds.append((lg_raw, y))
        tta_preds.append((lg_tta, y))
        qr = _decode_marginals(lg_raw)
        vr = _decode_viterbi(lg_raw)
        vt = _decode_viterbi(lg_tta)
        raw_nll -= float(qr[known, y[known] - 1].sum())
        raw_mh += int((qr.argmax(1)[known] + 1 == y[known]).sum())
        raw_vh += int((vr[known] == y[known]).sum())
        tta_vh += int((vt[known] == y[known]).sum())
        count += int(known.sum())

    best_cal_nll = float("inf")
    best_temp = 1.0
    best_tta_mh = 0
    for temp in (0.75, 0.85, 0.95, 1.0, 1.05, 1.15, 1.25, 1.35, 1.5, 1.7, 2.0):
        nll_t = 0.0
        mh_t = 0
        inv_t = 1.0 / temp
        for lg, y in tta_preds:
            q = _decode_marginals(lg * inv_t)
            known = y > 0
            nll_t -= float(q[known, y[known] - 1].sum())
            mh_t += int((q.argmax(1)[known] + 1 == y[known]).sum())
        if nll_t < best_cal_nll:
            best_cal_nll = nll_t
            best_temp = temp
            best_tta_mh = mh_t

    denom = max(1, count)
    return {
        "raw_nll": raw_nll / denom,
        "raw_marg": raw_mh / denom,
        "raw_vit": raw_vh / denom,
        "tta_cal_nll": best_cal_nll / denom,
        "temperature": best_temp,
        "tta_marg": best_tta_mh / denom,
        "tta_vit": tta_vh / denom,
    }


def prepare_epoch_windows(
    train_items: list[dict],
    rng: random.Random,
    source_weights: dict[str, float],
    window: int = DEFAULT_WINDOW,
    clean_noise: float = 0.003,
    noisy_noise: float = 0.015,
    source_noises: dict[str, float] | None = None,
    tempo_jitter: float = 0.30,
    allow_reverse: bool = True,
    teacher_dict: dict[str, np.ndarray] | None = None,
    is_cached: bool = False,
    max_hands_per_source: dict[str, int] | None = None,
    lh_weight: float = 1.0,
    mask_noisy_repeats: bool = False,
) -> list[tuple[dict, float, float, float]]:
    """Sample 1 clean/augmented view per hand per epoch, sliced into packed windows."""
    windows: list[tuple[dict, float, float, float]] = []
    s_noises = source_noises or {}
    if max_hands_per_source:
        by_src: dict[str, list[dict]] = {}
        for item in train_items:
            s_key = item["meta"].get("source", "unknown") if is_cached else item.get("source", "unknown")
            by_src.setdefault(s_key, []).append(item)
        iter_items: list[dict] = []
        for s_key in sorted(by_src):
            src_list = by_src[s_key]
            cap = max_hands_per_source.get(s_key)
            if cap is not None and cap > 0 and len(src_list) > cap:
                iter_items.extend(rng.sample(src_list, cap))
            else:
                iter_items.extend(src_list)
    else:
        iter_items = train_items

    for item in iter_items:
        if is_cached:
            meta = item["meta"]
            src = meta.get("source", "unknown")
            tier = int(meta.get("tier", 1))
            name = meta["name"]
        else:
            src = item.get("source", "unknown")
            tier = int(item.get("tier", 1))
            name = item["name"]

        w = source_weights.get(src, 1.0)
        if w <= 0:
            continue
        noise = s_noises.get(src, clean_noise if tier <= 1 else noisy_noise)
        t_logits = teacher_dict.get(name) if teacher_dict is not None else None

        tempo_scale = 1.0
        if is_cached:
            can_rev = allow_reverse and ("rev" in item)
            use_rev = can_rev and (rng.random() < (0.30 if t_logits is not None else 0.50))
            if use_rev:
                enc = dict(item["rev"])
                t_logits = None
            else:
                enc = dict(item["orig"])
            if tempo_jitter > 0 and rng.random() < 0.75:
                tempo_scale = rng.uniform(1.0 - tempo_jitter, 1.0 + tempo_jitter)
        else:
            use_rev = allow_reverse and (rng.random() < (0.30 if t_logits is not None else 0.50))
            if use_rev:
                ex = reverse_onset_groups(item)
                t_logits = None
            else:
                ex = item
            if tempo_jitter > 0 and rng.random() < 0.75:
                scale = rng.uniform(1.0 - tempo_jitter, 1.0 + tempo_jitter)
                ex = {**ex, "sec": float(ex["sec"]) * scale}
            enc = encode_sequence(ex)

        if mask_noisy_repeats and src in ("pianovam_auto", "lumikey_base_v2", "lumikey_scale_v2"):
            y_m = enc["y"].copy()
            if len(y_m) >= 2:
                dt_arr = np.diff(enc["t_sec"])
                dm_arr = np.diff(enc["midis"])
                bad_rep = (dt_arr > 1e-4) & (dt_arr < 0.60) & (dm_arr == 0) & (y_m[1:] > 0) & (y_m[1:] == y_m[:-1])
                if bad_rep.any():
                    y_m[1:][bad_rep] = 0
                    enc["y"] = y_m

        if t_logits is not None and len(t_logits) == len(enc["x"]):
            enc["teacher_logits"] = t_logits

        n = len(enc["x"])
        w_eff = w
        if lh_weight != 1.0:
            hs = int(enc.get("hand_sign", 1 if (n == 0 or float(enc["x"][0, 3]) >= 0.0) else -1))
            if hs < 0:
                w_eff = w * float(lh_weight)
        has_lbl = (enc["y"] > 0).any()
        has_t = enc.get("teacher_logits") is not None
        if not has_lbl and not has_t:
            continue

        if n <= window:
            windows.append((enc, w_eff, noise, tempo_scale))
        else:
            offset = rng.randint(0, window - 1)
            starts = list(range(offset, n - window + 1, window))
            if not starts or starts[0] > 0:
                starts.insert(0, 0)
            if starts[-1] + window < n:
                starts.append(n - window)
            for st in starts:
                en = min(n, st + window)
                sub = _slice_encoded(enc, st, en)
                if (sub["y"] > 0).any() or sub.get("teacher_logits") is not None:
                    windows.append((sub, w_eff, noise, tempo_scale))
    rng.shuffle(windows)
    return windows


def _prepare_refiner_stage1_batch(
    base_models: list[tuple[nn.Module, float]],
    batch: dict[str, torch.Tensor],
    bx_full: torch.Tensor,
    bpos: torch.Tensor,
    bmid: torch.Tensor,
    bt: torch.Tensor,
    bdur: torch.Tensor,
    bsl: torch.Tensor,
    bval: torch.Tensor,
    use_amp: bool,
    rng: random.Random,
):
    """Run Stage-1 base ensemble under MC dropout + temperature/noise jitter -> motor_x."""
    B, T, _ = bx_full.shape
    device = bx_full.device
    base_hs: list[torch.Tensor] = []
    use_125 = any(getattr(bm, "crf_order", 1) == 2 for bm, _ in base_models)
    logits_sum = None
    with torch.no_grad():
        for bm, btemp in base_models:
            bm_in = getattr(bm, "in_dim", F_DIM)
            was_train = bm.training
            bm.train()
            with torch.amp.autocast(device.type, dtype=torch.bfloat16, enabled=use_amp):
                bh, blg = bm(bx_full[:, :, :bm_in], bpos, bmid, bt, bsl, bval, dur_sec=bdur)
            bm.train(was_train)
            base_hs.append(bh)
            blg_f = (blg.float() - blg.float().mean(dim=-1, keepdim=True)) / btemp
            if use_125 and blg_f.shape[-1] == 25:
                blg_f = blg_f.view(B, T, 1, 5, 5).expand(B, T, 5, 5, 5).reshape(B, T, 125)
            logits_sum = blg_f if logits_sum is None else (logits_sum + blg_f)

    k = float(len(base_models))
    base_logits = logits_sum / k
    noisy_logits = base_logits + 0.35 * torch.randn_like(base_logits)

    lg_np_all = noisy_logits.detach().cpu().numpy()
    pos_np_all = batch["pos"].numpy()
    t_np_all = batch["t_sec"].numpy()
    sl_np_all = batch["slice_ids"].numpy()
    lengths = bval.sum(dim=1).detach().cpu().tolist()

    bmx = np.zeros((B, T, MOTOR_STATE_DIM), dtype=np.float32)
    tau = rng.uniform(1.0, 2.2)
    for b in range(B):
        L = int(lengths[b])
        if L <= 0:
            continue
        q = np.exp(_decode_marginals(lg_np_all[b, :L] / tau))
        bmx[b, :L] = compute_motor_state_features(q, pos_np_all[b, :L], t_np_all[b, :L], sl_np_all[b, :L])
    bmx_t = torch.from_numpy(bmx).to(device, non_blocking=True)

    def base_pair_fn(pb: torch.Tensor, pu: torch.Tensor, pv: torch.Tensor, rel: torch.Tensor) -> torch.Tensor:
        out = None
        with torch.no_grad():
            for (bm, btemp), bh in zip(base_models, base_hs):
                with torch.amp.autocast(device.type, dtype=torch.bfloat16, enabled=use_amp):
                    pl = bm.heads.score_pairs(bh[pb, pu], bh[pb, pv], rel)
                pl_f = (pl.float() - pl.float().mean(dim=-1, keepdim=True)) / btemp
                out = pl_f if out is None else (out + pl_f)
        return out / k

    return bmx_t, base_logits, base_pair_fn


def _compute_batch_loss(
    model: nn.Module,
    batch: dict[str, torch.Tensor],
    device: torch.device,
    use_amp: bool,
    aux_pair_weight: float = 0.15,
    distill_weight: float = 0.0,
    logit_l2: float = 5e-5,
    trigram_l2: float = 1e-3,
    flip_hand_p: float = 0.5,
    mask_repeat_distill: bool = False,
    base_models: list[tuple[nn.Module, float]] | None = None,
    rng: random.Random | None = None,
) -> torch.Tensor:
    m_in_dim = getattr(model, "in_dim", F_DIM)
    bx_full = batch["x"].to(device, non_blocking=True)
    bt = batch["t_sec"].to(device, non_blocking=True)
    bdur = batch["dur_sec"].to(device, non_blocking=True)

    if model.training:
        cloned_bx = False
        if flip_hand_p > 0.0:
            flip = torch.where(
                torch.rand(bx_full.shape[0], 1, device=device) < float(flip_hand_p),
                torch.tensor(-1.0, device=device, dtype=bx_full.dtype),
                torch.tensor(1.0, device=device, dtype=bx_full.dtype),
            )
            bx_full = bx_full.clone()
            cloned_bx = True
            bx_full[:, :, 3] = bx_full[:, :, 3] * flip
        if "tempo_scales" in batch:
            ts = batch["tempo_scales"].to(device, non_blocking=True)
            if (ts != 1.0).any():
                if not cloned_bx:
                    bx_full = bx_full.clone()
                    cloned_bx = True
                bx_full[:, :, POS_TIME_COLS] = (bx_full[:, :, POS_TIME_COLS] * ts[:, None, None]).clamp_(0.0, 1.0)
                bx_full[:, :, SIGNED_GAP_COLS] = (bx_full[:, :, SIGNED_GAP_COLS] * ts[:, None, None]).clamp_(-0.5, 0.5)
                bt = bt * ts[:, None]
                bdur = bdur * ts[:, None]
        if bx_full.shape[-1] > 204:
            if not cloned_bx:
                bx_full = bx_full.clone()
                cloned_bx = True
            reg_shift = (
                torch.randint(-1, 2, (bx_full.shape[0], 1), device=device, dtype=bx_full.dtype)
                * (14.0 / 42.0)
            )
            bx_full[:, :, 204] = (bx_full[:, :, 204] + reg_shift).clamp_(-2.0, 2.0)

    bx = bx_full[:, :, :m_in_dim]
    by = batch["y"].to(device, non_blocking=True)
    bpos = batch["pos"].to(device, non_blocking=True)
    bmid = batch["midis"].to(device, non_blocking=True)
    bsl = batch["slice_ids"].to(device, non_blocking=True)
    bval = batch["valid"].to(device, non_blocking=True)
    bw = batch["weights"].to(device, non_blocking=True)
    bns = batch["noises"].to(device, non_blocking=True)

    base_pair_fn = None
    if isinstance(model, IterativeMotorRefiner):
        assert base_models and rng is not None
        bmx, base_logits, base_pair_fn = _prepare_refiner_stage1_batch(
            base_models, batch, bx_full, bpos, bmid, bt, bdur, bsl, bval, use_amp, rng
        )
        with torch.amp.autocast(device.type, dtype=torch.bfloat16, enabled=use_amp):
            h, res_logits = model(bx, bmx, bpos, bmid, bt, bsl, bval, dur_sec=bdur)
        res_f = res_logits.float()
        if base_logits.shape[-1] == 125 and res_f.shape[-1] == 25:
            res_f = res_f.view(bx.shape[0], bx.shape[1], 1, 5, 5).expand(-1, -1, 5, -1, -1).reshape(bx.shape[0], bx.shape[1], 125)
        elif base_logits.shape[-1] == 25 and res_f.shape[-1] == 125:
            base_logits = base_logits.view(bx.shape[0], bx.shape[1], 1, 5, 5).expand(-1, -1, 5, -1, -1).reshape(bx.shape[0], bx.shape[1], 125)
        crf_logits = base_logits + res_f
    else:
        with torch.amp.autocast(device.type, dtype=torch.bfloat16, enabled=use_amp):
            h, crf_logits = model(bx, bpos, bmid, bt, bsl, bval, dur_sec=bdur)

    crf_f = crf_logits.float()

    # 1. Exact primary unified 25-dim or 125-dim trigram CRF loss
    if ((by > 0) & bval).any():
        if crf_f.shape[-1] == 125:
            loss_crf = partial_crf_125_loss(crf_f, by, bval, noise=bns, sample_weights=bw)
        else:
            loss_crf = partial_crf_25_loss(crf_f, by, bval, noise=bns, sample_weights=bw)
    else:
        loss_crf = crf_f.sum() * 0.0

    # 2. Detached auxiliary pairwise & chord-tuple heads (zero interference with CRF backbone)
    black = bx[:, :, 1]
    vu_b = batch["vu_b"].to(device, non_blocking=True)
    vu_i = batch["vu_i"].to(device, non_blocking=True)
    vv_i = batch["vv_i"].to(device, non_blocking=True)
    loss_pair = crf_f.sum() * 0.0
    if aux_pair_weight > 0 and len(vu_b) > 0:
        rel = compute_pair_rel_features(
            bpos[vu_b, vu_i],
            bpos[vu_b, vv_i],
            bmid[vu_b, vu_i],
            bmid[vu_b, vv_i],
            bt[vu_b, vu_i],
            bt[vu_b, vv_i],
            black[vu_b, vu_i],
            black[vu_b, vv_i],
            dur_u=bdur[vu_b, vu_i],
        )
        with torch.amp.autocast(device.type, dtype=torch.bfloat16, enabled=use_amp):
            p_logits = model.heads.score_pairs(h[vu_b, vu_i], h[vu_b, vv_i], rel)
        p_logits_f = p_logits.float()
        if base_pair_fn is not None:
            p_logits_f = p_logits_f + base_pair_fn(vu_b, vu_i, vv_i, rel).float()
        if crf_f.shape[-1] == 125:
            unary_proxy = torch.logsumexp(crf_f.detach().view(*crf_f.shape[:2], 5, 5, 5), dim=(2, 3))
        else:
            unary_proxy = torch.logsumexp(crf_f.detach().view(*crf_f.shape[:2], 5, 5), dim=2)
        unary_proxy = unary_proxy - unary_proxy.mean(dim=-1, keepdim=True)
        joint_pair = (unary_proxy[vu_b, vu_i, :, None] + unary_proxy[vu_b, vv_i, None, :]).view(-1, 25) + p_logits_f
        y_u = by[vu_b, vu_i]
        y_v = by[vu_b, vv_i]
        p_mask = (y_u > 0) & (y_v > 0)
        if p_mask.any():
            target = (y_u[p_mask] - 1) * 5 + (y_v[p_mask] - 1)
            ce_p = F.cross_entropy(joint_pair[p_mask], target, reduction="none", label_smoothing=0.005)
            pw = bw[vu_b[p_mask]]
            loss_pair = (ce_p * pw).sum() / pw.sum().clamp_min(1.0)

    loss_chord = crf_f.sum() * 0.0
    if aux_pair_weight > 0:
        loss_chord = chord_tuple_loss(
            crf_f,
            h,
            model.heads,
            black,
            bpos,
            bmid,
            bt,
            bsl,
            by,
            bval,
            label_smoothing=0.005,
            sample_weights=bw,
            base_pair_fn=base_pair_fn,
            precomputed_meta=batch.get("chord_meta"),
            dur_sec=bdur,
        )

    # 3. Optional soft-logit distillation against Stage-1 teacher committee
    loss_distill = crf_f.sum() * 0.0
    if distill_weight > 0 and "teacher_logits" in batch:
        t_lg = batch["teacher_logits"].to(device, non_blocking=True).float()
        d_mask = batch["distill_mask"].to(device, non_blocking=True) & bval
        if mask_repeat_distill and bmid.shape[1] > 1:
            dt_step = bt[:, 1:] - bt[:, :-1]
            is_fast_rep = (bmid[:, 1:] == bmid[:, :-1]) & (dt_step > 1e-4) & (dt_step < 0.60)
            d_mask = d_mask.clone()
            d_mask[:, 1:] = d_mask[:, 1:] & (~is_fast_rep)
        if d_mask.any():
            if t_lg.shape[-1] == 25 and crf_f.shape[-1] == 125:
                t_lg = t_lg.view(*t_lg.shape[:2], 1, 5, 5).expand(-1, -1, 5, -1, -1).reshape(*t_lg.shape[:2], 125)
            elif t_lg.shape[-1] == 125 and crf_f.shape[-1] == 25:
                t_lg = t_lg.view(*t_lg.shape[:2], 5, 5, 5).mean(dim=2).reshape(*t_lg.shape[:2], 25)
            s_cent = crf_f - crf_f.mean(dim=-1, keepdim=True)
            t_cent = t_lg - t_lg.mean(dim=-1, keepdim=True)
            mse_tok = (s_cent - t_cent).pow(2).mean(dim=-1)
            w_tok = bw[:, None] * d_mask.float()
            loss_distill = (mse_tok * w_tok).sum() / w_tok.sum().clamp_min(1.0)

    reg = float(logit_l2) * crf_f.pow(2).mean() if logit_l2 > 0 else crf_f.sum() * 0.0
    if trigram_l2 > 0 and crf_f.shape[-1] == 125:
        crf_5d = crf_f.view(*crf_f.shape[:2], 5, 5, 5)
        trig_var = crf_5d - crf_5d.mean(dim=2, keepdim=True)
        reg = reg + float(trigram_l2) * trig_var[bval].pow(2).mean()
    return loss_crf + aux_pair_weight * (loss_pair + loss_chord) + distill_weight * loss_distill + reg


def load_checkpoint_model(ckpt_path: Path, device: torch.device) -> tuple[nn.Module, dict]:
    ckpt = torch.load(ckpt_path, map_location=device, weights_only=False)
    cfg = ckpt["config"]
    use_top_attn = bool(cfg.get("use_top_attn", ckpt.get("version") == "v2.3"))
    use_head_norm = bool(cfg.get("use_head_norm", True))
    flip_hand_p = float(cfg.get("flip_hand_p", 0.5))
    model = build_model(
        cfg["arch"],
        cfg["d_model"],
        cfg["n_layers"],
        cfg["n_heads"],
        cfg["dropout"],
        drop_path=cfg.get("drop_path", 0.08),
        local_window=cfg.get("local_window", 32),
        in_dim=cfg.get("in_dim", F_DIM),
        crf_order=cfg.get("crf_order", 1),
        use_top_attn=use_top_attn,
        use_head_norm=use_head_norm,
        flip_hand_p=flip_hand_p,
    ).to(device)
    model.load_state_dict(ckpt["state_dict"])
    model.eval()
    return model, ckpt


def _parse_source_weights(pairs: list[str]) -> dict[str, float]:
    out: dict[str, float] = {}
    for item in pairs:
        src, w_str = item.split("=")
        out[src] = float(w_str)
    return out


def _parse_source_caps(pairs: list[str]) -> dict[str, int]:
    out: dict[str, int] = {}
    for item in pairs:
        src, n_str = item.split("=")
        out[src] = int(n_str)
    return out


def train_model(args: argparse.Namespace) -> None:
    torch.set_num_threads(4)
    device = torch.device(f"cuda:{args.gpu}" if torch.cuda.is_available() and args.gpu >= 0 else "cpu")
    use_amp = device.type == "cuda" and torch.cuda.is_bf16_supported()
    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    rng = random.Random(args.seed)

    source_weights = _parse_source_weights(args.source_weights)
    final_weights = _parse_source_weights(args.final_source_weights) if args.final_source_weights else {}
    source_noises = _parse_source_weights(args.source_noises) if args.source_noises else {}
    max_hands_per_source = _parse_source_caps(args.max_hands_per_source) if args.max_hands_per_source else {}
    all_active_srcs = set(source_weights) | set(final_weights)

    if args.encoded_cache is not None:
        cache = torch.load(args.encoded_cache, map_location="cpu", weights_only=False)
        train_all = cache["train"]
        dev_all = cache["dev"]
        if all_active_srcs:
            train_items = [
                it for it in train_all
                if source_weights.get(it["meta"].get("source", ""), 0.0) > 0
                or final_weights.get(it["meta"].get("source", ""), 0.0) > 0
            ]
            base_sw = source_weights
        else:
            train_items = train_all
            base_sw = {it["meta"].get("source", "unknown"): 1.0 for it in train_items}
        dev_encoded = [it["orig"] for it in dev_all]
        is_cached = True
        lbl_cnt = sum(int((it["orig"]["y"] > 0).sum()) for it in train_items)
        srcs_str = sorted({it["meta"].get("source") for it in train_items})
    else:
        assert args.train_json is not None and args.dev_json is not None
        train_all = json.loads(args.train_json.read_bytes())
        if args.extra_train_json:
            for p in args.extra_train_json:
                train_all.extend(json.loads(p.read_bytes()))
        dev_all = json.loads(args.dev_json.read_bytes())
        if all_active_srcs:
            train_items = [
                r for r in train_all
                if source_weights.get(r.get("source", ""), 0.0) > 0
                or final_weights.get(r.get("source", ""), 0.0) > 0
            ]
            base_sw = source_weights
        else:
            train_items = train_all
            base_sw = {r.get("source", "unknown"): 1.0 for r in train_items}
        dev_encoded = [encode_sequence(r) for r in dev_all]
        is_cached = False
        lbl_cnt = sum(sum(map(bool, r["labels"][0])) for r in train_items)
        srcs_str = sorted({r.get("source") for r in train_items})

    teacher_dict = None
    if args.teacher_logits_pt:
        teacher_dict = torch.load(args.teacher_logits_pt, map_location="cpu", weights_only=False)
        print(f"Loaded {len(teacher_dict)} teacher logit tensors from {args.teacher_logits_pt}", flush=True)

    if args.init_checkpoint:
        init_ckpt = torch.load(args.init_checkpoint, map_location=device, weights_only=False)
        cfg0 = init_ckpt["config"]
        args.arch = cfg0["arch"]
        args.d_model = cfg0["d_model"]
        args.n_layers = cfg0["n_layers"]
        args.n_heads = cfg0["n_heads"]
        args.in_dim = cfg0.get("in_dim", F_DIM)
        args.crf_order = cfg0.get("crf_order", 1)
        args.use_top_attn = bool(cfg0.get("use_top_attn", init_ckpt.get("version") == "v2.3"))
        init_head_norm = bool(cfg0.get("use_head_norm", True))
        args.drop_path = cfg0.get("drop_path", args.drop_path)
        args.local_window = cfg0.get("local_window", args.local_window)
        model = build_model(
            args.arch,
            args.d_model,
            args.n_layers,
            args.n_heads,
            args.dropout,
            drop_path=args.drop_path,
            local_window=args.local_window,
            in_dim=args.in_dim,
            crf_order=args.crf_order,
            use_top_attn=args.use_top_attn,
            use_head_norm=init_head_norm,
            flip_hand_p=args.flip_hand_p,
        ).to(device)
        model.load_state_dict(init_ckpt["state_dict"])
        model.train()
    else:
        model = build_model(
            args.arch,
            args.d_model,
            args.n_layers,
            args.n_heads,
            args.dropout,
            drop_path=args.drop_path,
            local_window=args.local_window,
            in_dim=args.in_dim,
            crf_order=args.crf_order,
            use_top_attn=args.use_top_attn,
            use_head_norm=(True if args.force_head_norm else None),
            flip_hand_p=args.flip_hand_p,
        ).to(device)

    print(
        f"[V2.4.1 {args.arch} in={args.in_dim} o={args.crf_order} d={args.d_model} L={args.n_layers} "
        f"attn={args.use_top_attn} hnorm={model.use_head_norm} flip={args.flip_hand_p:.2f} "
        f"seed={args.seed} gpu={args.gpu}] hands={len(train_items)}, labels={lbl_cnt}, "
        f"dev={len(dev_encoded)}, sources={srcs_str}, cache={is_cached}",
        flush=True,
    )

    ema = deepcopy(model).eval()
    for p in ema.parameters():
        p.requires_grad_(False)

    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=args.weight_decay)

    base_models: list[tuple[nn.Module, float]] = []
    base_dev_potentials = None
    if args.arch == "refiner":
        if not args.base_checkpoints:
            raise ValueError("--base-checkpoints required for --arch refiner")
        for p in args.base_checkpoints:
            bm, bckpt = load_checkpoint_model(p, device)
            base_models.append((bm, float(bckpt.get("temperature", 1.0))))
        use_125_base = any(getattr(bm, "crf_order", 1) == 2 for bm, _ in base_models)
        base_dev_potentials = []
        for enc in dev_encoded:
            lg_ens = np.zeros((len(enc["x"]), 125 if use_125_base else 25), dtype=np.float32)
            for bm, btemp in base_models:
                _, blg = predict_full_sequence(bm, enc, device, tta=getattr(bm, "use_tta_default", True))
                scaled = blg / btemp
                if use_125_base and scaled.shape[-1] == 25:
                    scaled = lift_25_to_125_np(scaled)
                lg_ens += scaled / len(base_models)
            q = np.exp(_decode_marginals(lg_ens))
            enc["motor_x"] = compute_motor_state_features(q, enc["pos"], enc["t_sec"], enc["slice_ids"])
            base_dev_potentials.append(lg_ens)

    best_score = -1e9
    best_temp = 1.0
    best_state = None
    best_metrics = {}
    t_start = time.time()
    global_step = 0
    est_total_steps = 0

    for epoch in range(1, args.epochs + 1):
        ep_sw = dict(base_sw)
        if final_weights and args.anneal_epochs > 0:
            anneal_start = max(1, args.epochs - args.anneal_epochs + 1)
            if epoch >= anneal_start:
                frac = (epoch - anneal_start + 1) / float(args.anneal_epochs)
                for s, w_end in final_weights.items():
                    w_start = base_sw.get(s, 0.0)
                    ep_sw[s] = w_start + frac * (w_end - w_start)

        model.train()
        windows = prepare_epoch_windows(
            train_items,
            rng,
            ep_sw,
            window=args.window,
            clean_noise=args.label_noise,
            noisy_noise=max(0.015, args.label_noise),
            source_noises=source_noises,
            tempo_jitter=args.tempo_jitter,
            allow_reverse=(not args.no_reverse),
            teacher_dict=teacher_dict,
            is_cached=is_cached,
            max_hands_per_source=max_hands_per_source,
            lh_weight=args.lh_weight,
            mask_noisy_repeats=args.mask_noisy_repeats,
        )
        steps_in_ep = max(1, (len(windows) + args.batch_size - 1) // args.batch_size)
        if est_total_steps == 0:
            est_total_steps = max(1, args.epochs * steps_in_ep)
        warmup_steps = int(args.warmup_epochs * steps_in_ep)

        total_loss = 0.0
        steps = 0
        for i in range(0, len(windows), args.batch_size):
            if global_step < warmup_steps and warmup_steps > 0:
                lr_mult = (global_step + 1) / float(warmup_steps)
            else:
                denom = max(1, est_total_steps - warmup_steps)
                prog = min(1.0, max(0.0, (global_step - warmup_steps) / float(denom)))
                lr_mult = 0.04 + 0.96 * 0.5 * (1.0 + math.cos(math.pi * prog))
            for pg in opt.param_groups:
                pg["lr"] = args.lr * lr_mult

            batch = collate_windows(windows[i : i + args.batch_size])
            loss = _compute_batch_loss(
                model,
                batch,
                device,
                use_amp,
                aux_pair_weight=args.aux_pair_weight,
                distill_weight=args.distill_weight,
                logit_l2=args.logit_l2,
                trigram_l2=args.trigram_l2,
                flip_hand_p=args.flip_hand_p,
                mask_repeat_distill=args.mask_repeat_distill,
                base_models=base_models if args.arch == "refiner" else None,
                rng=rng,
            )
            opt.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.5)
            opt.step()
            global_step += 1
            with torch.no_grad():
                for pe, pm in zip(ema.parameters(), model.parameters()):
                    pe.lerp_(pm, args.ema_alpha)
            total_loss += float(loss.item())
            steps += 1

        m = evaluate_dev(ema, dev_encoded, device, base_dev_potentials)
        score = m["tta_marg"] - 0.06 * m["tta_cal_nll"]
        elapsed = time.time() - t_start
        tag = "*" if score > best_score else " "
        print(
            f"{tag} ep{epoch:02d}/{args.epochs} ({elapsed:.0f}s) "
            f"loss={total_loss/max(1,steps):.4f} raw_nll={m['raw_nll']:.4f} raw_marg={m['raw_marg']:.2%} | "
            f"tta_nll={m['tta_cal_nll']:.4f}(T={m['temperature']:.2f}) tta_marg={m['tta_marg']:.2%} tta_vit={m['tta_vit']:.2%}",
            flush=True,
        )
        if score > best_score:
            best_score = score
            best_temp = m["temperature"]
            best_state = deepcopy(ema.state_dict())
            best_metrics = {"epoch": epoch, "score": score, **m}

    args.output.parent.mkdir(parents=True, exist_ok=True)
    torch.save(
        {
            "version": "v2.4.1",
            "config": {
                "arch": args.arch,
                "in_dim": args.in_dim,
                "d_model": args.d_model,
                "n_layers": args.n_layers,
                "n_heads": args.n_heads,
                "dropout": args.dropout,
                "drop_path": args.drop_path,
                "local_window": args.local_window,
                "crf_order": args.crf_order,
                "use_top_attn": args.use_top_attn,
                "use_head_norm": bool(getattr(model, "use_head_norm", True)),
                "flip_hand_p": float(args.flip_hand_p),
            },
            "state_dict": best_state,
            "temperature": best_temp,
            "metrics": best_metrics,
            "seed": args.seed,
            "source_weights": base_sw,
        },
        args.output,
    )
    print(f"Saved best checkpoint -> {args.output}: {best_metrics}", flush=True)


def parse_args() -> argparse.Namespace:
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--train-json", type=Path, default=None)
    cli.add_argument("--extra-train-json", type=Path, nargs="*", default=[])
    cli.add_argument("--dev-json", type=Path, default=None)
    cli.add_argument("--encoded-cache", type=Path, default=None)
    cli.add_argument("--output", type=Path, required=True)
    cli.add_argument("--arch", choices=("bilstm", "bigru", "conformer", "wavenet", "refiner"), default="bilstm")
    cli.add_argument("--in-dim", type=int, default=F_DIM)
    cli.add_argument("--crf-order", type=int, choices=(1, 2), default=1)
    cli.add_argument("--use-top-attn", action="store_true")
    cli.add_argument("--force-head-norm", action="store_true")
    cli.add_argument("--d-model", type=int, default=128)
    cli.add_argument("--n-layers", type=int, default=2)
    cli.add_argument("--n-heads", type=int, default=4)
    cli.add_argument("--dropout", type=float, default=0.35)
    cli.add_argument("--drop-path", type=float, default=0.08)
    cli.add_argument("--local-window", type=int, default=32)
    cli.add_argument("--window", type=int, default=DEFAULT_WINDOW)
    cli.add_argument("--epochs", type=int, default=16)
    cli.add_argument("--warmup-epochs", type=float, default=1.0)
    cli.add_argument("--batch-size", type=int, default=64)
    cli.add_argument("--lr", type=float, default=2.5e-3)
    cli.add_argument("--weight-decay", type=float, default=0.05)
    cli.add_argument("--label-noise", type=float, default=0.003)
    cli.add_argument("--logit-l2", type=float, default=5e-5)
    cli.add_argument("--trigram-l2", type=float, default=1e-3)
    cli.add_argument("--aux-pair-weight", type=float, default=0.12)
    cli.add_argument("--tempo-jitter", type=float, default=0.30)
    cli.add_argument("--flip-hand-p", type=float, default=0.50)
    cli.add_argument("--ema-alpha", type=float, default=0.03)
    cli.add_argument("--no-reverse", action="store_true")
    cli.add_argument("--seed", type=int, default=42)
    cli.add_argument("--gpu", type=int, default=0)
    cli.add_argument("--init-checkpoint", type=Path, default=None)
    cli.add_argument("--base-checkpoints", type=Path, nargs="*", default=[])
    cli.add_argument("--teacher-logits-pt", type=Path, default=None)
    cli.add_argument("--distill-weight", type=float, default=0.0)
    cli.add_argument("--mask-repeat-distill", action="store_true")
    cli.add_argument("--mask-noisy-repeats", action="store_true")
    cli.add_argument("--source-weights", nargs="*", default=[])
    cli.add_argument("--final-source-weights", nargs="*", default=[])
    cli.add_argument("--source-noises", nargs="*", default=[])
    cli.add_argument("--max-hands-per-source", nargs="*", default=[])
    cli.add_argument("--lh-weight", type=float, default=1.0)
    cli.add_argument("--anneal-epochs", type=int, default=4)
    return cli.parse_args()


if __name__ == "__main__":
    train_model(parse_args())
