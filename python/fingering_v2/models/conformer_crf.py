"""Family C: Local RoPE Conformer with Pitch/Time Relative Bias + Unified 25-dim CRF."""

from __future__ import annotations

import math

import torch
from torch import nn
from torch.nn import functional as F

from .heads import DropPath, LockedDropout, UnifiedCRFHeads


def _rotate_half(x: torch.Tensor) -> torch.Tensor:
    x1, x2 = x.chunk(2, dim=-1)
    return torch.cat((-x2, x1), dim=-1)


def _apply_rope(q: torch.Tensor, k: torch.Tensor, cos: torch.Tensor, sin: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
    return q * cos + _rotate_half(q) * sin, k * cos + _rotate_half(k) * sin


def compute_rel_attn_input(
    pos: torch.Tensor,
    t_sec: torch.Tensor,
    slice_ids: torch.Tensor,
    dtype: torch.dtype,
) -> torch.Tensor:
    dp = (pos[:, None, :] - pos[:, :, None]) / 14.0
    dt = t_sec[:, None, :] - t_sec[:, :, None]
    dt_feat = torch.sign(dt) * torch.log1p(dt.abs())
    same_sl = (slice_ids[:, None, :] == slice_ids[:, :, None]).to(dtype)
    return torch.stack([dp, dp.abs(), dt_feat, same_sl], dim=-1).to(dtype)


class RoPERelBiasAttention(nn.Module):
    """Multi-head attention with 1D RoPE, local phrase windowing, and continuous interval/time bias."""

    def __init__(self, d_model: int, n_heads: int, dropout: float = 0.25, local_window: int = 48):
        super().__init__()
        assert d_model % n_heads == 0
        self.n_heads = n_heads
        self.head_dim = d_model // n_heads
        self.local_window = int(local_window)
        self.qkv = nn.Linear(d_model, d_model * 3, bias=False)
        self.out = nn.Linear(d_model, d_model)
        self.drop = nn.Dropout(dropout)

        self.rel_bias = nn.Sequential(
            nn.Linear(4, n_heads * 2),
            nn.SiLU(),
            nn.Linear(n_heads * 2, n_heads),
        )
        inv_freq = 1.0 / (10000.0 ** (torch.arange(0, self.head_dim, 2).float() / self.head_dim))
        self.register_buffer("inv_freq", inv_freq, persistent=False)

    def forward(
        self,
        x: torch.Tensor,
        pos: torch.Tensor,
        t_sec: torch.Tensor,
        slice_ids: torch.Tensor,
        valid_mask: torch.Tensor,
        rel_in: torch.Tensor | None = None,
    ) -> torch.Tensor:
        B, T, D = x.shape
        qkv = self.qkv(x).view(B, T, 3, self.n_heads, self.head_dim).permute(2, 0, 3, 1, 4)
        q, k, v = qkv[0], qkv[1], qkv[2]

        idx = torch.arange(T, device=x.device, dtype=self.inv_freq.dtype)
        freqs = torch.einsum("t,d->td", idx, self.inv_freq)
        emb = torch.cat([freqs, freqs], dim=-1)
        cos = emb.cos().to(x.dtype)[None, None, :, :]
        sin = emb.sin().to(x.dtype)[None, None, :, :]
        q, k = _apply_rope(q, k, cos, sin)

        if rel_in is None:
            rel_in = compute_rel_attn_input(pos, t_sec, slice_ids, x.dtype)
        bias = self.rel_bias(rel_in.to(x.dtype)).permute(0, 3, 1, 2)

        if self.local_window > 0:
            pos_idx = torch.arange(T, device=x.device)
            local = (pos_idx[None, :] - pos_idx[:, None]).abs() <= self.local_window
            same_sl = slice_ids[:, None, :] == slice_ids[:, :, None]
            allow = (local.unsqueeze(0) | same_sl) & valid_mask[:, None, :]
            attn_mask = ~allow.unsqueeze(1)
        else:
            attn_mask = ~valid_mask[:, None, None, :]

        scores = torch.matmul(q, k.transpose(-2, -1)) / math.sqrt(self.head_dim) + bias
        scores = scores.masked_fill(attn_mask, -1e4)
        probs = self.drop(F.softmax(scores.float(), dim=-1).to(x.dtype))
        out = torch.matmul(probs, v).transpose(1, 2).contiguous().view(B, T, D)
        return self.out(out)


class ConformerBlock(nn.Module):
    def __init__(
        self,
        d_model: int,
        n_heads: int,
        kernel_size: int = 9,
        dropout: float = 0.25,
        ffn_mult: int = 2,
        drop_path: float = 0.10,
        local_window: int = 48,
        use_locked_dropout: bool = False,
    ):
        super().__init__()
        drop_cls = LockedDropout if use_locked_dropout else nn.Dropout
        self.norm1 = nn.LayerNorm(d_model)
        self.ffn1 = nn.Sequential(
            nn.Linear(d_model, d_model * ffn_mult),
            nn.SiLU(),
            nn.Dropout(dropout),
            nn.Linear(d_model * ffn_mult, d_model),
            drop_cls(dropout),
        )
        self.norm_attn = nn.LayerNorm(d_model)
        self.attn = RoPERelBiasAttention(d_model, n_heads, dropout=dropout, local_window=local_window)

        self.norm_conv = nn.LayerNorm(d_model)
        self.conv_pw1 = nn.Linear(d_model, d_model * 2)
        self.conv_dw = nn.Conv1d(
            d_model,
            d_model,
            kernel_size=kernel_size,
            padding=kernel_size // 2,
            groups=d_model,
        )
        self.conv_norm = nn.GroupNorm(1, d_model)
        self.conv_pw2 = nn.Linear(d_model, d_model)
        self.conv_drop = drop_cls(dropout)

        self.norm2 = nn.LayerNorm(d_model)
        self.ffn2 = nn.Sequential(
            nn.Linear(d_model, d_model * ffn_mult),
            nn.SiLU(),
            nn.Dropout(dropout),
            nn.Linear(d_model * ffn_mult, d_model),
            drop_cls(dropout),
        )
        self.drop_path = DropPath(drop_path)
        self.final_norm = nn.LayerNorm(d_model)

    def forward(
        self,
        x: torch.Tensor,
        pos: torch.Tensor,
        t_sec: torch.Tensor,
        slice_ids: torch.Tensor,
        valid_mask: torch.Tensor,
        rel_in: torch.Tensor | None = None,
    ) -> torch.Tensor:
        x = x + self.drop_path(0.5 * self.ffn1(self.norm1(x)))
        x = x + self.drop_path(self.attn(self.norm_attn(x), pos, t_sec, slice_ids, valid_mask, rel_in=rel_in))

        c = self.conv_pw1(self.norm_conv(x))
        a, b = c.chunk(2, dim=-1)
        c = (a * torch.sigmoid(b)) * valid_mask.unsqueeze(-1).to(x.dtype)
        c = self.conv_dw(c.transpose(1, 2))
        c = F.silu(self.conv_norm(c)).transpose(1, 2)
        c = self.conv_drop(self.conv_pw2(c))
        x = x + self.drop_path(c)

        x = x + self.drop_path(0.5 * self.ffn2(self.norm2(x)))
        return self.final_norm(x)


class ConformerCRF(nn.Module):
    def __init__(
        self,
        in_dim: int,
        d_model: int = 128,
        n_layers: int = 3,
        n_heads: int = 4,
        dropout: float = 0.28,
        drop_path: float = 0.08,
        local_window: int = 48,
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
        dp_rates = [drop_path * i / max(1, n_layers - 1) for i in range(n_layers)]
        self.blocks = nn.ModuleList(
            [
                ConformerBlock(
                    d_model,
                    n_heads,
                    kernel_size=9,
                    dropout=dropout,
                    ffn_mult=2,
                    drop_path=dp_rates[i],
                    local_window=local_window,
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

    def encode(
        self,
        x: torch.Tensor,
        pos: torch.Tensor,
        t_sec: torch.Tensor,
        slice_ids: torch.Tensor,
        valid_mask: torch.Tensor,
    ) -> torch.Tensor:
        h = self.in_proj(x)
        rel_in = compute_rel_attn_input(pos, t_sec, slice_ids, h.dtype)
        for blk in self.blocks:
            h = blk(h, pos, t_sec, slice_ids, valid_mask, rel_in=rel_in)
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
        h = self.encode(x, pos, t_sec, slice_ids, valid_mask)
        crf_logits = self.heads.forward_crf(h)
        return h, crf_logits
