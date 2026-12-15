"""FP32 partial-label 25-dim & decoupled CRFs, marginals, Viterbi, and pair CE loss."""

from __future__ import annotations

import numpy as np
import torch
from torch.nn import functional as F


def partial_crf_25_loss(
    logits: torch.Tensor,
    y: torch.Tensor,
    valid_mask: torch.Tensor,
    noise: torch.Tensor | float = 0.003,
    sample_weights: torch.Tensor | None = None,
) -> torch.Tensor:
    """
    Unified V2.3 partial-label linear-chain CRF NLL in FP32 using parallel tree-reduction.
    logits: (B, T, 25) representing 5x5 transfer factors at each step t (matching v1 sequence.py).
    y: (B, T) int64 in 0..5 (0 = unlabeled)
    valid_mask: (B, T) bool (padded steps become identity matrices)
    noise: float or (B,) tensor for label noise/smoothing on observed labels
    sample_weights: optional (B,) tensor weighting each sequence example
    """
    logits = logits.float()
    B, T, _ = logits.shape

    obs = F.one_hot(y.clamp(0, 5), num_classes=6)[:, :, 1:].float()
    if isinstance(noise, torch.Tensor):
        eps = noise.float().view(B, 1, 1)
    else:
        eps = float(noise)
    unlabeled_or_pad = ((y == 0) | (~valid_mask)).unsqueeze(-1)
    obs = torch.where(unlabeled_or_pad, 1.0, eps + (1.0 - eps) * obs)

    scores = logits - logits.detach().amax(-1, keepdim=True)
    v = scores.exp().reshape(B, T, 5, 5)
    if (~valid_mask).any():
        eye = torch.eye(5, device=v.device, dtype=v.dtype).view(1, 1, 5, 5)
        v = torch.where((~valid_mask).unsqueeze(-1).unsqueeze(-1), eye, v)

    v_obs = v * obs.unsqueeze(-2)
    factors = torch.cat([v, v_obs], dim=0)  # (2B, T, 5, 5)
    padded = 1 << max(1, (T - 1).bit_length())
    if padded > T:
        eye = torch.eye(5, device=factors.device, dtype=factors.dtype)
        factors = torch.cat([factors, eye.expand(2 * B, padded - T, 5, 5)], dim=1)

    log_scale = factors.new_zeros(2 * B)
    while factors.shape[1] > 1:
        factors = factors[:, ::2] @ factors[:, 1::2]
        scale = factors.sum((-2, -1)).clamp_min(1e-30)
        log_scale = log_scale + scale.log().sum(1)
        factors = factors / scale[..., None, None]

    total_z, obs_z = log_scale.chunk(2)
    per_ex_loss = total_z - obs_z
    per_ex_cnt = torch.count_nonzero((y > 0) & valid_mask, dim=1).float()
    if sample_weights is not None:
        w = sample_weights.float().view(B) * (per_ex_cnt > 0).float()
        return (per_ex_loss * w).sum() / (per_ex_cnt * w).sum().clamp_min(1.0)
    denom = per_ex_cnt.sum().clamp_min(1.0)
    return per_ex_loss[per_ex_cnt > 0].sum() / denom


def crf_25_marginals_np(
    logits: np.ndarray,
    anchors: np.ndarray | None = None,
    obs_noise: float = 1e-4,
) -> np.ndarray:
    """Exact forward-backward marginal log-probabilities (N, 5) in FP64 from unified (N, 25) logits."""
    n = len(logits)
    if n == 0:
        return np.zeros((0, 5), dtype=np.float32)

    scores = logits.astype(np.float64).reshape(n, 5, 5)
    matrices = np.exp(scores - scores.max(axis=(1, 2), keepdims=True))
    if anchors is not None:
        for t, a in enumerate(anchors):
            if 1 <= a <= 5:
                mask = np.arange(5) != (int(a) - 1)
                matrices[t, :, mask] *= obs_noise

    prefix = np.ones((n + 1, 5), dtype=np.float64)
    suffix = np.ones_like(prefix)
    for t in range(n):
        nxt = prefix[t] @ matrices[t]
        prefix[t + 1] = nxt / max(1e-30, float(nxt.sum()))
        prv = matrices[n - 1 - t] @ suffix[n - t]
        suffix[n - 1 - t] = prv / max(1e-30, float(prv.sum()))

    posterior = prefix[1:] * suffix[1:]
    posterior = np.maximum(1e-30, posterior / np.maximum(1e-30, posterior.sum(axis=1, keepdims=True)))
    return np.log(posterior).astype(np.float32)


def crf_25_viterbi_np(
    logits: np.ndarray,
    anchors: np.ndarray | None = None,
    obs_noise: float = 1e-4,
) -> np.ndarray:
    """Exact Viterbi MAP decoding (N,) in 1..5 from unified (N, 25) logits."""
    n = len(logits)
    if n == 0:
        return np.zeros(0, dtype=np.int64)

    scores = logits.astype(np.float64).reshape(n, 5, 5).copy()
    if anchors is not None:
        pen = float(np.log(max(1e-12, obs_noise)))
        for t, a in enumerate(anchors):
            if 1 <= a <= 5:
                mask = np.arange(5) != (int(a) - 1)
                scores[t, :, mask] += pen

    dp = scores[0].max(axis=0)
    bp = np.zeros((n, 5), dtype=np.int64)
    for t in range(1, n):
        cand = dp[:, None] + scores[t]
        bp[t] = cand.argmax(axis=0)
        dp = cand[bp[t], np.arange(5)]

    path = np.zeros(n, dtype=np.int64)
    cur = int(dp.argmax())
    path[-1] = cur + 1
    for t in range(n - 1, 0, -1):
        cur = int(bp[t, cur])
        path[t - 1] = cur + 1
    return path


def crf_25_transition_matrices_np(logits: np.ndarray) -> np.ndarray:
    """Return centered (max(0, N-1), 5, 5) transition potentials for TS solver."""
    n = len(logits)
    if n <= 1:
        return np.zeros((0, 5, 5), dtype=np.float32)
    tr = logits[1:].astype(np.float64).reshape(n - 1, 5, 5)
    tr = tr - tr.mean(axis=(-2, -1), keepdims=True)
    return tr.astype(np.float32)


def _logsumexp_np(a: np.ndarray, axis: int | tuple[int, ...], keepdims: bool = False) -> np.ndarray:
    m = np.max(a, axis=axis, keepdims=True)
    res = m + np.log(np.sum(np.exp(a - m), axis=axis, keepdims=True))
    if not keepdims:
        if isinstance(axis, tuple):
            for ax in sorted(axis, reverse=True):
                res = np.squeeze(res, axis=ax)
        else:
            res = np.squeeze(res, axis=axis)
    return res


def lift_25_to_125_np(logits_25: np.ndarray) -> np.ndarray:
    """Lift 1st-order (N, 25) CRF logits into 2nd-order (N, 125) trigram space invariant to f_{t-2}."""
    n = len(logits_25)
    if n == 0:
        return np.zeros((0, 125), dtype=logits_25.dtype)
    m = logits_25.reshape(n, 1, 5, 5)
    return np.broadcast_to(m, (n, 5, 5, 5)).reshape(n, 125).copy()


def partial_crf_125_loss(
    logits: torch.Tensor,
    y: torch.Tensor,
    valid_mask: torch.Tensor,
    noise: torch.Tensor | float = 0.003,
    sample_weights: torch.Tensor | None = None,
) -> torch.Tensor:
    """
    Exact 2nd-order 125-dim trigram partial-label CRF NLL in FP32.
    logits: (B, T, 125) reshaped as (B, T, 5, 5, 5) indexing [f_{t-2}, f_{t-1}, f_t].
    """
    logits = logits.float()
    B, T, _ = logits.shape

    obs = F.one_hot(y.clamp(0, 5), num_classes=6)[:, :, 1:].float()
    if isinstance(noise, torch.Tensor):
        eps = noise.float().view(B, 1, 1)
    else:
        eps = float(noise)
    unlabeled_or_pad = (y == 0) | (~valid_mask)
    log_obs_obs = torch.where(
        unlabeled_or_pad.unsqueeze(-1),
        0.0,
        (eps + (1.0 - eps) * obs).clamp_min(1e-12).log(),
    )
    log_obs_tot = torch.zeros_like(log_obs_obs)

    scores = (logits - logits.detach().amax(dim=-1, keepdim=True)).reshape(B, T, 5, 5, 5)
    s2 = torch.cat([scores, scores], dim=0)
    lo2 = torch.cat([log_obs_tot, log_obs_obs], dim=0)
    val2 = torch.cat([valid_mask, valid_mask], dim=0)

    alpha = torch.logsumexp(s2[:, 0], dim=1) + lo2[:, 0].unsqueeze(1)
    for t in range(1, T):
        cand = alpha.unsqueeze(-1) + s2[:, t]
        nxt = torch.logsumexp(cand, dim=1) + lo2[:, t].unsqueeze(1)
        if not val2[:, t].all():
            alpha = torch.where(val2[:, t].view(2 * B, 1, 1), nxt, alpha)
        else:
            alpha = nxt

    log_z_both = torch.logsumexp(alpha, dim=(1, 2))
    total_z, obs_z = log_z_both.chunk(2)
    per_ex_loss = total_z - obs_z
    per_ex_cnt = torch.count_nonzero((y > 0) & valid_mask, dim=1).float()
    if sample_weights is not None:
        w = sample_weights.float().view(B) * (per_ex_cnt > 0).float()
        return (per_ex_loss * w).sum() / (per_ex_cnt * w).sum().clamp_min(1.0)
    denom = per_ex_cnt.sum().clamp_min(1.0)
    return per_ex_loss[per_ex_cnt > 0].sum() / denom


def crf_125_marginals_np(
    logits: np.ndarray,
    anchors: np.ndarray | None = None,
    obs_noise: float = 1e-4,
) -> tuple[np.ndarray, np.ndarray]:
    """
    Exact forward-backward over 25 trigram states (f_{t-1}, f_t) in FP64.
    Returns (unary_log_probs [N, 5], pair_log_marginals [max(0, N-1), 5, 5]).
    """
    n = len(logits)
    if n == 0:
        return np.zeros((0, 5), dtype=np.float32), np.zeros((0, 5, 5), dtype=np.float32)

    scores = logits.astype(np.float64).reshape(n, 5, 5, 5).copy()
    scores -= scores.max(axis=(1, 2, 3), keepdims=True)
    if anchors is not None:
        pen = float(np.log(max(1e-12, obs_noise)))
        for t, a in enumerate(anchors):
            if 1 <= a <= 5:
                mask = np.arange(5) != (int(a) - 1)
                scores[t, :, :, mask] += pen

    alpha = np.zeros((n, 5, 5), dtype=np.float64)
    alpha[0] = _logsumexp_np(scores[0], axis=0)
    alpha[0] -= alpha[0].max()
    for t in range(1, n):
        cand = alpha[t - 1, :, :, None] + scores[t]
        alpha[t] = _logsumexp_np(cand, axis=0)
        alpha[t] -= alpha[t].max()

    beta = np.zeros((n, 5, 5), dtype=np.float64)
    for t in range(n - 2, -1, -1):
        cand = scores[t + 1] + beta[t + 1, None, :, :]
        beta[t] = _logsumexp_np(cand, axis=2)
        beta[t] -= beta[t].max()

    log_joint = alpha + beta
    log_joint -= _logsumexp_np(log_joint, axis=(1, 2), keepdims=True)

    unary_lp = _logsumexp_np(log_joint, axis=1)
    unary_lp -= _logsumexp_np(unary_lp, axis=1, keepdims=True)
    pair_lp = log_joint[1:] if n > 1 else np.zeros((0, 5, 5), dtype=np.float64)
    return unary_lp.astype(np.float32), pair_lp.astype(np.float32)


def crf_125_viterbi_np(
    logits: np.ndarray,
    anchors: np.ndarray | None = None,
    obs_noise: float = 1e-4,
) -> np.ndarray:
    """Exact 2nd-order Viterbi MAP decoding (N,) in 1..5 from (N, 125) logits."""
    n = len(logits)
    if n == 0:
        return np.zeros(0, dtype=np.int64)

    scores = logits.astype(np.float64).reshape(n, 5, 5, 5).copy()
    if anchors is not None:
        pen = float(np.log(max(1e-12, obs_noise)))
        for t, a in enumerate(anchors):
            if 1 <= a <= 5:
                mask = np.arange(5) != (int(a) - 1)
                scores[t, :, :, mask] += pen

    dp = scores[0].max(axis=0)
    if n == 1:
        _, c = np.unravel_index(int(dp.argmax()), (5, 5))
        return np.array([int(c) + 1], dtype=np.int64)

    bp = np.zeros((n, 5, 5), dtype=np.int64)
    b_idx, c_idx = np.ogrid[:5, :5]
    for t in range(1, n):
        cand = dp[:, :, None] + scores[t]
        bp[t] = cand.argmax(axis=0)
        dp = cand[bp[t], b_idx, c_idx]

    b, c = np.unravel_index(int(dp.argmax()), (5, 5))
    path = np.zeros(n, dtype=np.int64)
    path[n - 1] = int(c) + 1
    path[n - 2] = int(b) + 1
    for t in range(n - 1, 1, -1):
        a = int(bp[t, b, c])
        path[t - 2] = a + 1
        c = int(b)
        b = a
    return path


def crf_125_transition_matrices_np(logits: np.ndarray) -> np.ndarray:
    """Return centered (max(0, N-1), 5, 5) transition potentials marginalized over f_{t-2}."""
    n = len(logits)
    if n <= 1:
        return np.zeros((0, 5, 5), dtype=np.float32)
    tr = logits[1:].astype(np.float64).reshape(n - 1, 5, 5, 5).mean(axis=1)
    tr = tr - tr.mean(axis=(-2, -1), keepdims=True)
    return tr.astype(np.float32)


def partial_crf_loss(
    unary: torch.Tensor,
    trans: torch.Tensor,
    y: torch.Tensor,
    valid_mask: torch.Tensor,
    noise: torch.Tensor | float = 0.002,
    sample_weights: torch.Tensor | None = None,
) -> torch.Tensor:
    """Decoupled (unary + trans) partial-label CRF loss retained for reference/tests."""
    unary = unary.float()
    trans = trans.float()
    B, T, _ = unary.shape

    obs = F.one_hot(y.clamp(0, 5), num_classes=6)[:, :, 1:].float()
    if isinstance(noise, torch.Tensor):
        eps = noise.float().view(B, 1, 1)
    else:
        eps = float(noise)
    obs = torch.where(((y == 0) | (~valid_mask)).unsqueeze(-1), 1.0, eps + (1.0 - eps) * obs)
    unary = unary * valid_mask.unsqueeze(-1).float()

    step0 = unary[:, 0, :].unsqueeze(1).expand(B, 5, 5)
    rest = trans + unary[:, 1:, None, :]
    pad_step = torch.cat(
        [torch.zeros((B, 1), dtype=torch.bool, device=unary.device), ~valid_mask[:, 1:]],
        dim=1,
    )

    log_scores_all = torch.cat([step0.unsqueeze(1), rest], dim=1)
    m_max = log_scores_all.detach().amax((-2, -1), keepdim=True)
    v = (log_scores_all - m_max).exp()
    if pad_step.any():
        eye = torch.eye(5, device=v.device, dtype=v.dtype).view(1, 1, 5, 5)
        v = torch.where(pad_step.unsqueeze(-1).unsqueeze(-1), eye, v)

    v = torch.cat([v[:, :1] * 0.2, v[:, 1:]], dim=1)
    v_obs = v * obs.unsqueeze(-2)

    factors = torch.cat([v, v_obs], dim=0)
    padded = 1 << max(1, (T - 1).bit_length())
    if padded > T:
        eye = torch.eye(5, device=factors.device, dtype=factors.dtype)
        factors = torch.cat([factors, eye.expand(2 * B, padded - T, 5, 5)], dim=1)

    log_scale = factors.new_zeros(2 * B)
    while factors.shape[1] > 1:
        factors = factors[:, ::2] @ factors[:, 1::2]
        scale = factors.sum((-2, -1)).clamp_min(1e-30)
        log_scale = log_scale + scale.log().sum(1)
        factors = factors / scale[..., None, None]

    final_sum = factors[:, 0].sum((-2, -1)).clamp_min(1e-30)
    log_z_both = log_scale + final_sum.log()
    total_z, obs_z = log_z_both.chunk(2)
    per_ex_loss = total_z - obs_z
    per_ex_cnt = torch.count_nonzero((y > 0) & valid_mask, dim=1).float()
    if sample_weights is not None:
        w = sample_weights.float().view(B) * (per_ex_cnt > 0).float()
        return (per_ex_loss * w).sum() / (per_ex_cnt * w).sum().clamp_min(1.0)
    denom = per_ex_cnt.sum().clamp_min(1.0)
    return per_ex_loss[per_ex_cnt > 0].sum() / denom


def pair_ce_loss(
    pair_logits: torch.Tensor,
    y_u: torch.Tensor,
    y_v: torch.Tensor,
    label_smoothing: float = 0.01,
) -> torch.Tensor:
    mask = (y_u > 0) & (y_v > 0)
    if not mask.any():
        return pair_logits.sum() * 0.0
    target = (y_u[mask] - 1) * 5 + (y_v[mask] - 1)
    return F.cross_entropy(pair_logits[mask], target, label_smoothing=label_smoothing)


def crf_marginals_np(
    unary: np.ndarray,
    trans: np.ndarray,
    anchors: np.ndarray | None = None,
    obs_noise: float = 0.002,
) -> np.ndarray:
    n = len(unary)
    if n == 0:
        return np.zeros((0, 5), dtype=np.float32)
    u = unary.astype(np.float64)
    if anchors is not None:
        for i, a in enumerate(anchors):
            if 1 <= a <= 5:
                mask = np.arange(5) != (a - 1)
                u[i, mask] += np.log(obs_noise)
    alpha = np.zeros((n, 5), dtype=np.float64)
    alpha[0] = u[0]
    for t in range(1, n):
        scores = alpha[t - 1, :, None] + trans[t - 1].astype(np.float64) + u[t, None, :]
        m = scores.max(axis=0)
        alpha[t] = m + np.log(np.exp(scores - m).sum(axis=0))
        alpha[t] -= alpha[t].max()
    beta = np.zeros((n, 5), dtype=np.float64)
    for t in range(n - 2, -1, -1):
        scores = trans[t].astype(np.float64) + u[t + 1, None, :] + beta[t + 1, None, :]
        m = scores.max(axis=1)
        beta[t] = m + np.log(np.exp(scores - m[:, None]).sum(axis=1))
        beta[t] -= beta[t].max()
    log_post = alpha + beta
    m = log_post.max(axis=1, keepdims=True)
    log_post = log_post - (m + np.log(np.exp(log_post - m).sum(axis=1, keepdims=True)))
    return log_post.astype(np.float32)


def crf_viterbi_np(
    unary: np.ndarray,
    trans: np.ndarray,
    anchors: np.ndarray | None = None,
    obs_noise: float = 0.002,
) -> np.ndarray:
    n = len(unary)
    if n == 0:
        return np.zeros(0, dtype=np.int64)
    u = unary.astype(np.float64)
    if anchors is not None:
        for i, a in enumerate(anchors):
            if 1 <= a <= 5:
                mask = np.arange(5) != (a - 1)
                u[i, mask] += np.log(obs_noise)
    dp = u[0].copy()
    bp = np.zeros((n, 5), dtype=np.int64)
    for t in range(1, n):
        scores = dp[:, None] + trans[t - 1].astype(np.float64) + u[t, None, :]
        bp[t] = scores.argmax(axis=0)
        dp = scores[bp[t], np.arange(5)]
    path = np.zeros(n, dtype=np.int64)
    cur = int(dp.argmax())
    path[-1] = cur + 1
    for t in range(n - 1, 0, -1):
        cur = int(bp[t, cur])
        path[t - 1] = cur + 1
    return path
