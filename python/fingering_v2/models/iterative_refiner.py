"""Family E: Motor-State Iterative Refinement Network (higher-order finger history refinement)."""

from __future__ import annotations

import numpy as np
import torch
from torch import nn

from .bigru_conv_crf import BiGRUConvBlock
from .heads import UnifiedCRFHeads

MOTOR_STATE_DIM = 35  # q[t](5) + q[t-1](5) + q[t-2](5) + q[t+1](5) + 5*3 finger recency(15)


def compute_motor_state_features(
    probs: np.ndarray,
    pos: np.ndarray,
    t_sec: np.ndarray,
    slice_ids: np.ndarray,
) -> np.ndarray:
    """
    Compute 35-dim explicit motor-state features from Stage-1 finger probabilities (N, 5):
      - 0..4   : q[t]
      - 5..9   : q[t-1]
      - 10..14 : q[t-2]
      - 15..19 : q[t+1]
      - 20..34 : for each finger f=0..4: expected [has_used, (last_pos_f - pos[t])/14, log1p(t_sec[t] - last_t_f)]
    """
    n = len(probs)
    out = np.zeros((n, MOTOR_STATE_DIM), dtype=np.float32)
    if n == 0:
        return out
    out[:, 0:5] = probs
    if n > 1:
        out[1:, 5:10] = probs[:-1]
        out[:-1, 15:20] = probs[1:]
    if n > 2:
        out[2:, 10:15] = probs[:-2]

    used = np.zeros(5, dtype=np.float32)
    last_pos_num = np.zeros(5, dtype=np.float32)
    last_t_num = np.zeros(5, dtype=np.float32)

    i = 0
    while i < n:
        j = i + 1
        while j < n and slice_ids[j] == slice_ids[i]:
            j += 1
        for t in range(i, j):
            safe_u = np.maximum(used, 1e-4)
            mean_pos = np.where(used > 1e-3, last_pos_num / safe_u, pos[t])
            mean_t = np.where(used > 1e-3, last_t_num / safe_u, t_sec[t])
            for f in range(5):
                base = 20 + f * 3
                out[t, base + 0] = min(1.0, float(used[f]))
                out[t, base + 1] = float(np.clip((mean_pos[f] - pos[t]) / 14.0, -2.0, 2.0)) if used[f] > 1e-3 else 0.0
                out[t, base + 2] = float(np.log1p(max(0.0, t_sec[t] - mean_t[f]))) if used[f] > 1e-3 else 0.0
        for t in range(i, j):
            p = probs[t]
            used = used * (1.0 - p) + p
            last_pos_num = last_pos_num * (1.0 - p) + p * pos[t]
            last_t_num = last_t_num * (1.0 - p) + p * t_sec[t]
        i = j
    return out


class IterativeMotorRefiner(nn.Module):
    """
    Lightweight residual BiGRU + Multi-Scale Conv over (F_DIM + MOTOR_STATE_DIM)
    with zero-initialized 25-dim CRF residual head so Stage-2/3 starts at exact identity.
    """

    def __init__(
        self,
        in_dim: int,
        d_model: int = 160,
        n_layers: int = 2,
        n_heads: int = 4,
        dropout: float = 0.30,
        drop_path: float = 0.10,
        local_window: int = 32,
        crf_order: int = 1,
        use_top_attn: bool = False,
    ):
        super().__init__()
        self.d_model = d_model
        self.repr_dim = d_model
        self.crf_order = int(crf_order)
        self.use_top_attn = bool(use_top_attn)
        self.in_proj = nn.Sequential(
            nn.Linear(in_dim + MOTOR_STATE_DIM, d_model),
            nn.LayerNorm(d_model),
            nn.GELU(),
            nn.Dropout(dropout * 0.6),
        )
        dp_rates = [drop_path * i / max(1, n_layers - 1) for i in range(n_layers)]
        self.blocks = nn.ModuleList(
            [
                BiGRUConvBlock(
                    d_model,
                    dropout=dropout,
                    drop_path=dp_rates[i],
                    use_locked_dropout=self.use_top_attn,
                )
                for i in range(n_layers)
            ]
        )
        self.heads = UnifiedCRFHeads(
            d_model,
            dropout=dropout,
            crf_order=self.crf_order,
            use_locked_dropout=self.use_top_attn,
        )
        nn.init.zeros_(self.heads.crf[-1].weight)
        nn.init.zeros_(self.heads.crf[-1].bias)
        nn.init.zeros_(self.heads.pair[-1].weight)
        nn.init.zeros_(self.heads.pair[-1].bias)

    def forward(
        self,
        x: torch.Tensor,
        motor_x: torch.Tensor,
        pos: torch.Tensor,
        midis: torch.Tensor,
        t_sec: torch.Tensor,
        slice_ids: torch.Tensor,
        valid_mask: torch.Tensor,
        dur_sec: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        h = self.in_proj(torch.cat([x, motor_x], dim=-1))
        all_valid = bool(valid_mask.all().item())
        lengths = None if all_valid else valid_mask.sum(dim=1).clamp_min(1).cpu()
        for blk in self.blocks:
            h = blk(h, valid_mask, lengths=lengths, all_valid=all_valid)
        crf_res = self.heads.forward_crf(h)
        return h, crf_res
