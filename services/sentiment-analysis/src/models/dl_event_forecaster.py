"""Stage 1 & Stage 2 Deep Learning Pre-Event Forecaster (PyTorch LSTM / GRU / Temporal Transformer).

Membandingkan 3 arsitektur Deep Learning secara kronologis (Expanding-Window Walk-Forward CV):
1. PyTorch_LSTM
2. PyTorch_GRU
3. PyTorch_TemporalTransformer

Model 1 (``MacroSequenceNet``): memprediksi angka/kuantil NFP, CPI, Core PCE & keputusan FOMC
SEBELUM rilis dari 12 urutan historis + konteks Point-in-Time.
Model 2 (``XauEventResponseNet``): memprediksi probabilitas arah (Bullish/Bearish), magnitudo |pips|,
dan rentang volatilitas XAU/USD saat rilis dari 15 hari urutan pasar harian + embedding event + hasil Model 1.
"""

from __future__ import annotations

import json
import math
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import torch
import torch.nn as nn
import torch.nn.functional as F
from scipy.stats import binomtest, spearmanr

from src.models.dl_architectures import (
    BACKBONE_DISPLAY_NAMES,
    BackboneType,
    MacroSequenceNet,
    XauEventResponseNet,
    compute_context_saliency,
    pinball_quantile_loss,
)
from src.models.forecast_archive import (
    DEFAULT_ARCHIVE_DIR,
    build_scoreboard_from_archive,
    sync_forecast_archive,
)
from src.process.event_panel import (
    EVENT_CODE_META,
    build_daily_market_macro_frame,
    build_event_panel,
    build_macro_sequences,
    build_xau_market_sequences,
)

DEFAULT_DL_MACRO_CKPT = "models/dl_macro_forecaster.pt"
DEFAULT_DL_XAU_CKPT = "models/dl_xau_response.pt"
DEFAULT_FORECASTS_PATH = "data/processed/upcoming_event_forecasts.json"
DEFAULT_EVAL_PATH = "reports/event_forecast_eval.json"
DEFAULT_SCOREBOARD_PATH = "data/processed/event_forecast_scoreboard.json"

BACKBONES: tuple[BackboneType, ...] = ("lstm", "gru", "transformer")
QUANTILES = (0.10, 0.25, 0.50, 0.75, 0.90)
FOMC_CLASSES = ("cut", "hold", "hike")
EVENT_TO_ID = {"nfp": 0, "cpi": 1, "pce": 2, "fomc": 3}
CV_SEEDS: tuple[int, ...] = (42,)
PROD_SEEDS: tuple[int, ...] = (42, 102, 202)

FOMC_HIDDEN_DIM = 12
FOMC_DROPOUT = 0.45
FOMC_WEIGHT_DECAY = 1.2e-1
FOMC_LABEL_SMOOTHING = 0.14
FOMC_LR = 2.0e-3
FOMC_PATIENCE = 10

XAU_CTX_COLS = [
    "surprise_z",
    "abs_surprise_z",
    "uncert_norm",
    "us10y_level",
    "us10y_delta_20d",
    "dxy_delta_20d",
    "oil_delta_20d",
    "xau_ret_5d",
    "xau_ret_20d",
    "xau_vol_5d",
    "xau_rsi14_norm",
    "xau_atr14_pct",
    "pre_news_sentiment_7d",
]

HYBRID_RANGE_LGBM_WEIGHT = 0.30


def _build_xau_range_lgbm_matrix(
    df: pd.DataFrame,
    ev_ids: np.ndarray,
    z_override: float | None = None,
    uncert_override: float | None = None,
) -> np.ndarray:
    """Bangun matriks fitur tabular Point-in-Time [N, 23] untuk model LightGBM Range Stage 2."""
    if z_override is not None:
        z = np.full(len(df), float(np.clip(z_override, -4.0, 4.0)), dtype=float)
    else:
        z = np.clip(df["hist_surprise_z"].fillna(0.0).to_numpy(dtype=float), -4.0, 4.0)

    if uncert_override is not None:
        uncert = np.full(len(df), float(np.clip(uncert_override, 0.2, 5.0)), dtype=float)
    else:
        uncert = np.where(df["roll_std_12"].notna() & (df["roll_std_12"] > 0), 1.0, 0.5)

    def _col(name: str, default: float = np.nan) -> np.ndarray:
        if name in df.columns:
            return df[name].to_numpy(dtype=float)
        return np.full(len(df), default, dtype=float)

    cols = [
        z,
        np.abs(z),
        uncert,
        _col("us10y_level"),
        _col("us10y_delta_5d"),
        _col("us10y_delta_20d"),
        _col("us2y_delta_5d"),
        _col("us2y_delta_20d"),
        _col("yield_curve_2s10s"),
        _col("us2y_minus_fed_rate"),
        _col("dxy_delta_5d"),
        _col("dxy_delta_20d"),
        _col("oil_delta_20d"),
        _col("xau_ret_5d"),
        _col("xau_ret_20d"),
        _col("xau_vol_5d"),
        _col("xau_ma20_dist"),
        _col("xau_rsi14_norm"),
        _col("xau_atr14_pct"),
        np.nan_to_num(_col("pre_news_sentiment_7d", 0.0), nan=0.0),
        np.nan_to_num(_col("pre_news_count_7d", 0.0), nan=0.0),
        _col("fedfunds_implied_delta_bps"),
        ev_ids.astype(float),
    ]
    return np.column_stack(cols).astype(np.float32)


def _train_lgbm_range_model(X_tr: np.ndarray, y_range_bps_tr: np.ndarray) -> str | None:
    """Latih LightGBM dangkal ter-regularisasi untuk log1p(range_bps); kembalikan string model."""
    if len(X_tr) < 35:
        return None
    try:
        from lightgbm import LGBMRegressor
    except ImportError:
        return None

    y_log = np.log1p(np.maximum(y_range_bps_tr, 0.0))
    model = LGBMRegressor(
        max_depth=2,
        num_leaves=4,
        min_child_samples=15,
        reg_lambda=5.0,
        subsample=0.8,
        colsample_bytree=0.8,
        learning_rate=0.04,
        n_estimators=90,
        random_state=42,
        verbose=-1,
    )
    model.fit(X_tr, y_log)
    return str(model.booster_.model_to_string())


def _predict_lgbm_range_bps(model_str: str | None, X: np.ndarray) -> np.ndarray | None:
    """Prediksi rentang volatilitas (dalam bps) dari LightGBM model string."""
    if not model_str:
        return None
    try:
        import lightgbm as lgb
    except ImportError:
        return None

    booster = lgb.Booster(model_str=model_str)
    preds = booster.predict(X)
    return np.expm1(np.clip(np.asarray(preds, dtype=float), 0.0, 7.5))


def _set_deterministic(seed: int = 42) -> None:
    np.random.seed(seed)
    torch.manual_seed(seed)
    # Matriks kecil [B=32, H=32] jauh lebih cepat dengan 1 thread tanpa barrier overhead
    torch.set_num_threads(1)


def _iter_minibatches(n: int, batch_size: int):
    perm = torch.randperm(n)
    for start in range(0, n, batch_size):
        yield perm[start : start + batch_size]


def _now_utc_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _safe_float(v: Any, default: float = 0.0) -> float:
    try:
        f = float(v)
        return f if math.isfinite(f) else default
    except (TypeError, ValueError):
        return default


def _robust_center_and_scale(arr: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Hitung median dan skala robust (IQR/1.349 -> MAD -> std) agar tahan outlier ekstrem."""
    med = np.nanmedian(arr, axis=0)
    med = np.where(np.isfinite(med), med, 0.0)
    imp = np.where(np.isfinite(arr), arr, med)
    iqr_scale = (np.percentile(imp, 75, axis=0) - np.percentile(imp, 25, axis=0)) / 1.349
    mad_scale = np.median(np.abs(imp - med), axis=0) * 1.4826
    std_scale = np.std(imp, axis=0)
    scale = np.where(
        iqr_scale > 1e-6,
        iqr_scale,
        np.where(mad_scale > 1e-6, mad_scale, np.where(std_scale > 1e-6, std_scale, 1.0)),
    )
    return med, med, scale


def _fit_transform_seq_ctx(
    X_seq_tr: np.ndarray,
    X_ctx_tr: np.ndarray,
    *others: tuple[np.ndarray, np.ndarray],
    keep_raw_ctx_indices: tuple[int, ...] = (),
) -> tuple[dict[str, np.ndarray], list[tuple[np.ndarray, np.ndarray]]]:
    """Fit median imputer & robust scaler STRICTLY pada train fold (anti-leakage)."""
    seq_flat = X_seq_tr.reshape(-1, X_seq_tr.shape[-1])
    seq_med, seq_mean, seq_std = _robust_center_and_scale(seq_flat)
    ctx_med, ctx_mean, ctx_std = _robust_center_and_scale(X_ctx_tr)

    for idx in keep_raw_ctx_indices:
        if 0 <= idx < len(ctx_med):
            ctx_med[idx] = 0.0
            ctx_mean[idx] = 0.0
            ctx_std[idx] = 1.0

    def _apply(seq_a: np.ndarray, ctx_a: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        s = np.where(np.isfinite(seq_a), seq_a, seq_med)
        s = np.clip((s - seq_mean) / seq_std, -6.0, 6.0).astype(np.float32)
        c = np.where(np.isfinite(ctx_a), ctx_a, ctx_med)
        c = np.clip((c - ctx_mean) / ctx_std, -6.0, 6.0).astype(np.float32)
        return s, c

    scaler_state = {
        "seq_med": seq_med.astype(np.float32),
        "seq_mean": seq_mean.astype(np.float32),
        "seq_std": seq_std.astype(np.float32),
        "ctx_med": ctx_med.astype(np.float32),
        "ctx_mean": ctx_mean.astype(np.float32),
        "ctx_std": ctx_std.astype(np.float32),
    }
    transformed = [_apply(X_seq_tr, X_ctx_tr)] + [_apply(s, c) for s, c in others]
    return scaler_state, transformed


def _apply_seq_ctx_scaler(
    scaler: dict[str, np.ndarray],
    seq_a: np.ndarray,
    ctx_a: np.ndarray,
) -> tuple[np.ndarray, np.ndarray]:
    s = np.where(np.isfinite(seq_a), seq_a, scaler["seq_med"])
    s = np.clip((s - scaler["seq_mean"]) / scaler["seq_std"], -6.0, 6.0).astype(np.float32)
    c = np.where(np.isfinite(ctx_a), ctx_a, scaler["ctx_med"])
    c = np.clip((c - scaler["ctx_mean"]) / scaler["ctx_std"], -6.0, 6.0).astype(np.float32)
    return s, c


def _compute_cqr_margin(q_va: np.ndarray, y_va: np.ndarray, alpha: float = 0.20) -> float:
    """Split Conformalized Quantile Regression (CQR) pada validation tail train fold."""
    if len(y_va) < 6 or len(q_va) != len(y_va):
        return 0.0
    scores = np.maximum(q_va[:, 0] - y_va, y_va - q_va[:, 4])
    q_level = min(1.0, (1.0 - alpha) * (1.0 + 1.0 / len(scores)))
    margin = float(np.quantile(scores, q_level))
    med_spread = max(float(np.median(q_va[:, 4] - q_va[:, 0])), 1e-6)
    return float(np.clip(margin, -0.25 * med_spread, 1.5 * med_spread))


def _apply_cqr_margin(q_arr: np.ndarray, cqr_margin: float) -> np.ndarray:
    """Terapkan margin kalibrasi CQR ke pita kuantil [P10, P25, P50, P75, P90]."""
    out = np.asarray(q_arr, dtype=float).copy()
    if abs(cqr_margin) > 1e-9:
        out[:, 0] -= cqr_margin
        out[:, 4] += cqr_margin
        out[:, 1] -= 0.4 * cqr_margin
        out[:, 3] += 0.4 * cqr_margin
    return np.sort(out, axis=1)


def _estimate_prob_above_threshold(
    quantiles: tuple[float, float, float, float, float],
    threshold: float,
) -> float:
    q_vals = np.sort(np.asarray(quantiles, dtype=float))
    spread = max(float(q_vals[-1] - q_vals[0]), 1e-6)
    xs = np.concatenate([[q_vals[0] - 0.35 * spread], q_vals, [q_vals[-1] + 0.35 * spread]])
    ps = np.array([0.02, 0.10, 0.25, 0.50, 0.75, 0.90, 0.98], dtype=float)
    cdf_at_thresh = float(np.interp(threshold, xs, ps))
    return float(np.clip(1.0 - cdf_at_thresh, 0.02, 0.98))


def _expanding_fold_slices(n_total: int, min_train: int, n_folds: int = 7) -> list[tuple[int, int]]:
    if n_total <= min_train + 2:
        mid = max(20, n_total // 2)
        return [(mid, n_total)]
    edges = np.linspace(min_train, n_total, num=n_folds + 1, dtype=int)
    slices: list[tuple[int, int]] = []
    for i in range(len(edges) - 1):
        a, b = int(edges[i]), int(edges[i + 1])
        if b > a:
            slices.append((a, b))
    return slices


def _train_continuous_macro_net(
    backbone: BackboneType,
    X_seq_tr: np.ndarray,
    X_ctx_tr: np.ndarray,
    anchor_tr: np.ndarray,
    y_tr: np.ndarray,
    epochs: int = 36,
    seeds: tuple[int, ...] = (42,),
) -> tuple[list[MacroSequenceNet], dict[str, np.ndarray], float, float, dict[str, Any]]:
    """Latih ensemble multi-seed MacroSequenceNet + early stopping & CQR pada tail 15% train fold."""
    n = len(y_tr)
    val_n = max(6, int(n * 0.15)) if n >= 40 else 0
    tr_end = n - val_n if val_n > 0 else n

    scaler, [(s_tr, c_tr)] = _fit_transform_seq_ctx(X_seq_tr[:tr_end], X_ctx_tr[:tr_end])
    a_tr = anchor_tr[:tr_end]
    yt_tr = y_tr[:tr_end]

    # Winsorize target ekstrem hanya saat training gradien (2020 COVID shock)
    delta_tr = yt_tr - a_tr
    if len(delta_tr) >= 25:
        lo, hi = np.percentile(delta_tr, [2.0, 98.0])
        delta_tr_clip = np.clip(delta_tr, lo, hi)
        iqr = float(np.percentile(delta_tr_clip, 75) - np.percentile(delta_tr_clip, 25))
    else:
        delta_tr_clip = delta_tr
        iqr = float(np.std(delta_tr)) if len(delta_tr) > 1 else 1.0
    target_scale = max(iqr, float(np.std(delta_tr_clip)) * 0.5, 1e-3)
    y_norm_tr = (delta_tr_clip / target_scale).astype(np.float32)

    t_str = torch.from_numpy(s_tr.copy())
    t_ctr = torch.from_numpy(c_tr.copy())
    t_ytr = torch.from_numpy(y_norm_tr.copy())
    batch_size = len(t_str)

    if val_n > 0:
        s_va, c_va = _apply_seq_ctx_scaler(scaler, X_seq_tr[tr_end:], X_ctx_tr[tr_end:])
        y_va_norm = ((y_tr[tr_end:] - anchor_tr[tr_end:]) / target_scale).astype(np.float32)
        t_sva = torch.from_numpy(s_va.copy())
        t_cva = torch.from_numpy(c_va.copy())
        t_yva = torch.from_numpy(y_va_norm.copy())
    else:
        t_sva = t_cva = t_yva = None

    zero_anchor_tr = lambda b: torch.zeros(b, dtype=torch.float32)
    models: list[MacroSequenceNet] = []
    val_preds_raw: list[np.ndarray] = []
    seed_histories: list[list[dict[str, Any]]] = []
    best_epochs: list[int] = []

    for seed in seeds:
        _set_deterministic(seed)
        model = MacroSequenceNet(
            backbone=backbone,
            seq_dim=X_seq_tr.shape[-1],
            ctx_dim=X_ctx_tr.shape[-1],
            out_dim=len(QUANTILES),
            hidden_dim=32,
            dropout=0.25,
            is_quantile=True,
        )
        opt = torch.optim.AdamW(model.parameters(), lr=3.5e-3, weight_decay=2e-2)
        sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=epochs)

        best_state = {k: v.cpu().clone() for k, v in model.state_dict().items()}
        best_val = float("inf")
        best_epoch = 1
        ep_hist: list[dict[str, Any]] = []

        for ep in range(1, epochs + 1):
            model.train()
            ep_losses: list[float] = []
            for idx_b in _iter_minibatches(len(t_str), batch_size):
                opt.zero_grad(set_to_none=True)
                preds = model(t_str[idx_b], t_ctr[idx_b], zero_anchor_tr(len(idx_b)))
                loss = pinball_quantile_loss(preds, t_ytr[idx_b], QUANTILES)
                if not torch.isfinite(loss):
                    continue
                loss.backward()
                nn.utils.clip_grad_norm_(model.parameters(), 1.0)
                opt.step()
                ep_losses.append(float(loss.item()))
            sched.step()
            tr_loss = float(np.mean(ep_losses)) if ep_losses else 0.0

            val_loss = None
            if t_sva is not None:
                model.eval()
                with torch.no_grad():
                    vpred = model(t_sva, t_cva, zero_anchor_tr(t_sva.size(0)))
                    vloss = float(pinball_quantile_loss(vpred, t_yva, QUANTILES).item())
                    val_loss = vloss
                    if math.isfinite(vloss) and vloss < best_val:
                        best_val = vloss
                        best_epoch = ep
                        best_state = {k: v.cpu().clone() for k, v in model.state_dict().items()}
            ep_hist.append({"epoch": ep, "train_loss": tr_loss, "val_loss": val_loss})

        if t_sva is not None:
            model.load_state_dict(best_state)
        model.eval()
        models.append(model)
        seed_histories.append(ep_hist)
        best_epochs.append(best_epoch)

        if t_sva is not None:
            with torch.no_grad():
                vnorm = model(t_sva, t_cva, zero_anchor_tr(t_sva.size(0))).cpu().numpy()
                val_preds_raw.append(anchor_tr[tr_end:, None] + vnorm * target_scale)

    cqr_margin = 0.0
    if t_sva is not None and val_preds_raw:
        val_q_mean = np.sort(np.mean(val_preds_raw, axis=0), axis=1)
        cqr_margin = _compute_cqr_margin(val_q_mean, y_tr[tr_end:], alpha=0.20)

    avg_history: list[dict[str, Any]] = []
    for ei in range(epochs):
        tr_vals = [h[ei]["train_loss"] for h in seed_histories if h[ei]["train_loss"] is not None]
        va_vals = [h[ei]["val_loss"] for h in seed_histories if h[ei]["val_loss"] is not None]
        avg_history.append(
            {
                "epoch": ei + 1,
                "train_loss": round(float(np.mean(tr_vals)), 5) if tr_vals else 0.0,
                "val_loss": round(float(np.mean(va_vals)), 5) if va_vals else None,
            }
        )

    va_summary = [e["val_loss"] for e in avg_history if e["val_loss"] is not None]
    hist_info = {
        "best_epoch": int(round(float(np.mean(best_epochs)))) if best_epochs else 1,
        "best_val_loss": min(va_summary) if va_summary else None,
        "epochs": avg_history,
    }
    return models, scaler, target_scale, cqr_margin, hist_info


def _predict_continuous_macro_net(
    model_or_models: MacroSequenceNet | list[MacroSequenceNet],
    scaler: dict[str, np.ndarray],
    target_scale: float,
    X_seq: np.ndarray,
    X_ctx: np.ndarray,
    anchor: np.ndarray,
    cqr_margin: float = 0.0,
) -> np.ndarray:
    models = model_or_models if isinstance(model_or_models, list) else [model_or_models]
    s, c = _apply_seq_ctx_scaler(scaler, X_seq, X_ctx)
    ts = torch.from_numpy(s.copy())
    tc = torch.from_numpy(c.copy())
    tz = torch.zeros(len(s), dtype=torch.float32)
    preds_norm: list[np.ndarray] = []
    with torch.no_grad():
        for m in models:
            m.eval()
            preds_norm.append(m(ts, tc, tz).cpu().numpy())
    delta_norm = np.mean(preds_norm, axis=0)
    raw_q = np.sort(anchor[:, None] + delta_norm * target_scale, axis=1)
    return _apply_cqr_margin(raw_q, cqr_margin)


def _compute_fomc_class_weights(y_int_tr: np.ndarray) -> torch.Tensor:
    """Hitung damped inverse-frequency class weights khusus fold latih (zero leakage)."""
    cls_counts = np.bincount(y_int_tr, minlength=len(FOMC_CLASSES)).astype(np.float64)
    raw_w = np.sqrt(max(len(y_int_tr), 1) / np.maximum(len(FOMC_CLASSES) * cls_counts, 1.0))
    raw_w = np.clip(raw_w, 0.65, 2.2)
    raw_w = raw_w / np.mean(raw_w)
    return torch.tensor(raw_w, dtype=torch.float32)


def _fit_ensemble_temperature(
    models: list[MacroSequenceNet],
    t_sva: torch.Tensor | None,
    t_cva: torch.Tensor | None,
    t_yva: torch.Tensor | None,
) -> float:
    """Kalibrasi skalar temperatur ensemble FOMC pada split validasi (grid 0.6..2.5)."""
    if t_sva is None or t_cva is None or t_yva is None or not models:
        return 1.0
    with torch.no_grad():
        mean_logits = torch.stack([m(t_sva, t_cva, None) for m in models], dim=0).mean(dim=0)
    temperature = 1.0
    best_nll = float("inf")
    for cand_t in np.linspace(0.6, 2.5, 26):
        nll = float(F.cross_entropy(mean_logits / float(cand_t), t_yva).item())
        if math.isfinite(nll) and nll < best_nll:
            best_nll = nll
            temperature = float(cand_t)
    return temperature


def _aggregate_seed_histories(
    seed_histories: list[list[dict[str, Any]]],
    best_epochs: list[int],
) -> tuple[list[dict[str, Any]], int, float | None]:
    """Ratakan kurva train/val loss lintas-seed dengan carry-forward state seed yang early-stop."""
    max_ep_ran = max((len(h) for h in seed_histories), default=0)
    avg_history: list[dict[str, Any]] = []
    for ei in range(max_ep_ran):
        tr_vals: list[float] = []
        va_vals: list[float] = []
        for h in seed_histories:
            if not h:
                continue
            entry = h[ei] if ei < len(h) else h[-1]
            if entry.get("train_loss") is not None:
                tr_vals.append(float(entry["train_loss"]))
            if entry.get("val_loss") is not None:
                va_vals.append(float(entry["val_loss"]))
        avg_history.append(
            {
                "epoch": ei + 1,
                "train_loss": round(float(np.mean(tr_vals)), 5) if tr_vals else 0.0,
                "val_loss": round(float(np.mean(va_vals)), 5) if va_vals else None,
            }
        )

    va_entries = [e for e in avg_history if e["val_loss"] is not None]
    best_avg = min(va_entries, key=lambda e: float(e["val_loss"])) if va_entries else None
    best_ep = (
        int(best_avg["epoch"])
        if best_avg is not None
        else (int(round(float(np.mean(best_epochs)))) if best_epochs else 1)
    )
    best_val_loss = best_avg["val_loss"] if best_avg is not None else None
    return avg_history, best_ep, best_val_loss


def _train_fomc_macro_net(
    backbone: BackboneType,
    X_seq_tr: np.ndarray,
    X_ctx_tr: np.ndarray,
    y_cls_tr: np.ndarray,
    epochs: int = 36,
    seeds: tuple[int, ...] = (42,),
) -> tuple[list[MacroSequenceNet], dict[str, np.ndarray], dict[str, Any]]:
    cls_map = {c: i for i, c in enumerate(FOMC_CLASSES)}
    y_int = np.array([cls_map[c] for c in y_cls_tr], dtype=np.int64)

    n = len(y_int)
    val_n = max(6, int(n * 0.15)) if n >= 35 else 0
    tr_end = n - val_n if val_n > 0 else n

    scaler, [(s_tr, c_tr)] = _fit_transform_seq_ctx(X_seq_tr[:tr_end], X_ctx_tr[:tr_end])
    train_criterion = nn.CrossEntropyLoss(
        weight=_compute_fomc_class_weights(y_int[:tr_end]),
        label_smoothing=FOMC_LABEL_SMOOTHING,
    )
    val_criterion = nn.CrossEntropyLoss(label_smoothing=FOMC_LABEL_SMOOTHING)

    t_str = torch.from_numpy(s_tr.copy())
    t_ctr = torch.from_numpy(c_tr.copy())
    t_ytr = torch.from_numpy(y_int[:tr_end].copy())
    batch_size = min(32, len(t_str))

    if val_n > 0:
        s_va, c_va = _apply_seq_ctx_scaler(scaler, X_seq_tr[tr_end:], X_ctx_tr[tr_end:])
        t_sva, t_cva = torch.from_numpy(s_va.copy()), torch.from_numpy(c_va.copy())
        t_yva = torch.from_numpy(y_int[tr_end:].copy())
    else:
        t_sva = t_cva = t_yva = None

    models: list[MacroSequenceNet] = []
    seed_histories: list[list[dict[str, Any]]] = []
    best_epochs: list[int] = []

    for seed in seeds:
        _set_deterministic(seed)
        model = MacroSequenceNet(
            backbone=backbone,
            seq_dim=X_seq_tr.shape[-1],
            ctx_dim=X_ctx_tr.shape[-1],
            out_dim=3,
            hidden_dim=FOMC_HIDDEN_DIM,
            dropout=FOMC_DROPOUT,
            is_quantile=False,
        )
        opt = torch.optim.AdamW(model.parameters(), lr=FOMC_LR, weight_decay=FOMC_WEIGHT_DECAY)
        sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=epochs)

        best_state = {k: v.cpu().clone() for k, v in model.state_dict().items()}
        best_val = float("inf")
        best_epoch = 1
        no_improve = 0
        ep_hist: list[dict[str, Any]] = []
        for ep in range(1, epochs + 1):
            model.train()
            ep_losses: list[float] = []
            for idx_b in _iter_minibatches(len(t_str), batch_size):
                opt.zero_grad(set_to_none=True)
                seq_b = t_str[idx_b] + 0.08 * torch.randn_like(t_str[idx_b])
                ctx_b = t_ctr[idx_b] + 0.10 * torch.randn_like(t_ctr[idx_b])
                loss = train_criterion(model(seq_b, ctx_b, None), t_ytr[idx_b])
                if not torch.isfinite(loss):
                    continue
                loss.backward()
                nn.utils.clip_grad_norm_(model.parameters(), 1.0)
                opt.step()
                ep_losses.append(float(loss.item()))
            sched.step()
            tr_loss = float(np.mean(ep_losses)) if ep_losses else 0.0

            val_loss = None
            if t_sva is not None:
                model.eval()
                with torch.no_grad():
                    vloss = float(val_criterion(model(t_sva, t_cva, None), t_yva).item())
                    val_loss = vloss
                    if math.isfinite(vloss) and vloss < best_val - 1e-4:
                        best_val = vloss
                        best_epoch = ep
                        best_state = {k: v.cpu().clone() for k, v in model.state_dict().items()}
                        no_improve = 0
                    else:
                        no_improve += 1
            ep_hist.append({"epoch": ep, "train_loss": tr_loss, "val_loss": val_loss})
            if t_sva is not None and no_improve >= FOMC_PATIENCE:
                break

        if t_sva is not None:
            model.load_state_dict(best_state)
        model.eval()
        models.append(model)
        seed_histories.append(ep_hist)
        best_epochs.append(best_epoch)

    temperature = _fit_ensemble_temperature(models, t_sva, t_cva, t_yva)
    avg_history, best_ep_avg, best_val_avg = _aggregate_seed_histories(seed_histories, best_epochs)
    hist_info = {
        "best_epoch": best_ep_avg,
        "best_val_loss": best_val_avg,
        "temperature": round(temperature, 4),
        "hidden_dim": FOMC_HIDDEN_DIM,
        "dropout": FOMC_DROPOUT,
        "epochs": avg_history,
    }
    return models, scaler, hist_info


def _predict_fomc_macro_net(
    model_or_models: MacroSequenceNet | list[MacroSequenceNet],
    scaler: dict[str, np.ndarray],
    X_seq: np.ndarray,
    X_ctx: np.ndarray,
    temperature: float = 1.0,
) -> np.ndarray:
    models = model_or_models if isinstance(model_or_models, list) else [model_or_models]
    s, c = _apply_seq_ctx_scaler(scaler, X_seq, X_ctx)
    ts, tc = torch.from_numpy(s.copy()), torch.from_numpy(c.copy())
    temp = max(float(temperature), 0.1)
    prob_list: list[np.ndarray] = []
    with torch.no_grad():
        for m in models:
            m.eval()
            logits = m(ts, tc, None) / temp
            prob_list.append(torch.softmax(logits, dim=-1).cpu().numpy())
    probs = np.mean(prob_list, axis=0)
    return probs / np.maximum(probs.sum(axis=1, keepdims=True), 1e-9)


def _compute_continuous_edge_status(
    mae_skill_pct: float,
    dir_hit_rate: float | None,
    dir_pvalue: float | None,
) -> str:
    if mae_skill_pct >= 5.0 and (dir_hit_rate is not None and dir_hit_rate >= 58.0) and (dir_pvalue is None or dir_pvalue < 0.05):
        return "strong"
    if mae_skill_pct > 0.0 or (dir_hit_rate is not None and dir_hit_rate >= 55.0 and (dir_pvalue is None or dir_pvalue < 0.15)):
        return "moderate"
    if mae_skill_pct > -5.0:
        return "weak"
    return "baseline_only"


def _evaluate_stage1_continuous_dl(
    code: str,
    panel: pd.DataFrame,
) -> tuple[dict[str, Any], dict[str, Any], list[dict[str, Any]], dict[str, np.ndarray]]:
    """Expanding-window walk-forward CV untuk 3 arsitektur PyTorch pada NFP/CPI/PCE."""
    seq_bundle = build_macro_sequences(panel, code, seq_len=12)
    df_sub = seq_bundle["df"]
    valid_mask = (~seq_bundle["is_upcoming"]) & df_sub["target_value"].notna().to_numpy() & df_sub["previous_value"].notna().to_numpy()
    idx_valid = np.where(valid_mask)[0]

    X_seq_all = seq_bundle["X_seq"][idx_valid]
    X_ctx_all = seq_bundle["X_ctx"][idx_valid]
    anchor_all = seq_bundle["anchor_lag1"][idx_valid]
    y_all = seq_bundle["y_target"][idx_valid].astype(float)
    df_valid = df_sub.iloc[idx_valid].reset_index(drop=True)

    folds = _expanding_fold_slices(len(y_all), min_train=max(65, int(len(y_all) * 0.48)), n_folds=4)
    oos_preds: dict[BackboneType, list[np.ndarray]] = {b: [] for b in BACKBONES}
    oos_y: list[float] = []
    oos_base: list[float] = []
    oos_meta: list[dict[str, Any]] = []
    fold_bounds: list[dict[str, Any]] = []

    for fi, (tr_end, te_end) in enumerate(folds, 1):
        val_n = max(6, int(tr_end * 0.15)) if tr_end >= 40 else 0
        tr_pure = tr_end - val_n
        fold_bounds.append(
            {
                "fold": fi,
                "train_n": tr_pure,
                "val_n": val_n,
                "test_n": te_end - tr_end,
                "train_span": f"{str(df_valid.loc[0, 'release_ts'])[:10]}..{str(df_valid.loc[tr_pure - 1, 'release_ts'])[:10]}",
                "test_span": f"{str(df_valid.loc[tr_end, 'release_ts'])[:10]}..{str(df_valid.loc[te_end - 1, 'release_ts'])[:10]}",
                "_te_slice_start": len(oos_y),
                "_te_slice_end": len(oos_y) + (te_end - tr_end),
            }
        )
        for i in range(tr_end, te_end):
            oos_y.append(float(y_all[i]))
            oos_base.append(float(anchor_all[i]))
            oos_meta.append(
                {
                    "event_code": code,
                    "release_timestamp_utc": df_valid.loc[i, "release_ts"].isoformat(),
                    "actual_value": round(float(y_all[i]), 4),
                    "previous_value": round(float(anchor_all[i]), 4),
                    "source": "oos_walk_forward",
                }
            )
        for bb in BACKBONES:
            m, sc, tscale, cqr_m, _ = _train_continuous_macro_net(
                bb,
                X_seq_all[:tr_end],
                X_ctx_all[:tr_end],
                anchor_all[:tr_end],
                y_all[:tr_end],
                epochs=34,
                seeds=CV_SEEDS,
            )
            preds = _predict_continuous_macro_net(
                m,
                sc,
                tscale,
                X_seq_all[tr_end:te_end],
                X_ctx_all[tr_end:te_end],
                anchor_all[tr_end:te_end],
                cqr_margin=cqr_m,
            )
            oos_preds[bb].append(preds)

    y_arr = np.asarray(oos_y, dtype=float)
    base_arr = np.asarray(oos_base, dtype=float)
    mae_baseline = float(np.mean(np.abs(y_arr - base_arr)))
    rmse_baseline = float(np.sqrt(np.mean((y_arr - base_arr) ** 2)))

    candidates_summary: dict[str, dict[str, Any]] = {}
    best_bb: BackboneType = "gru"
    best_mae = float("inf")
    q_mats: dict[BackboneType, np.ndarray] = {}

    for bb in BACKBONES:
        disp = BACKBONE_DISPLAY_NAMES[bb]
        q_mat = np.vstack(oos_preds[bb])
        q_mats[bb] = q_mat
        p10, p50, p90 = q_mat[:, 0], q_mat[:, 2], q_mat[:, 4]
        mae_m = float(np.mean(np.abs(y_arr - p50)))
        rmse_m = float(np.sqrt(np.mean((y_arr - p50) ** 2)))
        skill_pct = (1.0 - mae_m / max(mae_baseline, 1e-9)) * 100.0

        actual_dir = y_arr - base_arr
        pred_dir = p50 - base_arr
        nonzero = np.abs(actual_dir) > 1e-9
        if np.any(nonzero):
            hits = int(np.sum(np.sign(actual_dir[nonzero]) == np.sign(pred_dir[nonzero])))
            n_dir = int(np.sum(nonzero))
            hit_rate = hits / n_dir * 100.0
            dir_pval = float(binomtest(hits, n_dir, p=0.5, alternative="two-sided").pvalue)
        else:
            hit_rate, dir_pval = None, None

        cov80 = float(np.mean((y_arr >= p10) & (y_arr <= p90)) * 100.0)
        pb_losses = [np.mean(np.maximum(q * (y_arr - q_mat[:, qi]), (q - 1.0) * (y_arr - q_mat[:, qi]))) for qi, q in enumerate(QUANTILES)]
        pinball = float(np.mean(pb_losses))

        candidates_summary[disp] = {
            "mae": round(mae_m, 4),
            "rmse": round(rmse_m, 4),
            "mae_skill_pct": round(skill_pct, 2),
            "pinball_loss": round(pinball, 4),
            "direction_hit_rate_pct": round(hit_rate, 1) if hit_rate is not None else None,
            "direction_pvalue": round(dir_pval, 5) if dir_pval is not None else None,
            "interval_80_coverage_pct": round(cov80, 1),
        }
        if mae_m < best_mae:
            best_mae = mae_m
            best_bb = bb

    best_disp = BACKBONE_DISPLAY_NAMES[best_bb]
    chosen = candidates_summary[best_disp]
    chosen_q = q_mats[best_bb]
    eval_summary = {
        "model_engine": "pytorch_deep_learning",
        "selected_model": best_disp,
        "selected_backbone": best_bb,
        "n_oos": len(y_arr),
        "mae_model": chosen["mae"],
        "mae_baseline": round(mae_baseline, 4),
        "rmse_model": chosen["rmse"],
        "rmse_baseline": round(rmse_baseline, 4),
        "mae_skill_pct": chosen["mae_skill_pct"],
        "direction_hit_rate_pct": chosen["direction_hit_rate_pct"],
        "direction_pvalue": chosen["direction_pvalue"],
        "interval_80_coverage_pct": chosen["interval_80_coverage_pct"],
        "brier_score": None,
        "baseline_brier_score": None,
        "beats_baseline": bool(chosen["mae"] < mae_baseline),
        "edge_status": _compute_continuous_edge_status(
            chosen["mae_skill_pct"],
            chosen["direction_hit_rate_pct"],
            chosen["direction_pvalue"],
        ),
        "candidates": candidates_summary,
    }

    recent_records: list[dict[str, Any]] = []
    oos_history: list[dict[str, Any]] = []
    ev_unit = EVENT_CODE_META[code]["unit"]
    for i in range(len(oos_meta)):
        rec = dict(oos_meta[i])
        p10, p25, p50, p75, p90 = [float(chosen_q[i, qi]) for qi in range(5)]
        act, prev = float(rec["actual_value"]), float(rec["previous_value"])
        rec.update(
            {
                "release_date": str(rec["release_timestamp_utc"])[:10],
                "model_name": best_disp,
                "unit": ev_unit,
                "predicted_p50": round(p50, 4),
                "predicted_p10": round(p10, 4),
                "predicted_p25": round(p25, 4),
                "predicted_p75": round(p75, 4),
                "predicted_p90": round(p90, 4),
                "abs_error": round(abs(act - p50), 4),
                "signed_error": round(act - p50, 4),
                "baseline_abs_error": round(abs(act - prev), 4),
                "within_80_interval": bool(p10 <= act <= p90),
                "direction_hit": bool(np.sign(act - prev) == np.sign(p50 - prev)) if abs(act - prev) > 1e-9 else None,
            }
        )
        oos_history.append(rec)
        if i >= len(oos_meta) - 5:
            recent_records.append(rec)

    fold_history: list[dict[str, Any]] = []
    for fb in fold_bounds:
        s0, s1 = fb.pop("_te_slice_start"), fb.pop("_te_slice_end")
        f_mae = float(np.mean(np.abs(y_arr[s0:s1] - chosen_q[s0:s1, 2])))
        f_base = float(np.mean(np.abs(y_arr[s0:s1] - base_arr[s0:s1])))
        fold_history.append({**fb, "oos_metric_name": "MAE", "oos_metric": round(f_mae, 4), "baseline_metric": round(f_base, 4)})

    prod_models, prod_scaler, prod_scale, prod_cqr, prod_hist = _train_continuous_macro_net(
        best_bb, X_seq_all, X_ctx_all, anchor_all, y_all, epochs=55, seeds=PROD_SEEDS
    )
    eval_summary["training_history"] = prod_hist
    eval_summary["fold_history"] = fold_history
    eval_summary["oos_history"] = oos_history[-24:]
    prod_bundle = {
        "backbone": best_bb,
        "display_name": best_disp,
        "model": prod_models[0],
        "models": prod_models,
        "scaler": prod_scaler,
        "target_scale": prod_scale,
        "cqr_margin": prod_cqr,
        "ctx_cols": seq_bundle["ctx_cols"],
        "seq_bundle": seq_bundle,
        "full_oos_records": oos_history,
    }
    return prod_bundle, eval_summary, recent_records, {}


def _evaluate_stage1_fomc_dl(
    panel: pd.DataFrame,
) -> tuple[dict[str, Any], dict[str, Any], list[dict[str, Any]]]:
    seq_bundle = build_macro_sequences(panel, "fomc", seq_len=12)
    df_sub = seq_bundle["df"]
    valid_mask = (~seq_bundle["is_upcoming"]) & df_sub["target_class"].notna().to_numpy()
    idx_valid = np.where(valid_mask)[0]

    X_seq_all = seq_bundle["X_seq"][idx_valid]
    X_ctx_all = seq_bundle["X_ctx"][idx_valid]
    y_cls_all = seq_bundle["y_class"][idx_valid]
    delta_all = seq_bundle["y_target"][idx_valid].astype(float)
    prev_rate_all = df_sub.iloc[idx_valid]["prev_rate"].fillna(0.0).to_numpy(dtype=float)
    df_valid = df_sub.iloc[idx_valid].reset_index(drop=True)

    folds = _expanding_fold_slices(len(y_cls_all), min_train=max(50, int(len(y_cls_all) * 0.45)), n_folds=4)
    oos_probs: dict[BackboneType, list[np.ndarray]] = {b: [] for b in BACKBONES}
    oos_y: list[str] = []
    oos_meta: list[dict[str, Any]] = []
    fold_bounds: list[dict[str, Any]] = []

    for fi, (tr_end, te_end) in enumerate(folds, 1):
        val_n = max(6, int(tr_end * 0.15)) if tr_end >= 35 else 0
        tr_pure = tr_end - val_n
        fold_bounds.append(
            {
                "fold": fi,
                "train_n": tr_pure,
                "val_n": val_n,
                "test_n": te_end - tr_end,
                "train_span": f"{str(df_valid.loc[0, 'release_ts'])[:10]}..{str(df_valid.loc[tr_pure - 1, 'release_ts'])[:10]}",
                "test_span": f"{str(df_valid.loc[tr_end, 'release_ts'])[:10]}..{str(df_valid.loc[te_end - 1, 'release_ts'])[:10]}",
                "_te_slice_start": len(oos_y),
                "_te_slice_end": len(oos_y) + (te_end - tr_end),
            }
        )
        for i in range(tr_end, te_end):
            oos_y.append(str(y_cls_all[i]))
            oos_meta.append(
                {
                    "event_code": "fomc",
                    "release_timestamp_utc": df_valid.loc[i, "release_ts"].isoformat(),
                    "actual_value": round(float(delta_all[i]), 1),
                    "previous_value": round(float(prev_rate_all[i]), 2),
                    "actual_class": str(y_cls_all[i]),
                    "source": "oos_walk_forward",
                }
            )
        for bb in BACKBONES:
            m, sc, hinfo = _train_fomc_macro_net(
                bb, X_seq_all[:tr_end], X_ctx_all[:tr_end], y_cls_all[:tr_end], epochs=34, seeds=CV_SEEDS
            )
            probs = _predict_fomc_macro_net(
                m,
                sc,
                X_seq_all[tr_end:te_end],
                X_ctx_all[tr_end:te_end],
                temperature=float(hinfo.get("temperature", 1.0)),
            )
            oos_probs[bb].append(probs)

    y_idx = np.array([FOMC_CLASSES.index(c) for c in oos_y], dtype=int)
    y_onehot = np.eye(3, dtype=float)[y_idx]
    hold_prob = np.tile(np.array([0.0, 1.0, 0.0]), (len(y_idx), 1))
    baseline_brier = float(np.mean(np.sum((y_onehot - hold_prob) ** 2, axis=1)))
    baseline_acc = float(np.mean(y_idx == 1) * 100.0)

    candidates_summary: dict[str, dict[str, Any]] = {}
    best_bb: BackboneType = "gru"
    best_brier = float("inf")
    prob_mats: dict[BackboneType, np.ndarray] = {}

    for bb in BACKBONES:
        disp = BACKBONE_DISPLAY_NAMES[bb]
        p_mat = np.vstack(oos_probs[bb])
        prob_mats[bb] = p_mat
        brier = float(np.mean(np.sum((y_onehot - p_mat) ** 2, axis=1)))
        acc = float(np.mean(np.argmax(p_mat, axis=1) == y_idx) * 100.0)
        candidates_summary[disp] = {
            "brier_score": round(brier, 4),
            "accuracy_pct": round(acc, 1),
        }
        if brier < best_brier:
            best_brier = brier
            best_bb = bb

    best_disp = BACKBONE_DISPLAY_NAMES[best_bb]
    chosen = candidates_summary[best_disp]
    chosen_probs = prob_mats[best_bb]
    beats_baseline = bool(chosen["brier_score"] < baseline_brier)
    skill_pct = (1.0 - chosen["brier_score"] / max(baseline_brier, 1e-9)) * 100.0
    if beats_baseline and skill_pct >= 10.0:
        edge_status = "strong"
    elif beats_baseline:
        edge_status = "moderate"
    else:
        edge_status = "weak" if skill_pct > -10.0 else "baseline_only"

    hits = int(np.sum(np.argmax(chosen_probs, axis=1) == y_idx))
    dir_pval = (
        float(binomtest(hits, len(y_idx), p=max(baseline_acc / 100.0, 0.5), alternative="two-sided").pvalue)
        if len(y_idx) > 0
        else None
    )

    eval_summary = {
        "model_engine": "pytorch_deep_learning",
        "selected_model": best_disp,
        "selected_backbone": best_bb,
        "n_oos": len(y_idx),
        "mae_model": None,
        "mae_baseline": None,
        "rmse_model": None,
        "rmse_baseline": None,
        "mae_skill_pct": round(skill_pct, 2),
        "direction_hit_rate_pct": chosen["accuracy_pct"],
        "direction_pvalue": round(dir_pval, 5) if dir_pval is not None else None,
        "interval_80_coverage_pct": None,
        "brier_score": chosen["brier_score"],
        "baseline_brier_score": round(baseline_brier, 4),
        "baseline_accuracy_pct": round(baseline_acc, 1),
        "beats_baseline": beats_baseline,
        "edge_status": edge_status,
        "candidates": candidates_summary,
    }

    recent_records: list[dict[str, Any]] = []
    oos_history: list[dict[str, Any]] = []
    for i in range(len(oos_meta)):
        rec = dict(oos_meta[i])
        pr = chosen_probs[i]
        pred_cls = FOMC_CLASSES[int(np.argmax(pr))]
        exp_bps = -25.0 * float(pr[0]) + 25.0 * float(pr[2])
        act_bps = float(rec["actual_value"])
        rec.update(
            {
                "release_date": str(rec["release_timestamp_utc"])[:10],
                "model_name": best_disp,
                "unit": "bps",
                "predicted_p50": round(exp_bps, 1),
                "predicted_p10": -25.0 if pr[0] >= 0.15 else min(0.0, exp_bps),
                "predicted_p25": -25.0 if pr[0] >= 0.25 else min(0.0, exp_bps),
                "predicted_p75": 25.0 if pr[2] >= 0.25 else max(0.0, exp_bps),
                "predicted_p90": 25.0 if pr[2] >= 0.15 else max(0.0, exp_bps),
                "fomc_prob_cut": round(float(pr[0]), 4),
                "fomc_prob_hold": round(float(pr[1]), 4),
                "fomc_prob_hike": round(float(pr[2]), 4),
                "fomc_predicted_action": pred_cls.upper(),
                "predicted_class": pred_cls,
                "abs_error": round(abs(act_bps - exp_bps), 1),
                "signed_error": round(act_bps - exp_bps, 1),
                "baseline_abs_error": round(abs(act_bps), 1),
                "within_80_interval": True,
                "direction_hit": bool(pred_cls == rec["actual_class"]),
            }
        )
        oos_history.append(rec)
        if i >= len(oos_meta) - 5:
            recent_records.append(rec)

    fold_history: list[dict[str, Any]] = []
    for fb in fold_bounds:
        s0, s1 = fb.pop("_te_slice_start"), fb.pop("_te_slice_end")
        f_brier = float(np.mean(np.sum((y_onehot[s0:s1] - chosen_probs[s0:s1]) ** 2, axis=1)))
        f_base_brier = float(np.mean(np.sum((y_onehot[s0:s1] - hold_prob[s0:s1]) ** 2, axis=1)))
        fold_history.append({**fb, "oos_metric_name": "Brier", "oos_metric": round(f_brier, 4), "baseline_metric": round(f_base_brier, 4)})

    prod_models, prod_scaler, prod_hist = _train_fomc_macro_net(
        best_bb, X_seq_all, X_ctx_all, y_cls_all, epochs=55, seeds=PROD_SEEDS
    )
    eval_summary["training_history"] = prod_hist
    eval_summary["fold_history"] = fold_history
    eval_summary["oos_history"] = oos_history[-24:]
    prod_bundle = {
        "backbone": best_bb,
        "display_name": best_disp,
        "model": prod_models[0],
        "models": prod_models,
        "scaler": prod_scaler,
        "temperature": float(prod_hist.get("temperature", 1.0)),
        "hidden_dim": int(prod_hist.get("hidden_dim", FOMC_HIDDEN_DIM)),
        "dropout": float(prod_hist.get("dropout", FOMC_DROPOUT)),
        "ctx_cols": seq_bundle["ctx_cols"],
        "seq_bundle": seq_bundle,
        "full_oos_records": oos_history,
    }
    return prod_bundle, eval_summary, recent_records


def _extract_dl_top_drivers(
    prod_bundle: dict[str, Any],
    X_seq_up: np.ndarray,
    X_ctx_up: np.ndarray,
    anchor_up: np.ndarray,
    is_fomc: bool,
    top_k: int = 4,
) -> list[dict[str, Any]]:
    s, c = _apply_seq_ctx_scaler(prod_bundle["scaler"], X_seq_up, X_ctx_up)
    models = prod_bundle.get("models") or [prod_bundle["model"]]
    ts = torch.from_numpy(s.copy())
    tc = torch.from_numpy(c.copy())
    tz = torch.zeros(len(s), dtype=torch.float32)
    sal_list = [compute_context_saliency(m, ts, tc, tz, is_fomc=is_fomc) for m in models]
    saliencies = np.mean(sal_list, axis=0).tolist()
    items: list[dict[str, Any]] = []
    for col, sal, raw_v in zip(prod_bundle["ctx_cols"], saliencies, X_ctx_up[0].tolist()):
        items.append(
            {
                "feature": col,
                "value": round(_safe_float(raw_v), 4),
                "impact": round(_safe_float(sal), 4),
                "direction": ("hawkish" if sal >= 0 else "dovish") if is_fomc else ("up" if sal >= 0 else "down"),
            }
        )
    items.sort(key=lambda d: abs(d["impact"]), reverse=True)
    return items[:top_k]


# ---------------------------------------------------------------------------
# Stage 2: Deep Learning XauEventResponseNet (Direction + Volatility)
# ---------------------------------------------------------------------------

def _build_xau_ctx_matrix(df: pd.DataFrame) -> np.ndarray:
    """Bangun matriks fitur konteks Stage 2 [N, 13] tanpa kebocoran masa depan."""
    z = np.clip(df["hist_surprise_z"].fillna(0.0).to_numpy(dtype=float), -4.0, 4.0)
    # Proxy ketidakpastian yang selalu tersedia Point-in-Time
    uncert = np.where(df["roll_std_12"].notna() & (df["roll_std_12"] > 0), 1.0, 0.5)
    atr14 = (
        df["xau_atr14_pct"].to_numpy(dtype=float)
        if "xau_atr14_pct" in df.columns
        else np.full(len(df), np.nan, dtype=float)
    )
    cols = [
        z,
        np.abs(z),
        uncert,
        df["us10y_level"].to_numpy(dtype=float),
        df["us10y_delta_20d"].to_numpy(dtype=float),
        df["dxy_delta_20d"].to_numpy(dtype=float),
        df["oil_delta_20d"].to_numpy(dtype=float),
        df["xau_ret_5d"].to_numpy(dtype=float),
        df["xau_ret_20d"].to_numpy(dtype=float),
        df["xau_vol_5d"].to_numpy(dtype=float),
        df["xau_rsi14_norm"].to_numpy(dtype=float),
        atr14,
        df["pre_news_sentiment_7d"].fillna(0.0).to_numpy(dtype=float),
    ]
    return np.column_stack(cols).astype(np.float32)


def _train_xau_response_net(
    backbone: BackboneType,
    mkt_seq_tr: np.ndarray,
    ctx_tr: np.ndarray,
    ev_tr: np.ndarray,
    y_bps_tr: np.ndarray,
    y_range_bps_tr: np.ndarray,
    epochs: int = 45,
    seeds: tuple[int, ...] = (42,),
) -> tuple[list[XauEventResponseNet], dict[str, np.ndarray], float, float, dict[str, Any]]:
    """Latih ensemble XauEventResponseNet dalam basis points (scale-invariant) + CQR."""
    n = len(y_bps_tr)
    val_n = max(25, int(n * 0.15)) if n >= 100 else 0
    tr_end = n - val_n if val_n > 0 else n

    scaler, [(s_tr, c_tr)] = _fit_transform_seq_ctx(
        mkt_seq_tr[:tr_end],
        ctx_tr[:tr_end],
        keep_raw_ctx_indices=(0, 1),
    )

    # Winsorize outlier bps hanya pada training loss; normalisasi dengan IQR train fold
    raw_bps_tr = y_bps_tr[:tr_end]
    if len(raw_bps_tr) >= 30:
        lo, hi = np.percentile(raw_bps_tr, [2.0, 98.0])
        clip_bps_tr = np.clip(raw_bps_tr, lo, hi)
        iqr_bps = float(np.percentile(clip_bps_tr, 75) - np.percentile(clip_bps_tr, 25))
    else:
        clip_bps_tr = raw_bps_tr
        iqr_bps = float(np.std(raw_bps_tr)) if len(raw_bps_tr) > 1 else 20.0
    bps_scale = max(iqr_bps, float(np.std(clip_bps_tr)) * 0.5, 10.0)

    y_q_tr = (clip_bps_tr / bps_scale).astype(np.float32)
    y_rng_tr = np.log1p(np.maximum(y_range_bps_tr[:tr_end], 0.0)).astype(np.float32)

    huber = nn.HuberLoss(delta=1.0)
    t_str = torch.from_numpy(s_tr.copy())
    t_ctr = torch.from_numpy(c_tr.copy())
    t_etr = torch.from_numpy(np.array(ev_tr[:tr_end], copy=True))
    t_qtr = torch.from_numpy(y_q_tr.copy())
    t_rtr = torch.from_numpy(y_rng_tr.copy())

    if val_n > 0:
        s_va, c_va = _apply_seq_ctx_scaler(scaler, mkt_seq_tr[tr_end:], ctx_tr[tr_end:])
        t_sva = torch.from_numpy(s_va.copy())
        t_cva = torch.from_numpy(c_va.copy())
        t_eva = torch.from_numpy(np.array(ev_tr[tr_end:], copy=True))
        t_qva = torch.from_numpy((y_bps_tr[tr_end:] / bps_scale).astype(np.float32).copy())
        t_rva = torch.from_numpy(np.log1p(np.maximum(y_range_bps_tr[tr_end:], 0.0)).astype(np.float32).copy())
    else:
        t_sva = None

    models: list[XauEventResponseNet] = []
    val_preds_bps: list[np.ndarray] = []
    seed_histories: list[list[dict[str, Any]]] = []
    best_epochs: list[int] = []

    for seed in seeds:
        _set_deterministic(seed)
        model = XauEventResponseNet(
            backbone=backbone,
            mkt_seq_dim=mkt_seq_tr.shape[-1],
            ctx_dim=ctx_tr.shape[-1],
            n_events=4,
            hidden_dim=32,
            dropout=0.25,
        )
        surprise_params: list[torch.nn.Parameter] = []
        other_params: list[torch.nn.Parameter] = []
        for pname, p in model.named_parameters():
            if not p.requires_grad:
                continue
            if pname.startswith(("event_surprise_beta", "event_range_gamma")):
                surprise_params.append(p)
            else:
                other_params.append(p)
        param_groups = [{"params": other_params, "weight_decay": 1.5e-2}]
        if surprise_params:
            param_groups.append({"params": surprise_params, "weight_decay": 1e-3})
        opt = torch.optim.AdamW(param_groups, lr=2.5e-3)
        sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=epochs)

        best_state = {k: v.cpu().clone() for k, v in model.state_dict().items()}
        best_val = float("inf")
        best_epoch = 1
        ep_hist: list[dict[str, Any]] = []

        for ep in range(1, epochs + 1):
            model.train()
            ep_losses: list[float] = []
            for idx_b in _iter_minibatches(len(t_str), 128):
                opt.zero_grad(set_to_none=True)
                dq, lrng = model(t_str[idx_b], t_ctr[idx_b], t_etr[idx_b])
                loss = (
                    1.0 * pinball_quantile_loss(dq, t_qtr[idx_b], QUANTILES)
                    + 0.35 * huber(dq[:, 2], t_qtr[idx_b])
                    + 0.9 * huber(lrng, t_rtr[idx_b])
                )
                if not torch.isfinite(loss):
                    continue
                loss.backward()
                nn.utils.clip_grad_norm_(model.parameters(), 1.0)
                opt.step()
                ep_losses.append(float(loss.item()))
            sched.step()
            tr_loss = float(np.mean(ep_losses)) if ep_losses else 0.0

            val_loss = None
            if t_sva is not None:
                model.eval()
                with torch.no_grad():
                    vdq, vrng = model(t_sva, t_cva, t_eva)
                    vloss = float(
                        (
                            1.0 * pinball_quantile_loss(vdq, t_qva, QUANTILES)
                            + 0.35 * huber(vdq[:, 2], t_qva)
                            + 0.9 * huber(vrng, t_rva)
                        ).item()
                    )
                    val_loss = vloss
                    if math.isfinite(vloss) and vloss < best_val:
                        best_val = vloss
                        best_epoch = ep
                        best_state = {k: v.cpu().clone() for k, v in model.state_dict().items()}
            ep_hist.append({"epoch": ep, "train_loss": tr_loss, "val_loss": val_loss})

        if t_sva is not None:
            model.load_state_dict(best_state)
        model.eval()
        models.append(model)
        seed_histories.append(ep_hist)
        best_epochs.append(best_epoch)

        if t_sva is not None:
            with torch.no_grad():
                vdq_best, _ = model(t_sva, t_cva, t_eva)
                val_preds_bps.append(vdq_best.cpu().numpy() * bps_scale)

    cqr_margin_bps = 0.0
    if t_sva is not None and val_preds_bps:
        val_q_mean = np.sort(np.mean(val_preds_bps, axis=0), axis=1)
        cqr_margin_bps = _compute_cqr_margin(val_q_mean, y_bps_tr[tr_end:], alpha=0.20)

    avg_history: list[dict[str, Any]] = []
    for ei in range(epochs):
        tr_vals = [h[ei]["train_loss"] for h in seed_histories if h[ei]["train_loss"] is not None]
        va_vals = [h[ei]["val_loss"] for h in seed_histories if h[ei]["val_loss"] is not None]
        avg_history.append(
            {
                "epoch": ei + 1,
                "train_loss": round(float(np.mean(tr_vals)), 5) if tr_vals else 0.0,
                "val_loss": round(float(np.mean(va_vals)), 5) if va_vals else None,
            }
        )

    va_summary = [e["val_loss"] for e in avg_history if e["val_loss"] is not None]
    hist_info = {
        "best_epoch": int(round(float(np.mean(best_epochs)))) if best_epochs else 1,
        "best_val_loss": min(va_summary) if va_summary else None,
        "epochs": avg_history,
    }
    return models, scaler, bps_scale, cqr_margin_bps, hist_info


def _predict_xau_response_net(
    model_or_models: XauEventResponseNet | list[XauEventResponseNet],
    scaler: dict[str, np.ndarray],
    bps_scale: float,
    mkt_seq: np.ndarray,
    ctx: np.ndarray,
    event_ids: np.ndarray,
    cqr_margin_bps: float = 0.0,
) -> tuple[np.ndarray, np.ndarray]:
    """Kembalikan (bps_quantiles [N, 5], range_bps [N]) yang dijamin monoton."""
    models = model_or_models if isinstance(model_or_models, list) else [model_or_models]
    s, c = _apply_seq_ctx_scaler(scaler, mkt_seq, ctx)
    ts = torch.from_numpy(s.copy())
    tc = torch.from_numpy(c.copy())
    te = torch.from_numpy(np.array(event_ids, copy=True))
    dq_list: list[np.ndarray] = []
    lrng_list: list[np.ndarray] = []
    with torch.no_grad():
        for m in models:
            m.eval()
            dq, lrng = m(ts, tc, te)
            dq_list.append(dq.cpu().numpy())
            lrng_list.append(lrng.cpu().numpy())
    dq_mean = np.mean(dq_list, axis=0)
    lrng_mean = np.mean(lrng_list, axis=0)
    bps_q = _apply_cqr_margin(np.sort(dq_mean * bps_scale, axis=1), cqr_margin_bps)
    rng_bps = np.expm1(np.clip(lrng_mean, 0.0, 7.5))
    return bps_q, rng_bps


def _build_stage2_hist_df(panel: pd.DataFrame) -> pd.DataFrame:
    hist_mask = (
        (~panel["is_upcoming"])
        & panel["xau_release_bps"].notna()
        & panel["xau_release_range_bps"].notna()
        & panel["xau_pre_spot"].notna()
        & (panel["xau_pre_spot"] > 0.0)
        & panel["hist_surprise_z"].notna()
    )
    return panel[hist_mask].sort_values("release_ts").reset_index(drop=True)


def _evaluate_stage2_xau_dl(
    panel: pd.DataFrame,
    daily_mkt_df: pd.DataFrame,
) -> dict[str, Any]:
    """Expanding-window walk-forward CV regresi kontinu XauEventResponseNet dalam basis points."""
    hist_df = _build_stage2_hist_df(panel)
    seq_data = build_xau_market_sequences(hist_df, daily_mkt_df, seq_len=15)
    mkt_seq_all = seq_data["mkt_seq"]
    ctx_all = _build_xau_ctx_matrix(hist_df)
    ev_ids_all = hist_df["event_code"].map(EVENT_TO_ID).to_numpy(dtype=np.int64)
    lgbm_x_all = _build_xau_range_lgbm_matrix(hist_df, ev_ids_all)
    y_bps_all = hist_df["xau_release_bps"].to_numpy(dtype=float)
    y_rng_bps_all = hist_df["xau_release_range_bps"].to_numpy(dtype=float)
    y_pips_all = hist_df["xau_release_pips"].to_numpy(dtype=float)
    y_range_all = hist_df["xau_release_range_pips"].to_numpy(dtype=float)
    spot_h1_all = hist_df["xau_pre_spot"].to_numpy(dtype=float)
    spot_to_pips_all = spot_h1_all / 1000.0

    folds = _expanding_fold_slices(len(hist_df), min_train=max(280, int(len(hist_df) * 0.45)), n_folds=4)
    oos_preds_pips: dict[BackboneType, list[tuple[np.ndarray, np.ndarray]]] = {b: [] for b in BACKBONES}
    oos_preds_bps: dict[BackboneType, list[tuple[np.ndarray, np.ndarray]]] = {b: [] for b in BACKBONES}
    oos_pips: list[np.ndarray] = []
    oos_rng: list[np.ndarray] = []
    oos_bps: list[np.ndarray] = []
    oos_rng_bps: list[np.ndarray] = []
    oos_rng_base: list[np.ndarray] = []
    oos_rng_bps_base: list[np.ndarray] = []
    oos_meta: list[dict[str, Any]] = []
    fold_bounds: list[dict[str, Any]] = []

    for fi, (tr_end, te_end) in enumerate(folds, 1):
        val_n = max(25, int(tr_end * 0.15)) if tr_end >= 100 else 0
        tr_pure = tr_end - val_n
        fold_bounds.append(
            {
                "fold": fi,
                "train_n": tr_pure,
                "val_n": val_n,
                "test_n": te_end - tr_end,
                "train_span": f"{str(hist_df.loc[0, 'release_ts'])[:10]}..{str(hist_df.loc[tr_pure - 1, 'release_ts'])[:10]}",
                "test_span": f"{str(hist_df.loc[tr_end, 'release_ts'])[:10]}..{str(hist_df.loc[te_end - 1, 'release_ts'])[:10]}",
                "_te_slice_start": sum(len(x) for x in oos_pips),
                "_te_slice_end": sum(len(x) for x in oos_pips) + (te_end - tr_end),
            }
        )
        tr_rng_bps_med = {
            eid: float(np.median(y_rng_bps_all[:tr_end][ev_ids_all[:tr_end] == eid]))
            if np.any(ev_ids_all[:tr_end] == eid)
            else float(np.median(y_rng_bps_all[:tr_end]))
            for eid in range(4)
        }
        te_base_bps = np.array([tr_rng_bps_med[int(e)] for e in ev_ids_all[tr_end:te_end]], dtype=float)
        te_s2p = spot_to_pips_all[tr_end:te_end]
        oos_pips.append(y_pips_all[tr_end:te_end])
        oos_rng.append(y_range_all[tr_end:te_end])
        oos_bps.append(y_bps_all[tr_end:te_end])
        oos_rng_bps.append(y_rng_bps_all[tr_end:te_end])
        oos_rng_bps_base.append(te_base_bps)
        oos_rng_base.append(te_base_bps * te_s2p)
        for k in range(tr_end, te_end):
            oos_meta.append(
                {
                    "event_code": str(hist_df.loc[k, "event_code"]),
                    "release_timestamp_utc": hist_df.loc[k, "release_ts"].isoformat(),
                    "actual_pips": round(float(y_pips_all[k]), 1),
                    "actual_range_pips": round(float(y_range_all[k]), 1),
                    "actual_bps": round(float(y_bps_all[k]), 1),
                    "actual_range_bps": round(float(y_rng_bps_all[k]), 1),
                    "reference_spot_usd": round(float(spot_h1_all[k]), 2),
                }
            )

        fold_lgbm_str = _train_lgbm_range_model(lgbm_x_all[:tr_end], y_rng_bps_all[:tr_end])
        lgbm_rbps_te = _predict_lgbm_range_bps(fold_lgbm_str, lgbm_x_all[tr_end:te_end])

        for bb in BACKBONES:
            m, sc, bscale, cqr_bps, _ = _train_xau_response_net(
                bb,
                mkt_seq_all[:tr_end],
                ctx_all[:tr_end],
                ev_ids_all[:tr_end],
                y_bps_all[:tr_end],
                y_rng_bps_all[:tr_end],
                epochs=26,
                seeds=CV_SEEDS,
            )
            bq, rbps_dl = _predict_xau_response_net(
                m,
                sc,
                bscale,
                mkt_seq_all[tr_end:te_end],
                ctx_all[tr_end:te_end],
                ev_ids_all[tr_end:te_end],
                cqr_margin_bps=cqr_bps,
            )
            if lgbm_rbps_te is not None:
                rbps = (1.0 - HYBRID_RANGE_LGBM_WEIGHT) * rbps_dl + HYBRID_RANGE_LGBM_WEIGHT * lgbm_rbps_te
            else:
                rbps = rbps_dl
            pq = bq * te_s2p[:, None]
            rp = rbps * te_s2p
            oos_preds_bps[bb].append((bq, rbps))
            oos_preds_pips[bb].append((pq, rp))

    y_pips_oos = np.concatenate(oos_pips)
    y_rng_oos = np.concatenate(oos_rng)
    y_bps_oos = np.concatenate(oos_bps)
    y_rng_bps_oos = np.concatenate(oos_rng_bps)
    base_rng_oos = np.concatenate(oos_rng_base)
    base_rng_bps_oos = np.concatenate(oos_rng_bps_base)
    base_pips_mae = float(np.mean(np.abs(y_pips_oos)))  # Zero-drift baseline (0.0 pips)
    base_bps_mae = float(np.mean(np.abs(y_bps_oos)))
    base_rng_mae = float(np.mean(np.abs(y_rng_oos - base_rng_oos)))
    base_rng_bps_mae = float(np.mean(np.abs(y_rng_bps_oos - base_rng_bps_oos)))

    candidates: dict[str, dict[str, Any]] = {}
    best_bb: BackboneType = "lstm"
    best_score = -1e9
    q_by_bb: dict[BackboneType, np.ndarray] = {}
    r_by_bb: dict[BackboneType, np.ndarray] = {}
    bq_by_bb: dict[BackboneType, np.ndarray] = {}
    rbps_by_bb: dict[BackboneType, np.ndarray] = {}

    for bb in BACKBONES:
        disp = BACKBONE_DISPLAY_NAMES[bb]
        pq = np.vstack([x[0] for x in oos_preds_pips[bb]])
        rp = np.concatenate([x[1] for x in oos_preds_pips[bb]])
        bq = np.vstack([x[0] for x in oos_preds_bps[bb]])
        rbps = np.concatenate([x[1] for x in oos_preds_bps[bb]])
        q_by_bb[bb] = pq
        r_by_bb[bb] = rp
        bq_by_bb[bb] = bq
        rbps_by_bb[bb] = rbps

        p10, p50, p90 = pq[:, 0], pq[:, 2], pq[:, 4]
        n_oos = len(y_pips_oos)

        pips_mae = float(np.mean(np.abs(y_pips_oos - p50)))
        pips_rmse = float(np.sqrt(np.mean((y_pips_oos - p50) ** 2)))
        pips_skill = (1.0 - pips_mae / max(base_pips_mae, 1e-6)) * 100.0
        cov80 = float(np.mean((y_pips_oos >= p10) & (y_pips_oos <= p90)) * 100.0)
        pb_losses = [np.mean(np.maximum(q * (y_pips_oos - pq[:, qi]), (q - 1.0) * (y_pips_oos - pq[:, qi]))) for qi, q in enumerate(QUANTILES)]
        pips_pinball = float(np.mean(pb_losses))

        bps_p50 = bq[:, 2]
        bps_mae = float(np.mean(np.abs(y_bps_oos - bps_p50)))
        bps_skill = (1.0 - bps_mae / max(base_bps_mae, 1e-6)) * 100.0

        pips_ic, pips_ic_p = spearmanr(bps_p50, y_bps_oos)
        pips_ic = 0.0 if np.isnan(pips_ic) else float(pips_ic)
        pips_ic_p = 1.0 if np.isnan(pips_ic_p) else float(pips_ic_p)

        nonzero = np.abs(y_pips_oos) > 1e-6
        if np.any(nonzero):
            hits = int(np.sum(np.sign(p50[nonzero]) == np.sign(y_pips_oos[nonzero])))
            n_dir = int(np.sum(nonzero))
            dir_acc = hits / n_dir * 100.0
            dir_pval = float(binomtest(hits, n_dir, p=0.5, alternative="two-sided").pvalue)
        else:
            dir_acc, dir_pval = 50.0, 1.0

        rng_mae = float(np.mean(np.abs(y_rng_oos - rp)))
        rng_skill = (1.0 - rng_mae / max(base_rng_mae, 1e-6)) * 100.0
        rng_ic, rng_ic_p = spearmanr(rp, y_rng_oos)
        rng_ic = 0.0 if np.isnan(rng_ic) else float(rng_ic)
        rng_ic_p = 1.0 if np.isnan(rng_ic_p) else float(rng_ic_p)

        rng_bps_mae = float(np.mean(np.abs(y_rng_bps_oos - rbps)))
        rng_bps_skill = (1.0 - rng_bps_mae / max(base_rng_bps_mae, 1e-6)) * 100.0
        rng_bps_ic, _ = spearmanr(rbps, y_rng_bps_oos)
        rng_bps_ic = 0.0 if np.isnan(rng_bps_ic) else float(rng_bps_ic)

        candidates[disp] = {
            "n_oos": n_oos,
            "pips_mae": round(pips_mae, 1),
            "pips_baseline_mae": round(base_pips_mae, 1),
            "pips_skill_pct": round(pips_skill, 2),
            "pips_rmse": round(pips_rmse, 1),
            "pips_pinball_loss": round(pips_pinball, 2),
            "pips_rank_ic": round(pips_ic, 3),
            "pips_rank_ic_pvalue": round(pips_ic_p, 5),
            "bps_mae": round(bps_mae, 2),
            "bps_baseline_mae": round(base_bps_mae, 2),
            "bps_skill_pct": round(bps_skill, 2),
            "interval_80_coverage_pct": round(cov80, 1),
            "range_mae_pips": round(rng_mae, 1),
            "range_baseline_mae_pips": round(base_rng_mae, 1),
            "range_skill_pct": round(rng_skill, 2),
            "range_rank_ic": round(rng_ic, 3),
            "range_rank_ic_pvalue": round(rng_ic_p, 5),
            "range_bps_mae": round(rng_bps_mae, 2),
            "range_bps_skill_pct": round(rng_bps_skill, 2),
            "range_bps_rank_ic": round(rng_bps_ic, 3),
            "direction_accuracy_pct": round(dir_acc, 1),
            "direction_pvalue": round(dir_pval, 5),
        }

        combined = (
            (rng_bps_skill / 100.0)
            + rng_bps_ic * 0.4
            + (bps_skill / 100.0)
            + max(0.0, pips_ic) * 0.4
            - abs(cov80 - 80.0) * 0.003
        )
        if combined > best_score:
            best_score = combined
            best_bb = bb

    chosen_q = q_by_bb[best_bb]
    chosen_r = r_by_bb[best_bb]
    chosen_bq = bq_by_bb[best_bb]
    chosen_rbps = rbps_by_bb[best_bb]
    best_disp = BACKBONE_DISPLAY_NAMES[best_bb]
    fold_history: list[dict[str, Any]] = []
    for fb in fold_bounds:
        s0, s1 = fb.pop("_te_slice_start"), fb.pop("_te_slice_end")
        f_pmae = float(np.mean(np.abs(y_pips_oos[s0:s1] - chosen_q[s0:s1, 2])))
        f_rmae = float(np.mean(np.abs(y_rng_oos[s0:s1] - chosen_r[s0:s1])))
        fold_history.append(
            {
                **fb,
                "oos_metric_name": "Pips MAE / Range MAE",
                "oos_metric": round(f_pmae, 1),
                "oos_range_mae": round(f_rmae, 1),
            }
        )

    full_oos_records: list[dict[str, Any]] = []
    for k in range(len(oos_meta)):
        rec = dict(oos_meta[k])
        act_p = float(rec["actual_pips"])
        act_r = float(rec["actual_range_pips"])
        p10, p25, p50, p75, p90 = [float(chosen_q[k, qi]) for qi in range(5)]
        pred_r = float(chosen_r[k])
        rec.update(
            {
                "release_date": str(rec["release_timestamp_utc"])[:10],
                "model_name": best_disp,
                "pred_p10": round(p10, 1),
                "pred_p25": round(p25, 1),
                "pred_p50": round(p50, 1),
                "pred_p75": round(p75, 1),
                "pred_p90": round(p90, 1),
                "pred_bps_p50": round(float(chosen_bq[k, 2]), 2),
                "pred_range_pips": round(pred_r, 1),
                "pred_range_bps": round(float(chosen_rbps[k]), 2),
                "abs_error_pips": round(abs(act_p - p50), 1),
                "signed_error_pips": round(act_p - p50, 1),
                "range_abs_error_pips": round(abs(act_r - pred_r), 1),
                "within_80_interval": bool(p10 <= act_p <= p90),
                "direction_hit": (
                    bool(np.sign(act_p) == np.sign(p50)) if (abs(act_p) > 1e-6 and abs(p50) > 1e-6) else None
                ),
            }
        )
        full_oos_records.append(rec)
    oos_history = full_oos_records[-24:]

    prod_models, prod_scaler, prod_bscale, prod_cqr_bps, prod_hist = _train_xau_response_net(
        best_bb, mkt_seq_all, ctx_all, ev_ids_all, y_bps_all, y_rng_bps_all, epochs=45, seeds=PROD_SEEDS
    )
    prod_range_lgbm_str = _train_lgbm_range_model(lgbm_x_all, y_rng_bps_all)
    eff_lgbm_weight = HYBRID_RANGE_LGBM_WEIGHT if prod_range_lgbm_str else 0.0
    return {
        "backbone": best_bb,
        "display_name": best_disp,
        "model": prod_models[0],
        "models": prod_models,
        "scaler": prod_scaler,
        "bps_scale": prod_bscale,
        "pips_scale": prod_bscale,
        "cqr_margin_bps": prod_cqr_bps,
        "range_lgbm_model_str": prod_range_lgbm_str,
        "range_lgbm_weight": eff_lgbm_weight,
        "hist_df": hist_df,
        "full_oos_records": full_oos_records,
        "oos_evaluation": {
            "prediction_mode": "continuous_quantile_regression",
            "selected_model": best_disp,
            "range_model": "hybrid_dl_lgbm" if prod_range_lgbm_str else "dl_only",
            **candidates[best_disp],
            "cqr_margin_bps": round(prod_cqr_bps, 2),
            "candidates": candidates,
            "training_history": prod_hist,
            "fold_history": fold_history,
            "oos_history": oos_history,
        },
    }


def _bias_from_pips_p50(p50: float, threshold: float = 8.0) -> str:
    if p50 > threshold:
        return "BULLISH"
    if p50 < -threshold:
        return "BEARISH"
    return "NEUTRAL"


def _empirical_bucket_stats(pips_arr: np.ndarray, range_arr: np.ndarray, expected_sign: int, fallback_rng: float) -> dict[str, Any]:
    valid = pips_arr[np.isfinite(pips_arr)]
    valid_r = range_arr[np.isfinite(range_arr)]
    n = int(len(valid))
    typ_rng = float(np.median(valid_r)) if len(valid_r) > 0 else float(fallback_rng)
    if n == 0:
        return {
            "median_pips": 0.0,
            "p25_pips": round(-0.4 * typ_rng, 1),
            "p75_pips": round(0.4 * typ_rng, 1),
            "typical_range_pips": round(typ_rng, 1),
            "directional_consistency_pct": None,
            "sample_count": 0,
        }
    med = float(np.median(valid))
    p25 = float(np.percentile(valid, 25))
    p75 = float(np.percentile(valid, 75))
    if expected_sign != 0:
        cons = float(np.mean((valid > 0) if expected_sign > 0 else (valid < 0)) * 100.0)
    else:
        cons = float(max(np.mean(valid >= 0), np.mean(valid < 0)) * 100.0)
    return {
        "median_pips": round(med, 1),
        "p25_pips": round(p25, 1),
        "p75_pips": round(p75, 1),
        "typical_range_pips": round(typ_rng, 1),
        "directional_consistency_pct": round(cons, 1),
        "sample_count": n,
    }


def _format_val(val: float, code: str) -> str:
    if code == "nfp":
        return f"{val:+.0f}K"
    if code == "fomc":
        return f"{val:+.0f} bps"
    return f"{val:.2f}%"


def _infer_stage2_xau_dl(
    code: str,
    up_row_df: pd.DataFrame,
    daily_mkt_df: pd.DataFrame,
    stage1_entry: dict[str, Any],
    xau_dl_bundle: dict[str, Any],
) -> dict[str, Any]:
    """Inferensi DL pra-rilis (dl-bps -> pips proporsional spot H-1), volatilitas, dan 3 skenario XAU/USD."""
    hist_df = xau_dl_bundle["hist_df"]
    sub_hist = hist_df[hist_df["event_code"] == code]
    z_all = sub_hist["hist_surprise_z"].to_numpy(dtype=float)

    spot_h1 = _safe_float(up_row_df["xau_pre_spot"].iloc[0] if "xau_pre_spot" in up_row_df.columns else np.nan, default=0.0)
    if spot_h1 <= 0.0 and not daily_mkt_df.empty:
        spot_col = "xau_spot_close" if "xau_spot_close" in daily_mkt_df.columns else "close"
        if spot_col in daily_mkt_df.columns:
            valid_spots = daily_mkt_df[spot_col].dropna()
            if not valid_spots.empty:
                spot_h1 = _safe_float(valid_spots.iloc[-1], default=3000.0)
    if spot_h1 <= 0.0:
        spot_h1 = 3000.0
    scale_to_pips = spot_h1 / 1000.0

    bps_all = sub_hist["xau_release_bps"].to_numpy(dtype=float)
    r_bps_all = sub_hist["xau_release_range_bps"].to_numpy(dtype=float)
    y_all = bps_all * scale_to_pips
    r_all = r_bps_all * scale_to_pips

    typ_rng_bps = float(np.median(r_bps_all)) if len(r_bps_all) > 0 else 45.0
    global_r_bps = hist_df["xau_release_range_bps"].dropna().to_numpy(dtype=float)
    if len(global_r_bps) >= 12:
        rng_p33_bps = float(np.percentile(global_r_bps, 33))
        rng_p67_bps = float(np.percentile(global_r_bps, 67))
        vol_scope = "cross_event"
    else:
        rng_p33_bps = float(np.percentile(r_bps_all, 33)) if len(r_bps_all) >= 6 else typ_rng_bps * 0.8
        rng_p67_bps = float(np.percentile(r_bps_all, 67)) if len(r_bps_all) >= 6 else typ_rng_bps * 1.25
        vol_scope = "per_event"
    typ_rng = typ_rng_bps * scale_to_pips

    valid_stds = sub_hist["roll_std_12"].dropna()
    latest_std = float(valid_stds.iloc[-1]) if len(valid_stds) > 0 and float(valid_stds.iloc[-1]) > 1e-6 else float(sub_hist["target_value"].std() or 1.0)

    if code == "fomc":
        uncert = float(stage1_entry["predicted_p90"] - stage1_entry["predicted_p10"]) / 25.0
    else:
        uncert = (float(stage1_entry["predicted_p90"]) - float(stage1_entry["predicted_p10"])) / max(latest_std, 1e-6)

    up_seq = build_xau_market_sequences(up_row_df, daily_mkt_df, seq_len=15)["mkt_seq"]
    base_ctx = _build_xau_ctx_matrix(up_row_df)
    ev_ids = np.array([EVENT_TO_ID[code]], dtype=np.int64)
    models_or_model = xau_dl_bundle.get("models") or xau_dl_bundle["model"]
    bps_scale = float(xau_dl_bundle.get("bps_scale") or xau_dl_bundle["pips_scale"])
    cqr_bps = float(xau_dl_bundle.get("cqr_margin_bps", 0.0))
    range_lgbm_str = xau_dl_bundle.get("range_lgbm_model_str")
    range_lgbm_w = float(xau_dl_bundle.get("range_lgbm_weight", 0.0))

    def _run_counterfactual(z_val: float) -> tuple[np.ndarray, float]:
        ctx_cf = base_ctx.copy()
        ctx_cf[0, 0] = float(np.clip(z_val, -4.0, 4.0))
        ctx_cf[0, 1] = abs(ctx_cf[0, 0])
        ctx_cf[0, 2] = float(np.clip(uncert, 0.2, 5.0))
        bq, rbps = _predict_xau_response_net(
            models_or_model,
            xau_dl_bundle["scaler"],
            bps_scale,
            up_seq,
            ctx_cf,
            ev_ids,
            cqr_margin_bps=cqr_bps,
        )
        rbps_eff = float(rbps[0])
        if range_lgbm_str and range_lgbm_w > 0.0:
            x_cf_lgbm = _build_xau_range_lgbm_matrix(
                up_row_df, ev_ids, z_override=z_val, uncert_override=uncert
            )
            lgbm_rbps = _predict_lgbm_range_bps(range_lgbm_str, x_cf_lgbm)
            if lgbm_rbps is not None:
                rbps_eff = (1.0 - range_lgbm_w) * rbps_eff + range_lgbm_w * float(lgbm_rbps[0])
        return bq[0] * scale_to_pips, rbps_eff * scale_to_pips

    q_hawk, rng_hawk = _run_counterfactual(1.0)
    q_in, rng_in = _run_counterfactual(0.0)
    q_dov, rng_dov = _run_counterfactual(-1.0)

    beta_dl = round((float(q_hawk[2]) - float(q_dov[2])) / 2.0, 1)
    bias_thresh = max(8.0, round(typ_rng * 0.04, 1))

    if code == "fomc":
        probs = stage1_entry.get("fomc_probabilities") or {"cut": 0.1, "hold": 0.8, "hike": 0.1}
        raw_h = max(0.0, float(probs.get("hike", 0.1)))
        raw_i = max(0.0, float(probs.get("hold", 0.8)))
        raw_d = max(0.0, float(probs.get("cut", 0.1)))
        tot_p = max(raw_h + raw_i + raw_d, 1e-9)
        p_hawk, p_in, p_dov = raw_h / tot_p, raw_i / tot_p, raw_d / tot_p
        st_hawk = _empirical_bucket_stats(y_all[sub_hist["target_class"] == "hike"], r_all[sub_hist["target_class"] == "hike"], -1, typ_rng)
        st_in = _empirical_bucket_stats(y_all[sub_hist["target_class"] == "hold"], r_all[sub_hist["target_class"] == "hold"], 0, typ_rng)
        st_dov = _empirical_bucket_stats(y_all[sub_hist["target_class"] == "cut"], r_all[sub_hist["target_class"] == "cut"], 1, typ_rng)
    else:
        q_s1 = (
            float(stage1_entry["predicted_p10"]),
            float(stage1_entry["predicted_p25"]),
            float(stage1_entry["predicted_p50"]),
            float(stage1_entry["predicted_p75"]),
            float(stage1_entry["predicted_p90"]),
        )
        prev_val = float(stage1_entry["previous_value"])
        inline_band = max(0.25 * latest_std, 1e-6)
        raw_hawk = _estimate_prob_above_threshold(q_s1, prev_val + inline_band)
        raw_dov = 1.0 - _estimate_prob_above_threshold(q_s1, prev_val - inline_band)
        raw_in = max(0.05, 1.0 - raw_hawk - raw_dov)
        c_h = float(np.clip(raw_hawk, 0.05, 0.90))
        c_d = float(np.clip(raw_dov, 0.05, 0.90))
        c_i = float(np.clip(raw_in, 0.05, 0.90))
        tot_p = c_h + c_i + c_d
        p_hawk, p_in, p_dov = c_h / tot_p, c_i / tot_p, c_d / tot_p
        st_hawk = _empirical_bucket_stats(y_all[z_all > 0.67], r_all[z_all > 0.67], -1, typ_rng)
        st_in = _empirical_bucket_stats(y_all[np.abs(z_all) <= 0.67], r_all[np.abs(z_all) <= 0.67], 0, typ_rng)
        st_dov = _empirical_bucket_stats(y_all[z_all < -0.67], r_all[z_all < -0.67], 1, typ_rng)

    # Agregasi probabilistik persis Stage 1 -> Stage 2 agar ringkasan konsisten dengan 3 skenario
    q_base = p_hawk * q_hawk + p_in * q_in + p_dov * q_dov
    rng_base = float(p_hawk * rng_hawk + p_in * rng_in + p_dov * rng_dov)
    bps_base = q_base / scale_to_pips
    rng_bps_base = rng_base / scale_to_pips

    p10_b, p25_b, p50_b, p75_b, p90_b = [round(float(x), 1) for x in q_base]
    vol_regime = "TINGGI" if rng_bps_base >= rng_p67_bps else ("RENDAH" if rng_bps_base <= rng_p33_bps else "NORMAL")

    # Referensi Arah Teori Makro berdampingan (tanpa menimpa akurasi empiris model DL)
    eff_mag = max(abs(beta_dl), typ_rng * 0.08, 12.0)
    theory_hawk = -eff_mag
    theory_in = 0.0
    theory_dov = eff_mag
    macro_theory_p50 = round(float(p_hawk * theory_hawk + p_in * theory_in + p_dov * theory_dov), 1)
    macro_theory_bias = _bias_from_pips_p50(macro_theory_p50, threshold=bias_thresh)
    if beta_dl <= 0.0:
        direction_alignment = "ALIGNED"
        alignment_explanation = (
            "Arah teori makro dan pola empiris model AI sepakat: kejutan data lebih tinggi/hawkish "
            "cenderung menekan XAU/USD, sedangkan data lebih rendah/dovish cenderung mendorong XAU/USD."
        )
    else:
        direction_alignment = "DIVERGENT_PRICED_IN"
        alignment_explanation = (
            f"Secara teori makro, hasil hawkish cenderung menekan emas; namun secara empiris historis ({code.upper()}), "
            "emas sering bereaksi berlawanan karena ekspektasi pasar sudah terserap sebelum rilis (efek priced-in) "
            "atau dipengaruhi pernyataan lanjutan."
        )

    prob_hawk_pct = round(p_hawk * 100.0, 1)
    prob_in_pct = round(p_in * 100.0, 1)
    prob_dov_pct = round(max(0.0, 100.0 - prob_hawk_pct - prob_in_pct), 1)

    if code == "fomc":
        sc_defs = [
            ("hawkish", "Hawkish (Hike >= +25 bps)", "FOMC menaikkan suku bunga (>= +25 bps)", prob_hawk_pct, st_hawk, q_hawk, rng_hawk, "BEARISH", round(theory_hawk, 1)),
            ("inline", "Sesuai Proyeksi (Hold 0 bps)", "FOMC menahan suku bunga (Hold)", prob_in_pct, st_in, q_in, rng_in, "NEUTRAL", round(theory_in, 1)),
            ("dovish", "Dovish (Cut <= -25 bps)", "FOMC memangkas suku bunga (<= -25 bps)", prob_dov_pct, st_dov, q_dov, rng_dov, "BULLISH", round(theory_dov, 1)),
        ]
    else:
        prev_val = float(stage1_entry["previous_value"])
        inline_band = max(0.25 * latest_std, 1e-6)
        hi_cut = prev_val + inline_band
        lo_cut = prev_val - inline_band
        sc_defs = [
            ("hawkish", f"Hawkish (> {_format_val(hi_cut, code)})", f"Rilis di atas periode sebelumnya ({_format_val(hi_cut, code)})", prob_hawk_pct, st_hawk, q_hawk, rng_hawk, "BEARISH", round(theory_hawk, 1)),
            ("inline", f"Mendekati Sebelumnya ({_format_val(prev_val, code)})", f"Rilis di rentang {_format_val(lo_cut, code)} s.d. {_format_val(hi_cut, code)}", prob_in_pct, st_in, q_in, rng_in, "NEUTRAL", round(theory_in, 1)),
            ("dovish", f"Dovish (< {_format_val(lo_cut, code)})", f"Rilis di bawah periode sebelumnya ({_format_val(lo_cut, code)})", prob_dov_pct, st_dov, q_dov, rng_dov, "BULLISH", round(theory_dov, 1)),
        ]

    scenarios = []
    for key, label, cond, prob_pct, emp, q_cf, rng_cf, th_bias, th_p50 in sc_defs:
        cf_p10, _, cf_p50, _, cf_p90 = [round(float(x), 1) for x in q_cf]
        scenarios.append(
            {
                "scenario": key,
                "label": label,
                "trigger_condition": cond,
                "probability_pct": prob_pct,
                "expected_bias": _bias_from_pips_p50(cf_p50, threshold=bias_thresh),
                "dl_predicted_pips_p50": cf_p50,
                "dl_predicted_pips_p10": cf_p10,
                "dl_predicted_pips_p90": cf_p90,
                "dl_predicted_range_pips": round(rng_cf, 1),
                "macro_theory_bias": th_bias,
                "macro_theory_pips_p50": th_p50,
                **emp,
            }
        )

    return {
        "prediction_mode": "continuous_quantile_regression",
        "dl_model_name": xau_dl_bundle["display_name"],
        "reference_spot_usd": round(spot_h1, 2),
        "predicted_bps_p50": round(float(bps_base[2]), 1),
        "predicted_range_bps": round(float(rng_bps_base), 1),
        "predicted_pips_p10": p10_b,
        "predicted_pips_p25": p25_b,
        "predicted_pips_p50": p50_b,
        "predicted_pips_p75": p75_b,
        "predicted_pips_p90": p90_b,
        "predicted_usd_p10": round(p10_b / 10.0, 2),
        "predicted_usd_p50": round(p50_b / 10.0, 2),
        "predicted_usd_p90": round(p90_b / 10.0, 2),
        "expected_bias": _bias_from_pips_p50(p50_b, threshold=bias_thresh),
        "expected_median_pips": p50_b,
        "predicted_release_range_pips": round(rng_base, 1),
        "predicted_release_range_usd": round(rng_base / 10.0, 2),
        "typical_release_range_pips": round(typ_rng, 1),
        "volatility_regime": vol_regime,
        "volatility_scope": vol_scope,
        "beta_pips_per_sigma": beta_dl,
        "macro_theory_bias": macro_theory_bias,
        "macro_theory_pips_p50": macro_theory_p50,
        "direction_alignment": direction_alignment,
        "alignment_explanation": alignment_explanation,
        "scenarios": scenarios,
        "xau_oos_evaluation": xau_dl_bundle["oos_evaluation"],
    }


def _opt_round(v: Any, nd: int = 2) -> float | None:
    try:
        f = float(v)
        return round(f, nd) if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


def _build_upcoming_forecast_entry(
    code: str,
    meta: dict[str, Any],
    prod_bundle: dict[str, Any],
    ev_summary: dict[str, Any],
    xau_dl_bundle: dict[str, Any],
    daily_mkt_df: pd.DataFrame,
) -> dict[str, Any] | None:
    """Rakit entri Stage 1 + Stage 2 untuk satu event mendatang dari bundle terlatih atau checkpoint."""
    seq_b = prod_bundle["seq_bundle"]
    up_idx = np.where(seq_b["is_upcoming"])[0]
    if len(up_idx) == 0:
        return None

    ui = int(up_idx[0])
    X_seq_up = seq_b["X_seq"][ui : ui + 1]
    X_ctx_up = seq_b["X_ctx"][ui : ui + 1]
    anchor_up = seq_b["anchor_lag1"][ui : ui + 1]
    up_row = seq_b["df"].iloc[ui]
    up_row_df = seq_b["df"].iloc[ui : ui + 1].copy()
    prod_models = prod_bundle.get("models") or [prod_bundle["model"]]

    top_drivers = _extract_dl_top_drivers(
        prod_bundle, X_seq_up, X_ctx_up, anchor_up, is_fomc=(code == "fomc")
    )

    if code == "fomc":
        probs_vec = _predict_fomc_macro_net(
            prod_models,
            prod_bundle["scaler"],
            X_seq_up,
            X_ctx_up,
            temperature=float(prod_bundle.get("temperature", 1.0)),
        )[0]
        probs_dict = {
            "cut": round(float(probs_vec[0]), 4),
            "hold": round(float(probs_vec[1]), 4),
            "hike": round(float(probs_vec[2]), 4),
        }
        pred_cls = FOMC_CLASSES[int(np.argmax(probs_vec))].upper()
        prev_rate = round(_safe_float(up_row.get("prev_rate") or up_row.get("previous_value")), 2)
        exp_bps = round(-25.0 * probs_dict["cut"] + 25.0 * probs_dict["hike"], 1)
        fomc_qs = sorted(
            [
                -25.0 if probs_dict["cut"] >= 0.10 else min(0.0, exp_bps),
                -25.0 if probs_dict["cut"] >= 0.25 else min(0.0, exp_bps),
                exp_bps,
                25.0 if probs_dict["hike"] >= 0.25 else max(0.0, exp_bps),
                25.0 if probs_dict["hike"] >= 0.10 else max(0.0, exp_bps),
            ]
        )
        stage1_entry: dict[str, Any] = {
            "event_code": code,
            "event_name": meta["event_name"],
            "release_timestamp_utc": up_row["release_ts"].isoformat(),
            "is_scheduled_estimate": bool(up_row.get("is_scheduled_estimate", False)),
            "model_engine": "pytorch_deep_learning",
            "target_type": meta["target_type"],
            "unit": meta["unit"],
            "previous_value": prev_rate,
            "predicted_p50": exp_bps,
            "predicted_p10": fomc_qs[0],
            "predicted_p25": fomc_qs[1],
            "predicted_p75": fomc_qs[3],
            "predicted_p90": fomc_qs[4],
            "predicted_rate_p50": round(prev_rate + exp_bps / 100.0, 2),
            "expected_delta_vs_previous": exp_bps,
            "prob_above_previous": round(probs_dict["hike"] * 100.0, 1),
            "prob_below_previous": round(probs_dict["cut"] * 100.0, 1),
            "direction_bias": "HAWKISH" if pred_cls == "HIKE" else ("DOVISH" if pred_cls == "CUT" else "HOLD"),
            "fomc_probabilities": probs_dict,
            "fomc_predicted_action": pred_cls,
            "top_drivers": top_drivers,
            "oos_evaluation": ev_summary,
        }
    else:
        q_vec = _predict_continuous_macro_net(
            prod_models,
            prod_bundle["scaler"],
            prod_bundle["target_scale"],
            X_seq_up,
            X_ctx_up,
            anchor_up,
            cqr_margin=float(prod_bundle.get("cqr_margin", 0.0)),
        )[0]
        p10, p25, p50, p75, p90 = [float(x) for x in q_vec]
        prev_val = _safe_float(up_row["previous_value"])
        prob_above = _estimate_prob_above_threshold((p10, p25, p50, p75, p90), prev_val)
        delta_prev = p50 - prev_val
        dir_bias = "HIGHER" if prob_above >= 0.56 else ("LOWER" if prob_above <= 0.44 else "INLINE")
        nd = 0 if code == "nfp" else 3
        stage1_entry = {
            "event_code": code,
            "event_name": meta["event_name"],
            "release_timestamp_utc": up_row["release_ts"].isoformat(),
            "is_scheduled_estimate": bool(up_row.get("is_scheduled_estimate", False)),
            "model_engine": "pytorch_deep_learning",
            "target_type": meta["target_type"],
            "unit": meta["unit"],
            "previous_value": round(prev_val, nd),
            "predicted_p50": round(p50, nd),
            "predicted_p10": round(p10, nd),
            "predicted_p25": round(p25, nd),
            "predicted_p75": round(p75, nd),
            "predicted_p90": round(p90, nd),
            "predicted_rate_p50": None,
            "expected_delta_vs_previous": round(delta_prev, nd),
            "prob_above_previous": round(prob_above * 100.0, 1),
            "prob_below_previous": round((1.0 - prob_above) * 100.0, 1),
            "direction_bias": dir_bias,
            "fomc_probabilities": None,
            "fomc_predicted_action": None,
            "top_drivers": top_drivers,
            "oos_evaluation": ev_summary,
        }

    stage1_entry["macro_context_snapshot"] = {
        "cpi_yoy_pct": _opt_round(up_row.get("latest_cpi_yoy"), 2),
        "core_cpi_mom_pct": _opt_round(up_row.get("latest_core_cpi_mom"), 3),
        "core_cpi_yoy_pct": _opt_round(up_row.get("latest_core_cpi_yoy"), 2),
        "ppi_mom_pct": _opt_round(up_row.get("latest_ppi_mom"), 3),
        "ppi_yoy_pct": _opt_round(up_row.get("latest_ppi_yoy"), 2),
        "unrate_pct": _opt_round(up_row.get("latest_unrate"), 2),
        "wage_mom_pct": _opt_round(up_row.get("latest_wage_mom"), 3),
        "wage_yoy_pct": _opt_round(up_row.get("latest_wage_yoy"), 2),
        "us2y_yield_pct": _opt_round(up_row.get("us2y_level"), 2),
        "us10y_yield_pct": _opt_round(up_row.get("us10y_level"), 2),
        "yield_curve_2s10s_pct": _opt_round(up_row.get("yield_curve_2s10s"), 2),
        "fedfunds_implied_rate_pct": _opt_round(up_row.get("fedfunds_implied_rate"), 3),
    }

    if code == "fomc":
        implied_rate = _opt_round(up_row.get("fedfunds_implied_rate"), 3)
        if implied_rate is not None:
            fw_cut = _opt_round(up_row.get("fedwatch_prob_cut"), 4)
            fw_hold = _opt_round(up_row.get("fedwatch_prob_hold"), 4)
            fw_hike = _opt_round(up_row.get("fedwatch_prob_hike"), 4)
            prev_fomc = float(stage1_entry["previous_value"])
            stage1_entry["fedwatch_market_implied"] = {
                "source": "cme_fed_funds_futures_ZQ=F",
                "zq_price": _opt_round(up_row.get("zq_close"), 4),
                "implied_rate_pct": implied_rate,
                "current_target_mid_pct": round(prev_fomc - 0.125, 3),
                "implied_delta_bps": _opt_round(up_row.get("fedfunds_implied_delta_bps"), 1),
                "us2y_yield_pct": _opt_round(up_row.get("us2y_level"), 2),
                "us2y_minus_fed_rate_pct": _opt_round(up_row.get("us2y_minus_fed_rate"), 2),
                "yield_curve_2s10s_pct": _opt_round(up_row.get("yield_curve_2s10s"), 2),
                "probabilities": (
                    {"cut": fw_cut, "hold": fw_hold, "hike": fw_hike}
                    if (fw_cut is not None and fw_hold is not None and fw_hike is not None)
                    else None
                ),
            }
        else:
            stage1_entry["fedwatch_market_implied"] = None

    stage1_entry["xau_impact"] = _infer_stage2_xau_dl(
        code, up_row_df, daily_mkt_df, stage1_entry, xau_dl_bundle
    )
    return stage1_entry


def train_and_forecast_events_dl(
    calendar_path: str | Path = "data/raw/calendar/economic_calendar_enriched.csv",
    macro_path: str | Path = "data/raw/macro/macro_context.csv",
    price_path: str | Path = "data/raw/price/xauusd_h1_complete.csv",
    news_path: str | Path = "data/processed/news_corpus.jsonl",
    macro_ckpt_path: str | Path = DEFAULT_DL_MACRO_CKPT,
    xau_ckpt_path: str | Path = DEFAULT_DL_XAU_CKPT,
    forecasts_path: str | Path = DEFAULT_FORECASTS_PATH,
    eval_path: str | Path = DEFAULT_EVAL_PATH,
    scoreboard_path: str | Path = DEFAULT_SCOREBOARD_PATH,
    archive_dir: str | Path = DEFAULT_ARCHIVE_DIR,
    now_utc: datetime | None = None,
) -> dict[str, Any]:
    """Jalankan benchmark 3 arsitektur PyTorch DL (LSTM/GRU/Transformer) untuk Stage 1 & Stage 2."""
    _set_deterministic(42)
    panel = build_event_panel(
        calendar_path=calendar_path,
        macro_path=macro_path,
        price_path=price_path,
        news_path=news_path,
        now_utc=now_utc,
    )
    if panel.empty:
        return {"status": "unavailable", "reason": "Panel event kosong."}

    daily_mkt_df = build_daily_market_macro_frame(price_path=price_path, macro_path=macro_path)
    print("[DLForecaster] Panel siap, menjalankan Walk-Forward CV Stage 2 (XauEventResponseNet)...", flush=True)
    xau_dl_bundle = _evaluate_stage2_xau_dl(panel, daily_mkt_df)
    print(f"[DLForecaster] Stage 2 selesai: juara={xau_dl_bundle['display_name']}", flush=True)

    eval_by_event: dict[str, Any] = {}
    forecasts_out: list[dict[str, Any]] = []
    all_recent_oos: list[dict[str, Any]] = []
    all_macro_oos: list[dict[str, Any]] = []
    macro_state_dict: dict[str, Any] = {}

    for code, meta in EVENT_CODE_META.items():
        print(f"[DLForecaster] Walk-Forward CV Stage 1 ({code.upper()})...", flush=True)
        if code == "fomc":
            prod_bundle, ev_summary, recent_recs = _evaluate_stage1_fomc_dl(panel)
        else:
            prod_bundle, ev_summary, recent_recs, _ = _evaluate_stage1_continuous_dl(code, panel)

        eval_by_event[code] = ev_summary
        all_recent_oos.extend(recent_recs)
        all_macro_oos.extend(prod_bundle.get("full_oos_records") or [])
        prod_models = prod_bundle.get("models") or [prod_bundle["model"]]
        macro_state_dict[code] = {
            "backbone": prod_bundle["backbone"],
            "display_name": prod_bundle["display_name"],
            "state_dict": prod_models[0].state_dict(),
            "state_dicts": [m.state_dict() for m in prod_models],
            "scaler": prod_bundle["scaler"],
            "target_scale": prod_bundle.get("target_scale"),
            "cqr_margin": prod_bundle.get("cqr_margin", 0.0),
            "temperature": float(prod_bundle.get("temperature", 1.0)),
            "hidden_dim": int(prod_bundle.get("hidden_dim", 32)),
            "dropout": float(prod_bundle.get("dropout", 0.25)),
            "ctx_cols": prod_bundle["ctx_cols"],
        }

        stage1_entry = _build_upcoming_forecast_entry(
            code, meta, prod_bundle, ev_summary, xau_dl_bundle, daily_mkt_df
        )
        if stage1_entry is not None:
            forecasts_out.append(stage1_entry)

    forecasts_out.sort(key=lambda d: str(d["release_timestamp_utc"]))
    scoreboard = build_scoreboard_from_archive(
        Path(scoreboard_path),
        panel=panel,
        previous_upcoming=forecasts_out,
        oos_recent_records=all_recent_oos,
        now_utc=now_utc,
    )
    archive_summary = sync_forecast_archive(
        archive_dir=archive_dir,
        panel=panel,
        upcoming_forecasts=forecasts_out,
        full_macro_oos=all_macro_oos,
        full_xau_oos=xau_dl_bundle.get("full_oos_records") or [],
        now_utc=now_utc,
    )

    generated_at = _now_utc_iso()
    Path(macro_ckpt_path).parent.mkdir(parents=True, exist_ok=True)
    torch.save({"generated_at_utc": generated_at, "models": macro_state_dict}, macro_ckpt_path)

    xau_models = xau_dl_bundle.get("models") or [xau_dl_bundle["model"]]
    Path(xau_ckpt_path).parent.mkdir(parents=True, exist_ok=True)
    torch.save(
        {
            "generated_at_utc": generated_at,
            "backbone": xau_dl_bundle["backbone"],
            "display_name": xau_dl_bundle["display_name"],
            "state_dict": xau_models[0].state_dict(),
            "state_dicts": [m.state_dict() for m in xau_models],
            "scaler": xau_dl_bundle["scaler"],
            "bps_scale": xau_dl_bundle["bps_scale"],
            "pips_scale": xau_dl_bundle["pips_scale"],
            "cqr_margin_bps": xau_dl_bundle["cqr_margin_bps"],
            "range_lgbm_model_str": xau_dl_bundle.get("range_lgbm_model_str"),
            "range_lgbm_weight": float(xau_dl_bundle.get("range_lgbm_weight", 0.0)),
            "oos_evaluation": xau_dl_bundle["oos_evaluation"],
        },
        xau_ckpt_path,
    )

    eval_payload = {
        "status": "ok",
        "model_engine": "pytorch_deep_learning",
        "generated_at_utc": generated_at,
        "evaluation_method": "expanding_window_walk_forward_cv",
        "events": eval_by_event,
        "xau_response_model": xau_dl_bundle["oos_evaluation"],
    }
    Path(eval_path).parent.mkdir(parents=True, exist_ok=True)
    with open(eval_path, "w", encoding="utf-8") as f:
        json.dump(eval_payload, f, indent=2)

    forecasts_payload = {
        "status": "ok",
        "model_engine": "pytorch_deep_learning",
        "generated_at_utc": generated_at,
        "next_primary_event": forecasts_out[0] if forecasts_out else None,
        "forecasts": forecasts_out,
        "scoreboard": scoreboard,
        "archive": archive_summary,
    }
    Path(forecasts_path).parent.mkdir(parents=True, exist_ok=True)
    with open(forecasts_path, "w", encoding="utf-8") as f:
        json.dump(forecasts_payload, f, indent=2)
    _persist_forecasts_to_db(forecasts_payload, eval_payload=eval_payload)

    try:
        from src.models.mlflow_registry import get_tracking_uri, register_local_models

        if get_tracking_uri() and os.environ.get("MLFLOW_AUTO_REGISTER", "").strip().lower() in (
            "1",
            "true",
            "yes",
            "on",
        ):
            promote_auto = os.environ.get("MLFLOW_AUTO_PROMOTE", "").strip().lower() in (
                "1",
                "true",
                "yes",
                "on",
            )
            mlflow_res = register_local_models(
                model_keys=("macro_forecaster", "event_response"),
                promote=promote_auto,
            )
            print(f"[MLflow] Auto-register Stage 1 & 2 selesai: {mlflow_res.get('status')}")
    except Exception as exc:  # noqa: BLE001
        print(f"[MLflow] Peringatan: auto-register model gagal ({type(exc).__name__}: {exc})")

    return forecasts_payload


def _persist_forecasts_to_db(
    forecasts_payload: dict[str, Any],
    eval_payload: dict[str, Any] | None = None,
    *,
    mode_label: str = "",
) -> None:
    """Persist evaluasi & hasil inferensi event ke PostgreSQL secara non-fatal."""
    suffix = f" ({mode_label})" if mode_label else ""
    if eval_payload is not None:
        try:
            from src.db import record_model_evaluation

            record_model_evaluation(
                "event_walk_forward",
                eval_payload,
                model_engine=str(eval_payload.get("model_engine") or "pytorch_deep_learning"),
            )
        except Exception as exc:  # noqa: BLE001
            print(f"[DB] Peringatan: gagal simpan model_evaluations{suffix}: {exc}")
    try:
        from src.db import record_event_forecast_run

        record_event_forecast_run(forecasts_payload)
    except Exception as exc:  # noqa: BLE001
        print(f"[DB] Peringatan: gagal simpan event_forecast_runs{suffix}: {exc}")


def _load_stage1_models_from_ckpt(
    ckpt_entry: dict[str, Any],
    seq_dim: int,
    ctx_dim: int,
    is_fomc: bool,
) -> list[MacroSequenceNet]:
    backbone: BackboneType = ckpt_entry["backbone"]
    state_dicts = ckpt_entry.get("state_dicts") or [ckpt_entry["state_dict"]]
    out_dim = len(FOMC_CLASSES) if is_fomc else len(QUANTILES)
    hidden_dim = int(ckpt_entry.get("hidden_dim", 32))
    dropout = float(ckpt_entry.get("dropout", 0.25))
    models: list[MacroSequenceNet] = []
    for sd in state_dicts:
        m = MacroSequenceNet(
            backbone=backbone,
            seq_dim=seq_dim,
            ctx_dim=ctx_dim,
            out_dim=out_dim,
            hidden_dim=hidden_dim,
            dropout=dropout,
            is_quantile=not is_fomc,
        )
        m.load_state_dict(sd)
        m.eval()
        models.append(m)
    return models


def _load_stage2_models_from_ckpt(
    xau_ckpt: dict[str, Any],
    mkt_seq_dim: int,
) -> list[XauEventResponseNet]:
    backbone: BackboneType = xau_ckpt["backbone"]
    state_dicts = xau_ckpt.get("state_dicts") or [xau_ckpt["state_dict"]]
    models: list[XauEventResponseNet] = []
    for sd in state_dicts:
        m = XauEventResponseNet(
            backbone=backbone,
            mkt_seq_dim=mkt_seq_dim,
            ctx_dim=len(XAU_CTX_COLS),
            n_events=len(EVENT_TO_ID),
            hidden_dim=32,
            dropout=0.25,
        )
        m.load_state_dict(sd)
        m.eval()
        models.append(m)
    return models


def infer_events_from_checkpoints(
    calendar_path: str | Path | None = "data/raw/calendar/economic_calendar_enriched.csv",
    macro_path: str | Path | None = "data/raw/macro/macro_context.csv",
    price_path: str | Path | None = "data/raw/price/xauusd_h1_complete.csv",
    news_path: str | Path | None = "data/processed/news_corpus.jsonl",
    macro_ckpt_path: str | Path = DEFAULT_DL_MACRO_CKPT,
    xau_ckpt_path: str | Path = DEFAULT_DL_XAU_CKPT,
    forecasts_path: str | Path = DEFAULT_FORECASTS_PATH,
    eval_path: str | Path = DEFAULT_EVAL_PATH,
    scoreboard_path: str | Path = DEFAULT_SCOREBOARD_PATH,
    archive_dir: str | Path = DEFAULT_ARCHIVE_DIR,
    now_utc: datetime | None = None,
    write_files: bool = True,
) -> dict[str, Any]:
    """Inferensi cepat dari checkpoint .pt tersimpan tanpa melatih ulang Walk-Forward CV."""
    from src.models.mlflow_registry import resolve_model_artifact_path

    macro_p = (
        resolve_model_artifact_path("macro_forecaster", macro_ckpt_path)
        if str(macro_ckpt_path) == DEFAULT_DL_MACRO_CKPT
        else Path(macro_ckpt_path)
    )
    xau_p = (
        resolve_model_artifact_path("event_response", xau_ckpt_path)
        if str(xau_ckpt_path) == DEFAULT_DL_XAU_CKPT
        else Path(xau_ckpt_path)
    )
    if not macro_p.exists() or not xau_p.exists():
        if not write_files or os.environ.get("STATELESS_DB_FIRST", "").strip().lower() in ("1", "true", "yes", "on"):
            return {
                "status": "unavailable",
                "reason": f"Checkpoint DL belum ditemukan ({macro_p}, {xau_p}).",
            }
        return train_and_forecast_events_dl(
            calendar_path=calendar_path,
            macro_path=macro_path,
            price_path=price_path,
            news_path=news_path,
            macro_ckpt_path=macro_ckpt_path,
            xau_ckpt_path=xau_ckpt_path,
            forecasts_path=forecasts_path,
            eval_path=eval_path,
            scoreboard_path=scoreboard_path,
            archive_dir=archive_dir,
            now_utc=now_utc,
        )

    try:
        macro_ckpt = torch.load(macro_p, map_location="cpu", weights_only=False)
        xau_ckpt = torch.load(xau_p, map_location="cpu", weights_only=False)
        macro_models_ckpt = macro_ckpt.get("models") or {}
        if any(code not in macro_models_ckpt for code in EVENT_CODE_META):
            raise KeyError("Checkpoint macro tidak lengkap untuk semua event.")
    except Exception as exc:  # noqa: BLE001
        if not write_files or os.environ.get("STATELESS_DB_FIRST", "").strip().lower() in ("1", "true", "yes", "on"):
            return {
                "status": "unavailable",
                "reason": f"Checkpoint DL gagal dimuat pada mode stateless: {type(exc).__name__}: {exc}",
            }
        print(f"[DLForecaster] Checkpoint tidak bisa dimuat ({exc}); fallback train penuh...")
        return train_and_forecast_events_dl(
            calendar_path=calendar_path,
            macro_path=macro_path,
            price_path=price_path,
            news_path=news_path,
            macro_ckpt_path=macro_ckpt_path,
            xau_ckpt_path=xau_ckpt_path,
            forecasts_path=forecasts_path,
            eval_path=eval_path,
            scoreboard_path=scoreboard_path,
            archive_dir=archive_dir,
            now_utc=now_utc,
        )

    panel = build_event_panel(
        calendar_path=calendar_path,
        macro_path=macro_path,
        price_path=price_path,
        news_path=news_path,
        now_utc=now_utc,
    )
    if panel.empty:
        return {"status": "unavailable", "reason": "Panel event kosong."}

    daily_mkt_df = build_daily_market_macro_frame(price_path=price_path, macro_path=macro_path)
    hist_df = _build_stage2_hist_df(panel)
    if hist_df.empty:
        return {"status": "unavailable", "reason": "Data historis Stage 2 kosong."}

    eval_events: dict[str, Any] = {}
    eval_p = Path(eval_path)
    if eval_p.exists():
        try:
            loaded_eval = json.loads(eval_p.read_text(encoding="utf-8"))
            eval_events = loaded_eval.get("events") or {}
        except (OSError, json.JSONDecodeError):
            eval_events = {}

    sample_seq = build_xau_market_sequences(hist_df.iloc[-1:], daily_mkt_df, seq_len=15)["mkt_seq"]
    try:
        xau_models = _load_stage2_models_from_ckpt(xau_ckpt, mkt_seq_dim=int(sample_seq.shape[-1]))
        xau_dl_bundle: dict[str, Any] = {
            "backbone": xau_ckpt["backbone"],
            "display_name": xau_ckpt["display_name"],
            "model": xau_models[0],
            "models": xau_models,
            "scaler": xau_ckpt["scaler"],
            "bps_scale": xau_ckpt.get("bps_scale") or xau_ckpt.get("pips_scale"),
            "pips_scale": xau_ckpt.get("pips_scale") or xau_ckpt.get("bps_scale"),
            "cqr_margin_bps": xau_ckpt.get("cqr_margin_bps", 0.0),
            "range_lgbm_model_str": xau_ckpt.get("range_lgbm_model_str"),
            "range_lgbm_weight": float(xau_ckpt.get("range_lgbm_weight", 0.0)),
            "hist_df": hist_df,
            "oos_evaluation": xau_ckpt.get("oos_evaluation") or {},
        }

        forecasts_out: list[dict[str, Any]] = []
        for code, meta in EVENT_CODE_META.items():
            ckpt_e = macro_models_ckpt[code]
            seq_bundle = build_macro_sequences(panel, code, seq_len=12)
            if len(seq_bundle["X_seq"]) == 0:
                continue
            models = _load_stage1_models_from_ckpt(
                ckpt_e,
                seq_dim=int(seq_bundle["X_seq"].shape[-1]),
                ctx_dim=int(seq_bundle["X_ctx"].shape[-1]),
                is_fomc=(code == "fomc"),
            )
            prod_bundle = {
                "backbone": ckpt_e["backbone"],
                "display_name": ckpt_e["display_name"],
                "model": models[0],
                "models": models,
                "scaler": ckpt_e["scaler"],
                "target_scale": ckpt_e.get("target_scale"),
                "cqr_margin": ckpt_e.get("cqr_margin", 0.0),
                "temperature": float(ckpt_e.get("temperature", 1.0)),
                "hidden_dim": int(ckpt_e.get("hidden_dim", 32)),
                "dropout": float(ckpt_e.get("dropout", 0.25)),
                "ctx_cols": ckpt_e["ctx_cols"],
                "seq_bundle": seq_bundle,
            }
            ev_summary = eval_events.get(code) or {
                "selected_model": ckpt_e["display_name"],
                "n_oos": 0,
            }
            entry = _build_upcoming_forecast_entry(
                code, meta, prod_bundle, ev_summary, xau_dl_bundle, daily_mkt_df
            )
            if entry is not None:
                forecasts_out.append(entry)
    except Exception as exc:  # noqa: BLE001
        print(f"[DLForecaster] Inferensi checkpoint gagal ({exc}); fallback train penuh...")
        return train_and_forecast_events_dl(
            calendar_path=calendar_path,
            macro_path=macro_path,
            price_path=price_path,
            news_path=news_path,
            macro_ckpt_path=macro_ckpt_path,
            xau_ckpt_path=xau_ckpt_path,
            forecasts_path=forecasts_path,
            eval_path=eval_path,
            scoreboard_path=scoreboard_path,
            archive_dir=archive_dir,
            now_utc=now_utc,
        )

    forecasts_out.sort(key=lambda d: str(d["release_timestamp_utc"]))
    archive_summary = sync_forecast_archive(
        archive_dir=archive_dir,
        panel=panel,
        upcoming_forecasts=forecasts_out,
        full_macro_oos=[],
        full_xau_oos=[],
        now_utc=now_utc,
        write_files=write_files,
    )
    if write_files:
        scoreboard = build_scoreboard_from_archive(
            Path(scoreboard_path),
            panel=panel,
            previous_upcoming=forecasts_out,
            oos_recent_records=None,
            now_utc=now_utc,
        )
    else:
        scoreboard = {"pending": {}, "live_graded": [], "recent_oos_records": []}

    generated_at = _now_utc_iso()
    forecasts_payload = {
        "status": "ok",
        "model_engine": "pytorch_deep_learning",
        "inference_mode": "checkpoint_fast",
        "generated_at_utc": generated_at,
        "next_primary_event": forecasts_out[0] if forecasts_out else None,
        "forecasts": forecasts_out,
        "scoreboard": scoreboard,
        "archive": archive_summary,
    }
    if write_files:
        Path(forecasts_path).parent.mkdir(parents=True, exist_ok=True)
        with open(forecasts_path, "w", encoding="utf-8") as f:
            json.dump(forecasts_payload, f, indent=2)
    _persist_forecasts_to_db(forecasts_payload, mode_label="fast")

    return forecasts_payload


def refresh_upcoming_event_forecasts(
    calendar_path: str | Path | None = "data/raw/calendar/economic_calendar_enriched.csv",
    macro_path: str | Path | None = "data/raw/macro/macro_context.csv",
    price_path: str | Path | None = "data/raw/price/xauusd_h1_complete.csv",
    news_path: str | Path | None = "data/processed/news_corpus.jsonl",
    fast: bool = False,
    write_files: bool | None = None,
) -> dict[str, Any]:
    """Cascade re-forecast pasca rilis kalender atau pembaruan makro/berita."""
    stateless = os.environ.get("STATELESS_DB_FIRST", "").strip().lower() in ("1", "true", "yes", "on")
    eff_write = (not stateless) if write_files is None else bool(write_files)
    if fast:
        return infer_events_from_checkpoints(
            calendar_path=None if stateless else calendar_path,
            macro_path=None if stateless else macro_path,
            price_path=None if stateless else price_path,
            news_path=None if stateless else news_path,
            write_files=eff_write,
        )
    return train_and_forecast_events_dl(
        calendar_path=calendar_path or "data/raw/calendar/economic_calendar_enriched.csv",
        macro_path=macro_path or "data/raw/macro/macro_context.csv",
        price_path=price_path or "data/raw/price/xauusd_h1_complete.csv",
        news_path=news_path or "data/processed/news_corpus.jsonl",
    )


def refresh_event_forecasts_from_config(
    fast: bool = False,
    cfg: dict[str, Any] | None = None,
    write_files: bool | None = None,
) -> dict[str, Any]:
    """Helper tunggal membaca path config.yaml lalu menjalankan refresh event forecaster."""
    if cfg is None:
        from src.acquire.news import load_config

        cfg = load_config()
    data_cfg = cfg.get("data", {})
    cal_complete = data_cfg.get(
        "calendar_file_complete",
        "data/raw/calendar/economic_calendar_enriched.csv",
    )
    macro_file = cfg.get("macro", {}).get("output_file", "data/raw/macro/macro_context.csv")
    price_file = data_cfg.get("price_file_complete", "data/raw/price/xauusd_h1_complete.csv")
    corpus_file = data_cfg.get("news_corpus", "data/processed/news_corpus.jsonl")
    return refresh_upcoming_event_forecasts(
        calendar_path=cal_complete,
        macro_path=macro_file,
        price_path=price_file,
        news_path=corpus_file,
        fast=fast,
        write_files=write_files,
    )


if __name__ == "__main__":
    import sys
    import time

    fast_mode = "--fast" in sys.argv
    t0 = time.perf_counter()
    res = refresh_upcoming_event_forecasts(fast=fast_mode)
    dt = time.perf_counter() - t0
    print(f"DL Status: {res.get('status')} (mode={'fast' if fast_mode else 'train'}) | Elapsed: {dt:.1f}s | Forecasts: {len(res.get('forecasts', []))}")
    for fc in res.get("forecasts", []):
        ev = fc["oos_evaluation"]
        imp = fc["xau_impact"]
        xev = imp["xau_oos_evaluation"]
        print(
            f"- {fc['event_code'].upper():4s} ({fc['release_timestamp_utc'][:16]}) | "
            f"DL1={ev['selected_model']} MAE={ev['mae_model']} vs base={ev['mae_baseline']} ({ev['mae_skill_pct']:+.1f}%) | "
            f"P50={fc['predicted_p50']} [{fc['predicted_p10']}..{fc['predicted_p90']}] {fc['unit']} | "
            f"DL2={imp['dl_model_name']} ΔXAU={imp['predicted_pips_p50']:+.1f}p [{imp['predicted_pips_p10']:+.1f}..{imp['predicted_pips_p90']:+.1f}p] "
            f"Theory={imp.get('macro_theory_pips_p50', 0):+.1f}p ({imp.get('direction_alignment', '?')}) "
            f"Range={imp['predicted_release_range_pips']}p ({imp['volatility_regime']}) "
            f"[XAU OOS PipsMAE={xev['pips_mae']} Cov80={xev['interval_80_coverage_pct']}% RangeSkill={xev['range_skill_pct']:+.1f}% IC={xev['range_rank_ic']}]"
        )
