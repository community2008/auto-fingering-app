"""Family D: Pure Gated Dilated WaveNet/TCN + Interleaved Slice Attention + Unified 25-dim CRF."""

from __future__ import annotations

import torch
from torch import nn

from .bilstm_chord_crf import SliceAndLocalAttention
from .heads import DropPath, LockedDropout, UnifiedCRFHeads


class GatedWaveNetBlock(nn.Module):
    """Non-recurrent gated dilated 1D convolution block (tanh * sigmoid + 1x1 residual)."""

    def __init__(
        self,
        d_model: int,
        kernel_size: int = 5,
        dilation: int = 1,
        dropout: float = 0.25,
        drop_path: float = 0.08,
        use_locked_dropout: bool = False,
    ):
        super().__init__()
        padding = ((kernel_size - 1) // 2) * dilation
        self.norm = nn.LayerNorm(d_model)
        self.conv = nn.Conv1d(
            d_model,
            d_model * 2,
            kernel_size=kernel_size,
            padding=padding,
            dilation=dilation,
        )
        self.drop = LockedDropout(dropout) if use_locked_dropout else nn.Dropout(dropout)
        self.proj = nn.Linear(d_model, d_model)
        self.drop_path = DropPath(drop_path)

    def forward(self, x: torch.Tensor, valid_mask: torch.Tensor) -> torch.Tensor:
        z = self.norm(x) * valid_mask.unsqueeze(-1).to(x.dtype)
        c = self.conv(z.transpose(1, 2)).transpose(1, 2)
        a, b = c.chunk(2, dim=-1)
        g = torch.tanh(a) * torch.sigmoid(b)
        out = self.proj(self.drop(g))
        return x + self.drop_path(out)


class WaveNetSliceCRF(nn.Module):
    def __init__(
        self,
        in_dim: int,
        d_model: int = 144,
        n_layers: int = 8,
        n_heads: int = 4,
        dropout: float = 0.28,
        drop_path: float = 0.08,
        local_window: int = 16,
        crf_order: int = 1,
        use_top_attn: bool = False,
    ):
        super().__init__()
        self.d_model = d_model
        self.repr_dim = d_model
        self.use_top_attn = bool(use_top_attn)
        self.crf_order = int(crf_order)
        drop_cls = LockedDropout if self.use_top_attn else nn.Dropout
        self.in_proj = nn.Sequential(
            nn.Linear(in_dim, d_model),
            nn.LayerNorm(d_model),
            nn.GELU(),
            drop_cls(min(0.20, dropout * 0.6)),
        )
        cycle = (1, 2, 4, 8, 16) if self.use_top_attn else (1, 2, 4, 8)
        dilations = [cycle[i % len(cycle)] for i in range(n_layers)]
        dp_rates = [drop_path * i / max(1, n_layers - 1) for i in range(n_layers)]
        self.blocks = nn.ModuleList(
            [
                GatedWaveNetBlock(
                    d_model,
                    kernel_size=5,
                    dilation=dilations[i],
                    dropout=dropout,
                    drop_path=dp_rates[i],
                    use_locked_dropout=self.use_top_attn,
                )
                for i in range(n_layers)
            ]
        )
        mid = max(0, n_layers // 2 - 1)
        self.mid_idx = mid
        if self.use_top_attn:
            self.mid_attn_norm = nn.LayerNorm(d_model)
            self.mid_attn = SliceAndLocalAttention(d_model, n_heads=n_heads, window=local_window, dropout=dropout * 0.7)
            self.top_attn_norm = nn.LayerNorm(d_model)
            self.top_attn = SliceAndLocalAttention(d_model, n_heads=n_heads, window=local_window, dropout=dropout * 0.7)
            self.attn_dp = DropPath(drop_path)
        else:
            self.mid_attn_norm = None
            self.mid_attn = None
            self.top_attn_norm = None
            self.top_attn = None
            self.attn_dp = None
        self.heads = UnifiedCRFHeads(
            d_model,
            dropout=dropout,
            crf_order=self.crf_order,
            use_locked_dropout=self.use_top_attn,
        )

    def encode(
        self,
        x: torch.Tensor,
        pos: torch.Tensor,
        slice_ids: torch.Tensor,
        valid_mask: torch.Tensor,
    ) -> torch.Tensor:
        h = self.in_proj(x)
        for i, blk in enumerate(self.blocks):
            h = blk(h, valid_mask)
            if self.use_top_attn and i == self.mid_idx and self.mid_attn is not None:
                h = h + self.attn_dp(self.mid_attn(self.mid_attn_norm(h), pos, slice_ids, valid_mask))
        if self.use_top_attn and self.top_attn is not None:
            h = h + self.attn_dp(self.top_attn(self.top_attn_norm(h), pos, slice_ids, valid_mask))
        return h

    def forward(
        self,
        x: torch.Tensor,
        pos: torch.Tensor,
        midis: torch.Tensor,
        t_sec: torch.Tensor,
        slice_ids: torch.Tensor,
        valid_mask: torch.Tensor,
        dur_sec: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        h = self.encode(x, pos, slice_ids, valid_mask)
        crf_logits = self.heads.forward_crf(h)
        return h, crf_logits
