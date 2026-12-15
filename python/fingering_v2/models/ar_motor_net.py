"""Family F: Infinite-order Autoregressive 5-Finger Motor-State Decoder + Beam Search."""

from __future__ import annotations

import numpy as np
import torch
from torch import nn
from torch.nn import functional as F

AR_MOTOR_DIM = 21  # 5*3 finger recency(15) + slice_used(5) + same_slice_as_prev(1)


def compute_exact_ar_motor_features(
    fingers: np.ndarray,
    pos: np.ndarray,
    t_sec: np.ndarray,
    slice_ids: np.ndarray,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """
    Compute causal per-step motor state (N, 21) and (prev1 [N], prev2 [N]) in 0..5.
    At step t, features describe state BEFORE playing note t using history 0..t-1.
    """
    n = len(fingers)
    motor = np.zeros((n, AR_MOTOR_DIM), dtype=np.float32)
    prev1 = np.zeros(n, dtype=np.int64)
    prev2 = np.zeros(n, dtype=np.int64)
    if n == 0:
        return motor, prev1, prev2

    used = np.zeros(5, dtype=np.float32)
    last_pos = np.zeros(5, dtype=np.float32)
    last_t = np.zeros(5, dtype=np.float32)
    slice_used = np.zeros(5, dtype=np.float32)
    last_sid = -1

    for t in range(n):
        sid = int(slice_ids[t])
        same_sl = t > 0 and sid == last_sid
        if not same_sl:
            slice_used.fill(0.0)
        motor[t, 20] = 1.0 if same_sl else 0.0
        motor[t, 15:20] = slice_used

        pt = float(pos[t])
        tt = float(t_sec[t])
        for f in range(5):
            if used[f] > 0.5:
                base = f * 3
                motor[t, base + 0] = 1.0
                motor[t, base + 1] = float(np.clip((last_pos[f] - pt) / 14.0, -2.0, 2.0))
                motor[t, base + 2] = float(np.log1p(max(0.0, tt - last_t[f])))

        if t > 0:
            prev1[t] = int(fingers[t - 1])
        if t > 1:
            prev2[t] = int(fingers[t - 2])

        ft = int(fingers[t])
        if 1 <= ft <= 5:
            fi = ft - 1
            used[fi] = 1.0
            last_pos[fi] = pt
            last_t[fi] = tt
            slice_used[fi] = 1.0
        last_sid = sid

    return motor, prev1, prev2


class ArMotorNet(nn.Module):
    """
    Global BiLSTM score encoder + causal infinite-order GRU finger-state decoder.
    """

    def __init__(
        self,
        in_dim: int,
        d_model: int = 160,
        n_layers: int = 2,
        dec_dim: int = 192,
        dropout: float = 0.35,
    ):
        super().__init__()
        self.in_dim = int(in_dim)
        self.d_model = int(d_model)
        self.repr_dim = int(d_model) * 2
        self.n_layers = int(n_layers)
        self.dec_dim = int(dec_dim)
        self.dropout = float(dropout)
        self.use_tta_default = True

        self.enc_lstm = nn.LSTM(
            self.in_dim,
            self.d_model,
            num_layers=self.n_layers,
            batch_first=True,
            bidirectional=True,
            dropout=(dropout if self.n_layers > 1 else 0.0),
        )
        self.prev1_emb = nn.Embedding(6, 24)
        self.prev2_emb = nn.Embedding(6, 16)
        dec_in_dim = self.repr_dim + 24 + 16 + AR_MOTOR_DIM
        self.dec_gru = nn.GRU(dec_in_dim, self.dec_dim, batch_first=True)
        self.head = nn.Sequential(
            nn.LayerNorm(self.dec_dim),
            nn.Dropout(dropout),
            nn.Linear(self.dec_dim, 5),
        )

    def encode(self, x: torch.Tensor, valid_mask: torch.Tensor | None = None) -> torch.Tensor:
        self.enc_lstm.flatten_parameters()
        h_in = x.float()
        if valid_mask is None or bool(valid_mask.all().item()):
            out, _ = self.enc_lstm(h_in)
            return out
        lengths = valid_mask.sum(dim=1).clamp_min(1).cpu()
        packed = nn.utils.rnn.pack_padded_sequence(h_in, lengths, batch_first=True, enforce_sorted=False)
        p_out, _ = self.enc_lstm(packed)
        out, _ = nn.utils.rnn.pad_packed_sequence(p_out, batch_first=True, total_length=x.shape[1])
        return out

    def forward(
        self,
        x: torch.Tensor,
        motor_x: torch.Tensor,
        prev1: torch.Tensor,
        prev2: torch.Tensor,
        valid_mask: torch.Tensor | None = None,
    ) -> torch.Tensor:
        h = self.encode(x, valid_mask)
        dec_in = torch.cat(
            [h, self.prev1_emb(prev1), self.prev2_emb(prev2), motor_x.float()],
            dim=-1,
        )
        self.dec_gru.flatten_parameters()
        if valid_mask is None or bool(valid_mask.all().item()):
            dec_out, _ = self.dec_gru(dec_in)
        else:
            lengths = valid_mask.sum(dim=1).clamp_min(1).cpu()
            packed = nn.utils.rnn.pack_padded_sequence(dec_in, lengths, batch_first=True, enforce_sorted=False)
            p_out, _ = self.dec_gru(packed)
            dec_out, _ = nn.utils.rnn.pad_packed_sequence(p_out, batch_first=True, total_length=x.shape[1])
        return self.head(dec_out)

    def step_decode(
        self,
        h_step: torch.Tensor,
        prev1: torch.Tensor,
        prev2: torch.Tensor,
        motor_step: torch.Tensor,
        hx: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        """Single autoregressive decoding step over B_beams parallel hypotheses."""
        dec_in = torch.cat(
            [h_step, self.prev1_emb(prev1), self.prev2_emb(prev2), motor_step.float()],
            dim=-1,
        ).unsqueeze(1)
        out, next_hx = self.dec_gru(dec_in, hx)
        logits = self.head(out.squeeze(1))
        return logits, next_hx


def _logsumexp_vec(a: np.ndarray) -> float:
    m = float(np.max(a))
    return m + float(np.log(np.sum(np.exp(a - m))))


@torch.no_grad()
def beam_search_ar_marginals(
    model: ArMotorNet,
    enc: dict,
    device: torch.device,
    beam_size: int = 8,
    anchors: np.ndarray | None = None,
    tta: bool = True,
    temperature: float = 1.0,
) -> tuple[np.ndarray, np.ndarray]:
    """
    Exact chord-monotonic autoregressive beam search over an ordered sequence `enc`.
    Returns `(marg_log_probs [N, 5], best_path [N] in 1..5)` in `enc` note order.
    """
    n = len(enc["x"])
    if n == 0:
        return np.zeros((0, 5), dtype=np.float32), np.zeros(0, dtype=np.int64)

    x_np = enc["x"][:, : model.in_dim]
    bs = 2 if tta else 1
    bx = torch.from_numpy(x_np).unsqueeze(0).expand(bs, -1, -1).clone().to(device)
    if tta:
        bx[1, :, 3] = -bx[1, :, 3]

    model.eval()
    h_t = model.encode(bx).float()
    h_seq = h_t[0] if not tta else 0.5 * (h_t[0] + h_t[1])  # (N, repr_dim)

    pos = enc["pos"].astype(np.float64)
    t_sec = enc["t_sec"].astype(np.float64)
    slice_ids = enc["slice_ids"].astype(np.int64)

    # Precompute exact slice bounds (rem_after & slice_len) so chord search never hits dead ends
    rem_after = np.zeros(n, dtype=np.int64)
    slice_len = np.zeros(n, dtype=np.int64)
    i = 0
    while i < n:
        j = i + 1
        while j < n and slice_ids[j] == slice_ids[i]:
            j += 1
        k_sl = j - i
        for u in range(i, j):
            slice_len[u] = k_sl
            rem_after[u] = j - 1 - u
        i = j

    inv_temp = 1.0 / max(1e-4, float(temperature))

    # Beam state vectors kept on CPU for zero-overhead small-batch indexing; GRU runs batched on device
    K = 1
    hx = torch.zeros((1, 1, model.dec_dim), dtype=torch.float32, device=device)
    prev1 = np.zeros(1, dtype=np.int64)
    prev2 = np.zeros(1, dtype=np.int64)
    used = np.zeros((1, 5), dtype=np.float32)
    last_pos = np.zeros((1, 5), dtype=np.float32)
    last_t = np.zeros((1, 5), dtype=np.float32)
    slice_used = np.zeros((1, 5), dtype=np.float32)
    cum_logp = np.zeros(1, dtype=np.float64)
    paths = np.zeros((1, n), dtype=np.int64)

    step_mix_probs = np.zeros((n, 5), dtype=np.float64)

    for t in range(n):
        same_sl = t > 0 and slice_ids[t] == slice_ids[t - 1]
        if not same_sl:
            slice_used.fill(0.0)

        motor_np = np.zeros((K, AR_MOTOR_DIM), dtype=np.float32)
        pt = pos[t]
        tt = t_sec[t]
        for f in range(5):
            u_col = used[:, f]
            base = f * 3
            motor_np[:, base + 0] = u_col
            motor_np[:, base + 1] = np.where(u_col > 0.5, np.clip((last_pos[:, f] - pt) / 14.0, -2.0, 2.0), 0.0)
            motor_np[:, base + 2] = np.where(u_col > 0.5, np.log1p(np.maximum(0.0, tt - last_t[:, f])), 0.0)
        motor_np[:, 15:20] = slice_used
        motor_np[:, 20] = 1.0 if same_sl else 0.0

        p1_t = torch.from_numpy(prev1).to(device)
        p2_t = torch.from_numpy(prev2).to(device)
        mot_t = torch.from_numpy(motor_np).to(device)
        h_rep = h_seq[t : t + 1].expand(K, -1)

        logits_t, next_hx = model.step_decode(h_rep, p1_t, p2_t, mot_t, hx)
        logits_np = (logits_t.float().cpu().numpy().astype(np.float64)) * inv_temp

        # Compute valid candidate mask per beam
        cand_mask = np.ones((K, 5), dtype=bool)
        anc = int(anchors[t]) if anchors is not None else 0
        if 1 <= anc <= 5:
            cand_mask[:, :] = False
            cand_mask[:, anc - 1] = True
        else:
            if same_sl:
                for b in range(K):
                    min_f = int(prev1[b])  # prev1 is 1..5, so allowed 0-based f >= min_f
                    row_m = np.arange(5) >= min_f
                    if 2 <= slice_len[t] <= 5:
                        max_idx = 4 - int(rem_after[t])
                        row_m = row_m & (np.arange(5) <= max_idx)
                    if row_m.any():
                        cand_mask[b] = row_m
                    else:
                        unused_m = slice_used[b] < 0.5
                        if unused_m.any():
                            cand_mask[b] = unused_m
            elif 2 <= slice_len[t] <= 5:
                max_idx = 4 - int(rem_after[t])
                cand_mask[:, :] = (np.arange(5) <= max_idx)[None, :]

        masked_logits = np.where(cand_mask, logits_np, -1e9)
        lse = np.array([_logsumexp_vec(masked_logits[b]) for b in range(K)])
        step_logp = masked_logits - lse[:, None]

        # Record beam-weighted step conditional marginal before pruning
        w_beam = np.exp(cum_logp - _logsumexp_vec(cum_logp))
        step_mix_probs[t] = (w_beam[:, None] * np.exp(step_logp)).sum(axis=0)

        # Expand and select top beam_size unique extensions
        cand_scores = cum_logp[:, None] + step_logp  # (K, 5)
        flat_scores = cand_scores.reshape(-1)
        valid_flat = np.flatnonzero(cand_mask.reshape(-1))
        if len(valid_flat) == 0:
            valid_flat = np.arange(K * 5)
        top_order = valid_flat[np.argsort(-flat_scores[valid_flat])[:beam_size]]

        new_k = len(top_order)
        parent_idx = top_order // 5
        chosen_f0 = top_order % 5

        hx = next_hx[:, torch.from_numpy(parent_idx).to(device), :].contiguous()
        prev2 = prev1[parent_idx].copy()
        prev1 = (chosen_f0 + 1).astype(np.int64)
        used = used[parent_idx].copy()
        last_pos = last_pos[parent_idx].copy()
        last_t = last_t[parent_idx].copy()
        slice_used = slice_used[parent_idx].copy()
        cum_logp = flat_scores[top_order].copy()
        paths = paths[parent_idx].copy()
        paths[:, t] = prev1

        b_rng = np.arange(new_k)
        used[b_rng, chosen_f0] = 1.0
        last_pos[b_rng, chosen_f0] = float(pt)
        last_t[b_rng, chosen_f0] = float(tt)
        slice_used[b_rng, chosen_f0] = 1.0
        K = new_k

    # Hypothesis posterior marginal smoothed with step-conditional mix
    best_b = int(np.argmax(cum_logp))
    best_path = paths[best_b].copy()
    w_end = np.exp(cum_logp - _logsumexp_vec(cum_logp))

    hyp_probs = np.zeros((n, 5), dtype=np.float64)
    for b in range(K):
        hyp_probs[np.arange(n), paths[b] - 1] += w_end[b]

    p_out = 0.70 * hyp_probs + 0.30 * step_mix_probs
    if anchors is not None:
        for t, a in enumerate(anchors):
            if 1 <= a <= 5:
                p_out[t] = 1e-5
                p_out[t, int(a) - 1] = 1.0
    p_out = np.maximum(1e-6, p_out)
    p_out /= p_out.sum(axis=1, keepdims=True)
    return np.log(p_out).astype(np.float32), best_path
