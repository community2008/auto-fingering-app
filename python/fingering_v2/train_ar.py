"""Train Family F: Infinite-order Autoregressive ArMotorNet with scheduled motor corruption."""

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
from torch.nn import functional as F

from features import F_DIM
from models.ar_motor_net import (
    AR_MOTOR_DIM,
    ArMotorNet,
    beam_search_ar_marginals,
    compute_exact_ar_motor_features,
)
from train import POS_TIME_COLS, SIGNED_GAP_COLS, _parse_source_weights


def _prepare_ar_windows(
    train_items: list[dict],
    rng: random.Random,
    source_weights: dict[str, float],
    source_noises: dict[str, float],
    window: int = 160,
    tempo_jitter: float = 0.25,
    corrupt_p: float = 0.15,
    teacher_vit: dict[str, np.ndarray] | None = None,
) -> list[tuple[dict, float, float, float]]:
    windows: list[tuple[dict, float, float, float]] = []
    for item in train_items:
        meta = item["meta"]
        src = meta.get("source", "unknown")
        tier = int(meta.get("tier", 1))
        w = source_weights.get(src, 1.0)
        if w <= 0:
            continue
        noise = source_noises.get(src, 0.004 if tier <= 1 else 0.015)

        can_rev = "rev" in item
        use_rev = can_rev and (rng.random() < 0.40)
        enc = item["rev" if use_rev else "orig"]
        y = enc["y"]
        known = y > 0
        if not known.any():
            continue

        # Fill sparse y==0 labels using canonical teacher Viterbi path when available for realistic motor context
        if (not use_rev) and teacher_vit is not None and meta["name"] in teacher_vit:
            tv = teacher_vit[meta["name"]]
            if len(tv) == len(y):
                hist_f = np.where(known, y, tv).astype(np.int64).copy()
            else:
                hist_f = y.copy()
        else:
            hist_f = y.copy()

        # Scheduled sampling corruption on history fingers (loss still computed strictly on true `y > 0`)
        if corrupt_p > 0.0:
            nz = np.flatnonzero(hist_f > 0)
            if len(nz) > 0:
                flip_mask = np.array([rng.random() < corrupt_p for _ in range(len(nz))], dtype=bool)
                for idx_n in nz[flip_mask]:
                    orig_f = int(hist_f[idx_n])
                    choices = [f for f in range(1, 6) if f != orig_f]
                    hist_f[idx_n] = rng.choice(choices)

        ar_mx, prev1, prev2 = compute_exact_ar_motor_features(
            hist_f, enc["pos"], enc["t_sec"], enc["slice_ids"]
        )
        t_scale = rng.uniform(1.0 - tempo_jitter, 1.0 + tempo_jitter) if (tempo_jitter > 0 and rng.random() < 0.75) else 1.0

        n = len(y)
        if n <= window:
            sub = {
                "x": enc["x"],
                "y": y,
                "ar_mx": ar_mx,
                "prev1": prev1,
                "prev2": prev2,
            }
            windows.append((sub, w, noise, t_scale))
        else:
            offset = rng.randint(0, window - 1)
            starts = list(range(offset, n - window + 1, window))
            if not starts or starts[0] > 0:
                starts.insert(0, 0)
            if starts[-1] + window < n:
                starts.append(n - window)
            for st in starts:
                en = min(n, st + window)
                if not (y[st:en] > 0).any():
                    continue
                sub = {
                    "x": enc["x"][st:en],
                    "y": y[st:en],
                    "ar_mx": ar_mx[st:en],
                    "prev1": prev1[st:en],
                    "prev2": prev2[st:en],
                }
                windows.append((sub, w, noise, t_scale))

    rng.shuffle(windows)
    return windows


def _collate_ar(items: list[tuple[dict, float, float, float]]) -> dict[str, torch.Tensor]:
    B = len(items)
    max_t = max(len(it[0]["x"]) for it in items)
    x = torch.zeros((B, max_t, F_DIM), dtype=torch.float32)
    y = torch.zeros((B, max_t), dtype=torch.long)
    ar_mx = torch.zeros((B, max_t, AR_MOTOR_DIM), dtype=torch.float32)
    prev1 = torch.zeros((B, max_t), dtype=torch.long)
    prev2 = torch.zeros((B, max_t), dtype=torch.long)
    valid = torch.zeros((B, max_t), dtype=torch.bool)
    weights = torch.zeros(B, dtype=torch.float32)
    noises = torch.zeros(B, dtype=torch.float32)
    t_scales = torch.ones(B, dtype=torch.float32)

    for b, (sub, w, ns, ts) in enumerate(items):
        L = len(sub["x"])
        x[b, :L] = torch.from_numpy(sub["x"])
        y[b, :L] = torch.from_numpy(sub["y"])
        ar_mx[b, :L] = torch.from_numpy(sub["ar_mx"])
        prev1[b, :L] = torch.from_numpy(sub["prev1"])
        prev2[b, :L] = torch.from_numpy(sub["prev2"])
        valid[b, :L] = True
        weights[b] = w
        noises[b] = ns
        t_scales[b] = ts

    return {
        "x": x,
        "y": y,
        "ar_mx": ar_mx,
        "prev1": prev1,
        "prev2": prev2,
        "valid": valid,
        "weights": weights,
        "noises": noises,
        "t_scales": t_scales,
    }


@torch.no_grad()
def evaluate_ar_dev(
    model: ArMotorNet,
    dev_encoded: list[dict],
    device: torch.device,
    beam_size: int = 4,
    tta: bool = True,
) -> dict[str, float]:
    model.eval()
    raw_preds: list[tuple[np.ndarray, np.ndarray]] = []
    hits = total = 0
    raw_nll = 0.0
    for enc in dev_encoded:
        y = enc["y"]
        known = y > 0
        if not known.any():
            continue
        q_log, path = beam_search_ar_marginals(
            model, enc, device, beam_size=beam_size, tta=tta, temperature=1.0
        )
        raw_preds.append((q_log, y))
        hits += int((path[known] == y[known]).sum())
        total += int(known.sum())
        raw_nll -= float(q_log[known, y[known] - 1].sum())

    # Fit temperature scaling directly on beam log-probs
    best_nll = float("inf")
    best_temp = 1.0
    best_marg_acc = 0.0
    for T in (0.75, 0.85, 0.95, 1.0, 1.1, 1.25, 1.4, 1.6, 1.8):
        nl = 0.0
        mh = 0
        for q_log, y in raw_preds:
            known = y > 0
            scaled = q_log / T
            m = scaled.max(axis=1, keepdims=True)
            lp = scaled - (m + np.log(np.exp(scaled - m).sum(axis=1, keepdims=True)))
            nl -= float(lp[known, y[known] - 1].sum())
            mh += int((lp.argmax(1)[known] + 1 == y[known]).sum())
        if nl < best_nll:
            best_nll = nl
            best_temp = T
            best_marg_acc = mh / max(1, total)

    return {
        "beam_acc": hits / max(1, total),
        "raw_nll": raw_nll / max(1, total),
        "cal_nll": best_nll / max(1, total),
        "temperature": best_temp,
        "marg_acc": best_marg_acc,
    }


def load_ar_checkpoint_model(ckpt_path: Path, device: torch.device) -> tuple[ArMotorNet, dict]:
    ckpt = torch.load(ckpt_path, map_location=device, weights_only=False)
    cfg = ckpt["config"]
    model = ArMotorNet(
        in_dim=cfg.get("in_dim", F_DIM),
        d_model=cfg["d_model"],
        n_layers=cfg["n_layers"],
        dec_dim=cfg["dec_dim"],
        dropout=cfg["dropout"],
    ).to(device)
    model.use_tta_default = float(cfg.get("flip_hand_p", 0.5)) > 0.25
    model.load_state_dict(ckpt["state_dict"])
    model.eval()
    return model, ckpt


def main() -> None:
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--encoded-cache", type=Path, required=True)
    cli.add_argument("--output", type=Path, required=True)
    cli.add_argument("--init-checkpoint", type=Path, default=None)
    cli.add_argument("--teacher-vit-pt", type=Path, default=None)
    cli.add_argument("--in-dim", type=int, default=F_DIM)
    cli.add_argument("--d-model", type=int, default=160)
    cli.add_argument("--n-layers", type=int, default=2)
    cli.add_argument("--dec-dim", type=int, default=192)
    cli.add_argument("--dropout", type=float, default=0.35)
    cli.add_argument("--window", type=int, default=160)
    cli.add_argument("--epochs", type=int, default=14)
    cli.add_argument("--warmup-epochs", type=float, default=1.0)
    cli.add_argument("--batch-size", type=int, default=64)
    cli.add_argument("--lr", type=float, default=2.0e-3)
    cli.add_argument("--weight-decay", type=float, default=0.05)
    cli.add_argument("--tempo-jitter", type=float, default=0.25)
    cli.add_argument("--corrupt-p", type=float, default=0.15)
    cli.add_argument("--flip-hand-p", type=float, default=0.50)
    cli.add_argument("--ema-alpha", type=float, default=0.03)
    cli.add_argument("--beam-size", type=int, default=4)
    cli.add_argument("--seed", type=int, default=901)
    cli.add_argument("--gpu", type=int, default=0)
    cli.add_argument("--source-weights", nargs="*", default=[])
    cli.add_argument("--final-source-weights", nargs="*", default=[])
    cli.add_argument("--source-noises", nargs="*", default=[])
    cli.add_argument("--anneal-epochs", type=int, default=4)
    args = cli.parse_args()

    torch.set_num_threads(4)
    device = torch.device(f"cuda:{args.gpu}" if torch.cuda.is_available() and args.gpu >= 0 else "cpu")
    use_amp = device.type == "cuda" and torch.cuda.is_bf16_supported()
    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    rng = random.Random(args.seed)

    source_weights = _parse_source_weights(args.source_weights)
    final_weights = _parse_source_weights(args.final_source_weights) if args.final_source_weights else {}
    source_noises = _parse_source_weights(args.source_noises) if args.source_noises else {}
    all_srcs = set(source_weights) | set(final_weights)

    cache = torch.load(args.encoded_cache, map_location="cpu", weights_only=False)
    train_all = cache["train"]
    dev_encoded = [it["orig"] for it in cache["dev"]]
    if all_srcs:
        train_items = [
            it for it in train_all
            if source_weights.get(it["meta"].get("source", ""), 0.0) > 0
            or final_weights.get(it["meta"].get("source", ""), 0.0) > 0
        ]
        base_sw = source_weights
    else:
        train_items = train_all
        base_sw = {it["meta"].get("source", "unknown"): 1.0 for it in train_items}

    teacher_vit = None
    if args.teacher_vit_pt is not None and args.teacher_vit_pt.exists():
        teacher_vit = torch.load(args.teacher_vit_pt, map_location="cpu", weights_only=False)
        print(f"Loaded {len(teacher_vit)} teacher Viterbi paths from {args.teacher_vit_pt}", flush=True)

    if args.init_checkpoint:
        init_ckpt = torch.load(args.init_checkpoint, map_location=device, weights_only=False)
        cfg0 = init_ckpt["config"]
        args.in_dim = cfg0.get("in_dim", F_DIM)
        args.d_model = cfg0["d_model"]
        args.n_layers = cfg0["n_layers"]
        args.dec_dim = cfg0["dec_dim"]
        model = ArMotorNet(
            in_dim=args.in_dim,
            d_model=args.d_model,
            n_layers=args.n_layers,
            dec_dim=args.dec_dim,
            dropout=args.dropout,
        ).to(device)
        model.load_state_dict(init_ckpt["state_dict"])
    else:
        model = ArMotorNet(
            in_dim=args.in_dim,
            d_model=args.d_model,
            n_layers=args.n_layers,
            dec_dim=args.dec_dim,
            dropout=args.dropout,
        ).to(device)
    model.use_tta_default = float(args.flip_hand_p) > 0.25

    print(
        f"[ArMotorNet in={args.in_dim} d={args.d_model} dec={args.dec_dim} flip={args.flip_hand_p:.2f}] "
        f"hands={len(train_items)}, dev={len(dev_encoded)}",
        flush=True,
    )

    ema = deepcopy(model).eval()
    for p in ema.parameters():
        p.requires_grad_(False)
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=args.weight_decay)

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
                    ep_sw[s] = base_sw.get(s, 0.0) + frac * (w_end - base_sw.get(s, 0.0))

        model.train()
        windows = _prepare_ar_windows(
            train_items,
            rng,
            ep_sw,
            source_noises,
            window=args.window,
            tempo_jitter=args.tempo_jitter,
            corrupt_p=args.corrupt_p,
            teacher_vit=teacher_vit,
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

            batch = _collate_ar(windows[i : i + args.batch_size])
            bx_full = batch["x"].to(device, non_blocking=True)
            if args.flip_hand_p > 0:
                flip = torch.where(
                    torch.rand(bx_full.shape[0], 1, device=device) < float(args.flip_hand_p),
                    torch.tensor(-1.0, device=device, dtype=bx_full.dtype),
                    torch.tensor(1.0, device=device, dtype=bx_full.dtype),
                )
                bx_full = bx_full.clone()
                bx_full[:, :, 3] = bx_full[:, :, 3] * flip
            ts = batch["t_scales"].to(device, non_blocking=True)
            if (ts != 1.0).any():
                bx_full = bx_full.clone() if args.flip_hand_p <= 0 else bx_full
                bx_full[:, :, POS_TIME_COLS] = (bx_full[:, :, POS_TIME_COLS] * ts[:, None, None]).clamp_(0.0, 1.0)
                bx_full[:, :, SIGNED_GAP_COLS] = (bx_full[:, :, SIGNED_GAP_COLS] * ts[:, None, None]).clamp_(-0.5, 0.5)

            bx = bx_full[:, :, : model.in_dim]
            bmx = batch["ar_mx"].to(device, non_blocking=True)
            bp1 = batch["prev1"].to(device, non_blocking=True)
            bp2 = batch["prev2"].to(device, non_blocking=True)
            by = batch["y"].to(device, non_blocking=True)
            bval = batch["valid"].to(device, non_blocking=True)
            bw = batch["weights"].to(device, non_blocking=True)
            bns = batch["noises"].to(device, non_blocking=True)

            with torch.amp.autocast(device.type, dtype=torch.bfloat16, enabled=use_amp):
                logits = model(bx, bmx, bp1, bp2, valid_mask=bval)

            lg_f = logits.float()
            mask = (by > 0) & bval
            if mask.any():
                logp = F.log_softmax(lg_f, dim=-1)
                nll = -logp.gather(-1, (by.clamp(1, 5) - 1).unsqueeze(-1)).squeeze(-1)
                smooth_u = -logp.mean(dim=-1)
                eps_m = bns.unsqueeze(1).expand_as(nll)
                ce = (1.0 - eps_m) * nll + eps_m * smooth_u
                w_tok = bw.unsqueeze(1).expand_as(ce)[mask]
                loss = (ce[mask] * w_tok).sum() / w_tok.sum().clamp_min(1.0)
            else:
                loss = lg_f.sum() * 0.0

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

        m = evaluate_ar_dev(
            ema,
            dev_encoded,
            device,
            beam_size=args.beam_size,
            tta=model.use_tta_default,
        )
        score = m["marg_acc"] - 0.06 * m["cal_nll"]
        elapsed = time.time() - t_start
        tag = "*" if score > best_score else " "
        print(
            f"{tag} ep{epoch:02d}/{args.epochs} ({elapsed:.0f}s) "
            f"loss={total_loss/max(1,steps):.4f} beam={m['beam_acc']:.2%} "
            f"marg={m['marg_acc']:.2%} cal_nll={m['cal_nll']:.4f}(T={m['temperature']:.2f})",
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
            "version": "v2.5-ar",
            "config": {
                "arch": "armotor",
                "in_dim": args.in_dim,
                "d_model": args.d_model,
                "n_layers": args.n_layers,
                "dec_dim": args.dec_dim,
                "dropout": args.dropout,
                "flip_hand_p": float(args.flip_hand_p),
            },
            "state_dict": best_state,
            "temperature": best_temp,
            "metrics": best_metrics,
            "seed": args.seed,
        },
        args.output,
    )
    print(f"Saved ArMotorNet -> {args.output}: {best_metrics}", flush=True)


if __name__ == "__main__":
    main()
