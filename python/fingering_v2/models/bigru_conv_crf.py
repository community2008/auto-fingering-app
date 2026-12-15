"""Family B: Residual BiGRU + Multi-Scale Dilated Separable Conv + Top-Layer Attention + Unified 25-dim CRF."""

from __future__ import annotations

import torch
from torch import nn
from torch.nn import functional as F

from .bilstm_chord_crf import SliceAndLocalAttention
from .heads import DropPath, LockedDropout, UnifiedCRFHeads


class MultiScaleDilatedConv(nn.Module):
    """Parallel dilated depthwise separable convolutions capturing 3/5/7-note phrase patterns."""

    def __init__(self, d_model: int, dropout: float = 0.30, use_locked_dropout: bool = False):
        super().__init__()
        self.branches = nn.ModuleList(
            [
                nn.Conv1d(
                    d_model,
                    d_model,
                    kernel_size=k,
                    padding=((k - 1) // 2) * d,
                    dilation=d,
                    groups=d_model,
                )
                for k, d in ((3, 1), (5, 2), (7, 4))
            ]
        )
        self.mix = nn.Conv1d(d_model, d_model, kernel_size=1)
        self.norm = nn.GroupNorm(1, d_model)
        self.drop = LockedDropout(dropout) if use_locked_dropout else nn.Dropout(dropout)

    def forward(self, x: torch.Tensor, valid_mask: torch.Tensor) -> torch.Tensor:
        z = (x * valid_mask.unsqueeze(-1).to(x.dtype)).transpose(1, 2)
        s = sum(branch(z) for branch in self.branches) / float(len(self.branches))
        out = self.mix(F.silu(self.norm(s))).transpose(1, 2)
        return self.drop(out)


class BiGRUConvBlock(nn.Module):
    def __init__(
        self,
        d_model: int,
        dropout: float = 0.30,
        drop_path: float = 0.10,
        use_locked_dropout: bool = False,
    ):
        super().__init__()
        self.norm1 = nn.LayerNorm(d_model)
        self.gru = nn.GRU(d_model, d_model // 2, batch_first=True, bidirectional=True)
        self.drop1 = LockedDropout(dropout) if use_locked_dropout else nn.Dropout(dropout)

        self.norm_conv = nn.LayerNorm(d_model)
        self.conv = MultiScaleDilatedConv(d_model, dropout=dropout, use_locked_dropout=use_locked_dropout)
        self.drop_path = DropPath(drop_path)

    def forward(
        self,
        x: torch.Tensor,
        valid_mask: torch.Tensor,
        lengths: torch.Tensor | None = None,
        all_valid: bool = False,
    ) -> torch.Tensor:
        h_in = self.norm1(x).float()
        self.gru.flatten_parameters()
        if all_valid:
            gru_out, _ = self.gru(h_in)
        else:
            if lengths is None:
                lengths = valid_mask.sum(dim=1).clamp_min(1).cpu()
            packed = nn.utils.rnn.pack_padded_sequence(
                h_in, lengths, batch_first=True, enforce_sorted=False
            )
            packed_out, _ = self.gru(packed)
            gru_out, _ = nn.utils.rnn.pad_packed_sequence(
                packed_out, batch_first=True, total_length=x.shape[1]
            )
        x = x + self.drop_path(self.drop1(gru_out.to(x.dtype)))
        x = x + self.drop_path(self.conv(self.norm_conv(x), valid_mask))
        return x


class BiGRUConvCRF(nn.Module):
    def __init__(
        self,
        in_dim: int,
        d_model: int = 160,
        n_layers: int = 2,
        n_heads: int = 8,
        dropout: float = 0.35,
        drop_path: float = 0.08,
        local_window: int = 32,
        crf_order: int = 1,
        use_top_attn: bool = False,
    ):
        super().__init__()
        self.d_model = d_model
        self.repr_dim = d_model
        self.use_top_attn = bool(use_top_attn)
        self.crf_order = int(crf_order)
        drop_in = LockedDropout(min(0.20, dropout * 0.6)) if self.use_top_attn else nn.Dropout(min(0.20, dropout * 0.6))
        self.in_proj = nn.Sequential(
            nn.Linear(in_dim, d_model),
            nn.LayerNorm(d_model),
            nn.GELU(),
            drop_in,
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
        if self.use_top_attn:
            self.top_norm = nn.LayerNorm(d_model)
            self.top_attn = SliceAndLocalAttention(d_model, n_heads=n_heads, window=local_window, dropout=dropout * 0.7)
            self.top_drop = DropPath(drop_path)
        else:
            self.top_norm = None
            self.top_attn = None
            self.top_drop = None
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
        all_valid = bool(valid_mask.all().item())
        lengths = None if all_valid else valid_mask.sum(dim=1).clamp_min(1).cpu()
        for blk in self.blocks:
            h = blk(h, valid_mask, lengths=lengths, all_valid=all_valid)
        if self.use_top_attn and self.top_attn is not None:
            h = h + self.top_drop(self.top_attn(self.top_norm(h), pos, slice_ids, valid_mask))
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
