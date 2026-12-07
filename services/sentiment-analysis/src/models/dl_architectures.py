"""Arsitektur Deep Learning PyTorch untuk Pre-Event Macro & XAU/USD Forecasting.

Menyediakan 3 backbone sequence neural network yang seragam:
- ``lstm``        -> PyTorch_LSTM
- ``gru``         -> PyTorch_GRU
- ``transformer`` -> PyTorch_TemporalTransformer (positional embedding + self-attention pooling)

Dua model utama:
1. ``MacroSequenceNet``: meramal angka/kuantil event makro (NFP, CPI, Core PCE)
   atau probabilitas keputusan FOMC dari urutan historis + konteks pra-rilis.
2. ``XauEventResponseNet``: model multi-task untuk meramal arah (Bullish/Bearish),
   magnitudo pergerakan |pips|, dan rentang volatilitas XAU/USD saat rilis.
"""

from __future__ import annotations

from typing import Literal

import torch
import torch.nn as nn
import torch.nn.functional as F

BackboneType = Literal["lstm", "gru", "transformer"]

BACKBONE_DISPLAY_NAMES: dict[BackboneType, str] = {
    "lstm": "PyTorch_LSTM",
    "gru": "PyTorch_GRU",
    "transformer": "PyTorch_TemporalTransformer",
}


class SequenceEncoder(nn.Module):
    """Encoder deret waktu modular untuk LSTM, GRU, dan Temporal Transformer."""

    def __init__(
        self,
        backbone: BackboneType,
        input_dim: int,
        hidden_dim: int = 32,
        max_len: int = 32,
        dropout: float = 0.25,
    ) -> None:
        super().__init__()
        self.backbone = backbone
        self.hidden_dim = hidden_dim
        self.input_proj = nn.Sequential(
            nn.Linear(input_dim, hidden_dim),
            nn.LayerNorm(hidden_dim),
            nn.GELU(),
        )

        if backbone == "lstm":
            self.rnn = nn.LSTM(
                input_size=hidden_dim,
                hidden_size=hidden_dim,
                num_layers=1,
                batch_first=True,
            )
            self.fuse = nn.Sequential(
                nn.Linear(hidden_dim * 2, hidden_dim),
                nn.LayerNorm(hidden_dim),
                nn.GELU(),
                nn.Dropout(dropout),
            )
        elif backbone == "gru":
            self.rnn = nn.GRU(
                input_size=hidden_dim,
                hidden_size=hidden_dim,
                num_layers=1,
                batch_first=True,
            )
            self.fuse = nn.Sequential(
                nn.Linear(hidden_dim * 2, hidden_dim),
                nn.LayerNorm(hidden_dim),
                nn.GELU(),
                nn.Dropout(dropout),
            )
        elif backbone == "transformer":
            self.pos_emb = nn.Parameter(torch.randn(1, max_len, hidden_dim) * 0.02)
            enc_layer = nn.TransformerEncoderLayer(
                d_model=hidden_dim,
                nhead=4,
                dim_feedforward=hidden_dim * 2,
                dropout=dropout,
                activation="gelu",
                batch_first=True,
                norm_first=True,
            )
            self.encoder = nn.TransformerEncoder(
                enc_layer,
                num_layers=1,
                enable_nested_tensor=False,
            )
            self.attn_pool = nn.Linear(hidden_dim, 1)
            self.out_norm = nn.LayerNorm(hidden_dim)
        else:
            raise ValueError(f"Backbone tidak dikenal: {backbone}")

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        # x: [B, T, input_dim]
        h = self.input_proj(x)
        if self.backbone in ("lstm", "gru"):
            out, _ = self.rnn(h)
            last_step = out[:, -1, :]
            mean_pool = out.mean(dim=1)
            return self.fuse(torch.cat([last_step, mean_pool], dim=-1))

        seq_len = h.size(1)
        h = h + self.pos_emb[:, :seq_len, :]
        enc = self.encoder(h)
        weights = torch.softmax(self.attn_pool(enc), dim=1)
        pooled = torch.sum(weights * enc, dim=1)
        return self.out_norm(pooled)


class MacroSequenceNet(nn.Module):
    """DL Stage 1: Prediksi angka/kuantil event makro atau kelas FOMC pra-rilis."""

    def __init__(
        self,
        backbone: BackboneType,
        seq_dim: int,
        ctx_dim: int,
        out_dim: int,
        hidden_dim: int = 32,
        dropout: float = 0.25,
        is_quantile: bool = True,
    ) -> None:
        super().__init__()
        self.is_quantile = is_quantile
        self.seq_encoder = SequenceEncoder(
            backbone=backbone,
            input_dim=seq_dim,
            hidden_dim=hidden_dim,
            max_len=24,
            dropout=dropout,
        )
        self.ctx_norm = nn.LayerNorm(ctx_dim)
        self.head = nn.Sequential(
            nn.Linear(hidden_dim + ctx_dim, hidden_dim),
            nn.LayerNorm(hidden_dim),
            nn.GELU(),
            nn.Dropout(dropout),
            nn.Linear(hidden_dim, out_dim),
        )

    def forward(
        self,
        seq: torch.Tensor,
        ctx: torch.Tensor,
        anchor: torch.Tensor | None = None,
    ) -> torch.Tensor:
        z_seq = self.seq_encoder(seq)
        z_ctx = self.ctx_norm(ctx)
        delta = self.head(torch.cat([z_seq, z_ctx], dim=-1))
        if self.is_quantile and anchor is not None:
            return anchor.unsqueeze(-1) + delta
        return delta


class XauEventResponseNet(nn.Module):
    """DL Stage 2: Regresi multi-kuantil kontinu (Δbps P10..P90) + rentang volatilitas XAU/USD."""

    def __init__(
        self,
        backbone: BackboneType,
        mkt_seq_dim: int,
        ctx_dim: int,
        n_events: int = 4,
        hidden_dim: int = 32,
        dropout: float = 0.25,
    ) -> None:
        super().__init__()
        self.seq_encoder = SequenceEncoder(
            backbone=backbone,
            input_dim=mkt_seq_dim,
            hidden_dim=hidden_dim,
            max_len=32,
            dropout=dropout,
        )
        self.event_emb = nn.Embedding(n_events, 8)
        self.ctx_proj = nn.Sequential(
            nn.Linear(ctx_dim, hidden_dim),
            nn.LayerNorm(hidden_dim),
            nn.GELU(),
            nn.Dropout(dropout),
        )
        self.trunk = nn.Sequential(
            nn.Linear(hidden_dim + 8 + hidden_dim, hidden_dim),
            nn.LayerNorm(hidden_dim),
            nn.GELU(),
            nn.Dropout(dropout),
            nn.Linear(hidden_dim, hidden_dim),
            nn.GELU(),
        )
        self.delta_q_head = nn.Linear(hidden_dim, 5)
        self.range_head = nn.Linear(hidden_dim, 1)
        self.event_surprise_beta = nn.Embedding(n_events, 5)
        nn.init.zeros_(self.event_surprise_beta.weight)
        self.event_range_gamma = nn.Embedding(n_events, 1)
        nn.init.zeros_(self.event_range_gamma.weight)

    def forward(
        self,
        mkt_seq: torch.Tensor,
        ctx: torch.Tensor,
        event_ids: torch.Tensor,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        z_seq = self.seq_encoder(mkt_seq)
        z_ev = self.event_emb(event_ids)
        z_ctx = self.ctx_proj(ctx)
        h = self.trunk(torch.cat([z_seq, z_ev, z_ctx], dim=-1))
        surprise_z = ctx[:, 0:1]
        abs_surprise_z = ctx[:, 1]
        delta_q = self.delta_q_head(h) + self.event_surprise_beta(event_ids) * surprise_z
        log_range = F.softplus(
            self.range_head(h).squeeze(-1) + self.event_range_gamma(event_ids).squeeze(-1) * abs_surprise_z
        )
        return delta_q, log_range


def pinball_quantile_loss(
    preds: torch.Tensor,
    target: torch.Tensor,
    quantiles: tuple[float, ...] = (0.10, 0.25, 0.50, 0.75, 0.90),
    monotonic_weight: float = 0.2,
) -> torch.Tensor:
    """Loss kuantil gabungan + penalti halus agar P10 <= P25 <= P50 <= P75 <= P90."""
    losses = []
    for i, q in enumerate(quantiles):
        err = target - preds[:, i]
        losses.append(torch.maximum(q * err, (q - 1.0) * err).mean())
    pb = torch.stack(losses).mean()
    if preds.size(1) > 1:
        cross = torch.relu(preds[:, :-1] - preds[:, 1:]).mean()
        return pb + monotonic_weight * cross
    return pb


def compute_context_saliency(
    model: MacroSequenceNet,
    seq_t: torch.Tensor,
    ctx_t: torch.Tensor,
    anchor_t: torch.Tensor,
    is_fomc: bool = False,
) -> list[float]:
    """Hitung kontribusi gradien fitur konteks pra-rilis (Input x Gradient) secara transparan."""
    model.eval()
    ctx_in = ctx_t.clone().detach().requires_grad_(True)
    out = model(seq_t, ctx_in, anchor_t)
    if is_fomc:
        # Gradien Hike - Cut sebagai skor hawkish vs dovish
        scalar = (out[0, 2] - out[0, 0]) if out.size(1) >= 3 else out[0].sum()
    else:
        # Gradien median P50 (indeks 2)
        scalar = out[0, 2]
    model.zero_grad(set_to_none=True)
    scalar.backward()
    grad = ctx_in.grad.detach()[0] if ctx_in.grad is not None else torch.zeros_like(ctx_in[0])
    contrib = (grad * ctx_t[0]).detach().cpu().numpy().tolist()
    return [float(x) for x in contrib]
