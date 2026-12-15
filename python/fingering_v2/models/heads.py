"""Unified 25-dim CRF head, variational LockedDropout, and detached auxiliary pairwise heads."""

from __future__ import annotations

import itertools

import torch
from torch import nn
from torch.nn import functional as F

REL_PAIR_DIM = 18


class LockedDropout(nn.Module):
    """Variational dropout sharing one feature mask along the sequence axis (B, 1, D)."""

    def __init__(self, p: float = 0.0):
        super().__init__()
        self.p = float(p)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        if not self.training or self.p <= 0.0:
            return x
        keep = 1.0 - self.p
        if x.ndim == 3:
            shape = (x.shape[0], 1, x.shape[2])
        else:
            shape = x.shape
        mask = x.new_empty(shape).bernoulli_(keep)
        return x * mask / keep


class DropPath(nn.Module):
    """Stochastic depth per residual sample along batch dimension."""

    def __init__(self, drop_prob: float = 0.0):
        super().__init__()
        self.drop_prob = float(drop_prob)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        if not self.training or self.drop_prob <= 0.0:
            return x
        keep = 1.0 - self.drop_prob
        shape = (x.shape[0],) + (1,) * (x.ndim - 1)
        mask = x.new_empty(shape).bernoulli_(keep)
        return x * mask / keep


MONOTONIC_TUPLES: dict[int, list[tuple[int, ...]]] = {
    k: list(itertools.combinations(range(5), k)) for k in (2, 3, 4)
}
TUPLE_TO_INDEX: dict[int, dict[tuple[int, ...], int]] = {
    k: {tup: idx for idx, tup in enumerate(tups)} for k, tups in MONOTONIC_TUPLES.items()
}
PAIR_OFFSETS: dict[int, tuple[list[int], list[int]]] = {
    k: (
        [a for a in range(k) for c in range(a + 1, k)],
        [c for a in range(k) for c in range(a + 1, k)],
    )
    for k in (2, 3, 4)
}


def compute_pair_rel_features(
    pos_u: torch.Tensor,
    pos_v: torch.Tensor,
    midi_u: torch.Tensor,
    midi_v: torch.Tensor,
    t_u: torch.Tensor,
    t_v: torch.Tensor,
    black_u: torch.Tensor,
    black_v: torch.Tensor,
    dur_u: torch.Tensor | None = None,
) -> torch.Tensor:
    """Compute 18-dim D4-symmetric geometric, terrain & articulation edge features for pair (u -> v)."""
    dp = pos_v - pos_u
    dm_abs = (midi_v - midi_u).float().abs()
    # Preserve signed D4-symmetric pitch delta in hand frame (`pos` sign) instead of raw signed MIDI
    dm_hf = torch.sign(dp) * dm_abs
    dt = (t_v - t_u).abs()
    same_onset = (dt < 1e-4).float()
    raw_gap = (t_v - t_u - dur_u) if dur_u is not None else (t_v - t_u)
    w2b = (1.0 - black_u) * black_v
    b2w = black_u * (1.0 - black_v)
    bb = black_u * black_v
    same_pitch = (dm_abs == 0.0).float()
    dt_gap_clip = torch.clamp(raw_gap, -1.0, 2.0) / 2.0
    is_legato = ((raw_gap.abs() < 0.08) & (dt >= 1e-4)).float()
    is_overlap = ((raw_gap < -0.02) & (dt >= 1e-4)).float()
    is_break = (raw_gap >= 0.5).float()
    return torch.stack(
        [
            dp / 14.0,
            dp.abs() / 14.0,
            dm_hf / 12.0,
            dm_abs / 12.0,
            dt.clamp(max=2.0) / 2.0,
            torch.log1p(dt),
            black_u,
            black_v,
            same_onset,
            torch.sign(dp),
            w2b,
            b2w,
            bb,
            same_pitch,
            dt_gap_clip,
            is_legato,
            is_overlap,
            is_break,
        ],
        dim=-1,
    )


class UnifiedCRFHeads(nn.Module):
    """
    Primary unified 25-dim (1st-order) or factorized 125-dim (2nd-order trigram)
    CRF head, plus detached auxiliary pairwise head (`voice_pairs` & `intra_pairs`).
    """

    def __init__(
        self,
        d_model: int,
        dropout: float = 0.30,
        detach_pair_grad: bool = True,
        crf_order: int = 1,
        use_locked_dropout: bool = False,
        use_head_norm: bool = True,
    ):
        super().__init__()
        if crf_order not in (1, 2):
            raise ValueError(f"Unsupported crf_order={crf_order}; expected 1 or 2")
        self.detach_pair_grad = detach_pair_grad
        self.crf_order = int(crf_order)
        self.use_head_norm = bool(use_head_norm)
        drop_layer = LockedDropout(dropout) if use_locked_dropout else nn.Dropout(dropout)
        norm1 = nn.LayerNorm(d_model) if self.use_head_norm else nn.Identity()
        self.crf = nn.Sequential(
            norm1,
            drop_layer,
            nn.Linear(d_model, 25),
        )
        if self.crf_order == 2:
            trig_drop = LockedDropout(dropout) if use_locked_dropout else nn.Dropout(dropout)
            norm2 = nn.LayerNorm(d_model) if self.use_head_norm else nn.Identity()
            self.crf_trigram = nn.Sequential(
                norm2,
                trig_drop,
                nn.Linear(d_model, 125),
            )
            nn.init.zeros_(self.crf_trigram[-1].weight)
            nn.init.zeros_(self.crf_trigram[-1].bias)
        else:
            self.crf_trigram = None

        pair_in = d_model * 3 + REL_PAIR_DIM
        self.pair = nn.Sequential(
            nn.LayerNorm(pair_in),
            nn.Dropout(min(0.25, dropout)),
            nn.Linear(pair_in, d_model),
            nn.GELU(),
            nn.Dropout(min(0.20, dropout * 0.7)),
            nn.Linear(d_model, 25),
        )

    def forward_crf_parts(self, h: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor | None]:
        base25 = self.crf(h)  # (B, T, 25)
        if self.crf_order == 1 or self.crf_trigram is None:
            return base25, None
        trig125 = self.crf_trigram(h)  # (B, T, 125)
        return base25, trig125

    def forward_crf(self, h: torch.Tensor) -> torch.Tensor:
        base25, trig125 = self.forward_crf_parts(h)
        if trig125 is None:
            return base25
        B, T, _ = base25.shape
        lifted = base25.view(B, T, 1, 5, 5).expand(B, T, 5, 5, 5).reshape(B, T, 125)
        return lifted + trig125

    def score_pairs(self, h_u: torch.Tensor, h_v: torch.Tensor, rel: torch.Tensor) -> torch.Tensor:
        if self.detach_pair_grad:
            h_u = h_u.detach()
            h_v = h_v.detach()
        feat = torch.cat([h_u, h_v, h_u * h_v, rel.to(h_u.dtype)], dim=-1)
        return self.pair(feat)


def collect_batch_chord_meta(
    slice_ids_np,
    y_np,
    lengths: list[int],
    weights_np,
):
    """Collect valid k=2,3,4 monotonic chord slices on CPU so GPU forward/loss has zero CUDA syncs."""
    pair_b: list[int] = []
    pair_u: list[int] = []
    pair_v: list[int] = []
    per_k_pairs_meta: dict[int, list[tuple[int, int, int, int, float, int]]] = {2: [], 3: [], 4: []}

    for b, n_valid in enumerate(lengths):
        w_b = float(weights_np[b]) if weights_np is not None else 1.0
        if w_b <= 0 or n_valid < 2:
            continue
        sids = slice_ids_np[b, :n_valid]
        yb = y_np[b, :n_valid]
        changes = [i + 1 for i in range(n_valid - 1) if sids[i + 1] != sids[i]]
        starts = [0] + changes
        ends = changes + [n_valid]
        for st, en in zip(starts, ends):
            k = en - st
            if k not in (2, 3, 4):
                continue
            yk = yb[st:en]
            if (yk <= 0).any():
                continue
            gt_tup = tuple(int(v) - 1 for v in yk)
            target_idx = TUPLE_TO_INDEX[k].get(gt_tup)
            if target_idx is None:
                continue
            p_start = len(pair_b)
            offs_u, offs_v = PAIR_OFFSETS[k]
            for ou, ov in zip(offs_u, offs_v):
                pair_b.append(b)
                pair_u.append(st + ou)
                pair_v.append(st + ov)
            per_k_pairs_meta[k].append((b, st, en, target_idx, w_b, p_start))
    return pair_b, pair_u, pair_v, per_k_pairs_meta


def chord_tuple_loss(
    crf_logits: torch.Tensor,
    h: torch.Tensor,
    heads: UnifiedCRFHeads,
    black: torch.Tensor,
    pos: torch.Tensor,
    midis: torch.Tensor,
    t_sec: torch.Tensor,
    slice_ids: torch.Tensor,
    y: torch.Tensor,
    valid_mask: torch.Tensor,
    label_smoothing: float = 0.005,
    sample_weights: torch.Tensor | None = None,
    base_pair_fn=None,
    precomputed_meta=None,
    dur_sec: torch.Tensor | None = None,
) -> torch.Tensor:
    """
    Monotonic chord-tuple NLL over fully-labeled k=2,3,4 onset slices.
    Uses detached per-step emission proxy from CRF logits + `heads.score_pairs` so
    chord calibration trains `pair_head` without distorting backbone CRF logits.
    """
    device = crf_logits.device
    if precomputed_meta is not None:
        pair_b, pair_u, pair_v, per_k_pairs_meta = precomputed_meta
    else:
        lengths = valid_mask.sum(dim=1).detach().cpu().tolist()
        w_np = sample_weights.detach().cpu().numpy() if sample_weights is not None else None
        pair_b, pair_u, pair_v, per_k_pairs_meta = collect_batch_chord_meta(
            slice_ids.detach().cpu().numpy(),
            y.detach().cpu().numpy(),
            lengths,
            w_np,
        )

    if not pair_b:
        return h.sum() * 0.0

    pb_t = torch.tensor(pair_b, device=device, dtype=torch.long)
    pu_t = torch.tensor(pair_u, device=device, dtype=torch.long)
    pv_t = torch.tensor(pair_v, device=device, dtype=torch.long)

    rel = compute_pair_rel_features(
        pos[pb_t, pu_t],
        pos[pb_t, pv_t],
        midis[pb_t, pu_t],
        midis[pb_t, pv_t],
        t_sec[pb_t, pu_t],
        t_sec[pb_t, pv_t],
        black[pb_t, pu_t],
        black[pb_t, pv_t],
        dur_u=dur_sec[pb_t, pu_t] if dur_sec is not None else None,
    )
    pair_logits = heads.score_pairs(h[pb_t, pu_t], h[pb_t, pv_t], rel).float()
    if base_pair_fn is not None:
        pair_logits = pair_logits + base_pair_fn(pb_t, pu_t, pv_t, rel).float()
    all_p_mat = pair_logits.view(-1, 5, 5)

    # Detached local marginal proxy from CRF 25-dim or 125-dim trigram matrices
    detached = crf_logits.detach().float()
    if detached.shape[-1] == 125:
        unary_proxy = torch.logsumexp(detached.view(*detached.shape[:2], 5, 5, 5), dim=(2, 3))
    else:
        unary_proxy = torch.logsumexp(detached.view(*detached.shape[:2], 5, 5), dim=2)
    unary_proxy = unary_proxy - unary_proxy.mean(dim=-1, keepdim=True)

    total_weighted_loss = pair_logits.sum() * 0.0
    total_weight = crf_logits.new_zeros(())
    for k in (2, 3, 4):
        entries = per_k_pairs_meta[k]
        if not entries:
            continue
        tups = torch.tensor(MONOTONIC_TUPLES[k], device=device, dtype=torch.long)
        offs_u, offs_v = PAIR_OFFSETS[k]
        num_p = len(offs_u)

        bs = torch.tensor([e[0] for e in entries], device=device, dtype=torch.long)
        sts = torch.tensor([e[1] for e in entries], device=device, dtype=torch.long)
        targets = torch.tensor([e[3] for e in entries], device=device, dtype=torch.long)
        ws = torch.tensor([e[4] for e in entries], device=device, dtype=torch.float32)
        p_starts = torch.tensor([e[5] for e in entries], device=device, dtype=torch.long)

        note_pos = sts[:, None] + torch.arange(k, device=device)[None, :]
        u_slice = unary_proxy[bs[:, None], note_pos]
        scores = u_slice[:, torch.arange(k, device=device)[None, :], tups].sum(dim=2)

        p_idx = p_starts[:, None] + torch.arange(num_p, device=device)[None, :]
        p_mat = all_p_mat[p_idx]
        fi = tups[:, torch.tensor(offs_u, device=device, dtype=torch.long)]
        fj = tups[:, torch.tensor(offs_v, device=device, dtype=torch.long)]
        pair_range = torch.arange(num_p, device=device)[None, :]
        scores = scores + p_mat[:, pair_range, fi, fj].sum(dim=2)

        ce = F.cross_entropy(scores, targets, reduction="none", label_smoothing=label_smoothing)
        total_weighted_loss = total_weighted_loss + (ce * ws).sum()
        total_weight = total_weight + ws.sum()

    return total_weighted_loss / total_weight.clamp_min(1.0)
