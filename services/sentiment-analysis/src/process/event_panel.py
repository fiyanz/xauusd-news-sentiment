"""Point-in-Time Event Panel Builder untuk Pre-Event Macro Forecaster & Direct XAU/USD Impact.

Prinsip anti-kebocoran (strict Point-in-Time, t < T_release):
1. Target per event dibersihkan:
   - nfp  : perubahan payroll bulanan ΔNFP_k = (actual_t - actual_{t-1}) * 1000 (ribuan pekerja),
            bukan level total ~159 juta yang bersifat non-stasioner.
   - cpi  : inflasi bulanan (% m/m).
   - pce  : inflasi Core PCE bulanan (% m/m).
   - fomc : selisih suku bunga antar-meeting (bps) + kelas diskrit {cut, hold, hike},
            memperbaiki bug lag harian pada kolom previous di CSV.
2. Fitur autoregressive hanya memakai rilis historis sebelumnya (`actual.notna()` & ts < T_release).
3. Konteks makro (US10Y, DXY, Oil) di-join strict `macro_date < release_ts.normalize()`,
   karena baris macro_context adalah harga penutupan harian (EOD).
4. Fitur rantai kausal lintas-event (NFP -> CPI -> FOMC -> Core PCE) di-join strict
   `other_release_ts < this_release_ts`.
5. Sentimen berita pra-event diambil strict pada jendela `(T_release - 7d, T_release - 1m)`.
"""

from __future__ import annotations

import json
import math
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

EVENT_NAME_TO_CODE: dict[str, str] = {
    "Non-Farm Employment Change (NFP)": "nfp",
    "CPI m/m & y/y": "cpi",
    "Core PCE Price Index": "pce",
    "FOMC Statement & Rate Decision": "fomc",
}

EVENT_CODE_META: dict[str, dict[str, str]] = {
    "nfp": {
        "event_name": "Non-Farm Employment Change (NFP)",
        "unit": "K jobs",
        "target_type": "continuous",
    },
    "cpi": {
        "event_name": "CPI m/m & y/y",
        "unit": "% m/m",
        "target_type": "continuous",
    },
    "pce": {
        "event_name": "Core PCE Price Index",
        "unit": "% m/m",
        "target_type": "continuous",
    },
    "fomc": {
        "event_name": "FOMC Statement & Rate Decision",
        "unit": "bps",
        "target_type": "discrete_fomc",
    },
}

STAGE1_FEATURE_COLS: dict[str, list[str]] = {
    "nfp": [
        "lag_1",
        "lag_2",
        "lag_3",
        "lag_6",
        "lag_12",
        "roll_mean_3",
        "roll_mean_6",
        "roll_std_6",
        "momentum_1_3",
        "month_sin",
        "month_cos",
        "us10y_level",
        "us10y_delta_5d",
        "us10y_delta_20d",
        "us2y_level",
        "us2y_delta_20d",
        "yield_curve_2s10s",
        "dxy_level",
        "dxy_delta_5d",
        "dxy_delta_20d",
        "oil_level",
        "oil_delta_20d",
        "latest_cpi_mom",
        "latest_cpi_yoy",
        "latest_pce_mom",
        "latest_fomc_rate",
        "latest_unrate",
        "latest_unrate_delta_1m",
        "latest_unrate_delta_3m",
        "latest_wage_mom",
        "latest_wage_yoy",
        "pre_news_sentiment_7d",
        "pre_news_count_7d",
    ],
    "cpi": [
        "lag_1",
        "lag_2",
        "lag_3",
        "lag_6",
        "lag_12",
        "roll_mean_3",
        "roll_mean_6",
        "roll_std_6",
        "momentum_1_3",
        "month_sin",
        "month_cos",
        "us10y_level",
        "us10y_delta_5d",
        "us10y_delta_20d",
        "us2y_level",
        "yield_curve_2s10s",
        "dxy_level",
        "dxy_delta_5d",
        "dxy_delta_20d",
        "oil_level",
        "oil_delta_20d",
        "oil_delta_60d",
        "latest_nfp_k",
        "latest_nfp_3m_mean",
        "latest_pce_mom",
        "latest_fomc_rate",
        "latest_ppi_mom",
        "latest_ppi_yoy",
        "latest_cpi_yoy",
        "latest_core_cpi_yoy",
        "latest_unrate",
        "latest_wage_mom",
        "latest_wage_yoy",
        "pre_news_sentiment_7d",
        "pre_news_count_7d",
    ],
    "pce": [
        "lag_1",
        "lag_2",
        "lag_3",
        "lag_6",
        "lag_12",
        "roll_mean_3",
        "roll_mean_6",
        "roll_std_6",
        "momentum_1_3",
        "month_sin",
        "month_cos",
        "us10y_level",
        "us10y_delta_5d",
        "us10y_delta_20d",
        "us2y_level",
        "yield_curve_2s10s",
        "dxy_level",
        "dxy_delta_5d",
        "dxy_delta_20d",
        "oil_level",
        "oil_delta_20d",
        "oil_delta_60d",
        "latest_cpi_mom",
        "latest_cpi_3m_mean",
        "latest_cpi_yoy",
        "latest_core_cpi_mom",
        "latest_core_cpi_yoy",
        "days_since_latest_cpi",
        "latest_nfp_k",
        "latest_fomc_rate",
        "latest_ppi_mom",
        "latest_ppi_yoy",
        "latest_unrate",
        "latest_wage_mom",
        "latest_wage_yoy",
        "pre_news_sentiment_7d",
        "pre_news_count_7d",
    ],
    "fomc": [
        "prev_rate",
        "lag_1",
        "lag_2",
        "roll_mean_3",
        "us10y_level",
        "yield_minus_fed_rate",
        "us2y_level",
        "us2y_minus_fed_rate",
        "us2y_delta_20d",
        "yield_curve_2s10s",
        "fedfunds_implied_rate",
        "fedfunds_implied_delta_bps",
        "fedwatch_prob_cut",
        "fedwatch_prob_hold",
        "fedwatch_prob_hike",
        "latest_cpi_mom",
        "latest_cpi_yoy",
        "latest_core_cpi_yoy",
        "latest_pce_mom",
        "latest_ppi_yoy",
        "latest_nfp_3m_mean",
        "latest_unrate",
        "latest_unrate_delta_3m",
        "latest_wage_yoy",
        "pre_news_sentiment_7d",
    ],
}

DL_STAGE1_EXTRA_XAU_COLS: list[str] = [
    "xau_ret_5d",
    "xau_ret_20d",
    "xau_vol_5d",
    "xau_ma20_dist",
    "xau_rsi14_norm",
]

DL_STAGE1_CTX_COLS: dict[str, list[str]] = {
    code: (list(cols) if code == "fomc" else cols + DL_STAGE1_EXTRA_XAU_COLS)
    for code, cols in STAGE1_FEATURE_COLS.items()
}

DAILY_MKT_MACRO_COLS: list[str] = [
    "xau_ret_1d",
    "xau_ret_5d",
    "xau_ret_20d",
    "xau_range_pct",
    "xau_vol_5d",
    "xau_ma20_dist",
    "xau_rsi14_norm",
    "xau_atr14_pct",
    "us10y_level",
    "us10y_chg_1d",
    "us2y_level",
    "us2y_chg_1d",
    "yield_curve_2s10s",
    "dxy_ret_1d",
    "oil_ret_1d",
]

MACRO_SEQ_STEP_COLS: list[str] = [
    "target_value",
    "hist_surprise_vs_prev",
    "roll_std_6",
    "month_sin",
    "month_cos",
    "us10y_level",
    "dxy_level",
    "oil_level",
]


EXACT_PANEL_EVENT_CODES: dict[str, str] = {
    "non-farm employment change (nfp)": "nfp",
    "non-farm employment change": "nfp",
    "non-farm payrolls": "nfp",
    "cpi m/m & y/y": "cpi",
    "core pce price index": "pce",
    "fomc statement & rate decision": "fomc",
    "federal funds rate": "fomc",
}


def map_event_code(event_name: str | None) -> str | None:
    """Petakan HANYA 4 seri event Stage-1 kanonik agar event baru (Core CPI, PPI, dll.) tidak bertabrakan."""
    if not event_name:
        return None
    if event_name in EVENT_NAME_TO_CODE:
        return EVENT_NAME_TO_CODE[event_name]
    low = str(event_name).strip().lower()
    return EXACT_PANEL_EVENT_CODES.get(low)


def _next_monthly_schedule(event_code: str, after_ts: pd.Timestamp) -> pd.Timestamp:
    """Estimasi jadwal rilis berikutnya jika belum tercantum di CSV kalender."""
    year = after_ts.year
    month = after_ts.month + 1
    if month > 12:
        month = 1
        year += 1

    if event_code == "nfp":
        # Jumat pertama bulan berikutnya (hindari 1 Jan jika libur Tahun Baru)
        d = pd.Timestamp(year=year, month=month, day=1, hour=13, minute=30, tz="UTC")
        while d.weekday() != 4:
            d += pd.Timedelta(days=1)
        if d.month == 1 and d.day == 1:
            d += pd.Timedelta(days=7)
        return d
    if event_code == "cpi":
        d = pd.Timestamp(year=year, month=month, day=13, hour=13, minute=30, tz="UTC")
    elif event_code == "pce":
        d = pd.Timestamp(year=year, month=month, day=28, hour=13, minute=30, tz="UTC")
    else:
        # FOMC cadangan ~45 hari setelah rilis terakhir
        d = (after_ts + pd.Timedelta(days=42)).normalize() + pd.Timedelta(hours=19)

    while d.weekday() >= 5:
        d += pd.Timedelta(days=1)
    return d


def compute_fedwatch_probs_from_delta_bps(delta_bps: float) -> tuple[float, float, float]:
    """Konversi implied rate delta (bps relatif ke midpoint Fed) ke (cut, hold, hike)."""
    if delta_bps is None or not math.isfinite(float(delta_bps)):
        return (np.nan, np.nan, np.nan)
    x = float(np.clip(float(delta_bps) / 25.0, -1.0, 1.0))
    if x >= 0.0:
        return (0.0, round(1.0 - x, 4), round(x, 4))
    p_cut = abs(x)
    return (round(p_cut, 4), round(1.0 - p_cut, 4), 0.0)


def _prefer_db_source(path: Path | None) -> bool:
    """True bila runtime STATELESS_DB_FIRST aktif & PostgreSQL siap, atau path tidak ada di disk."""
    from src.db import is_db_configured

    if not is_db_configured():
        return False
    stateless = os.environ.get("STATELESS_DB_FIRST", "").strip().lower() in ("1", "true", "yes", "on")
    if stateless:
        return True
    return path is None or not path.exists()


def _load_macro_daily(macro_path: str | Path | None) -> pd.DataFrame:
    path = Path(macro_path) if macro_path is not None else None
    df: pd.DataFrame | None = None
    if _prefer_db_source(path):
        try:
            from src.db import load_macro_daily_df

            df = load_macro_daily_df()
        except Exception:  # noqa: BLE001
            df = None
    if (df is None or df.empty) and path is not None and path.exists():
        df = pd.read_csv(path)
    if df is None or df.empty or "date" not in df.columns:
        return pd.DataFrame()
    df["macro_date"] = pd.to_datetime(df["date"], utc=True, errors="coerce").dt.normalize()
    df = df.dropna(subset=["macro_date"]).sort_values("macro_date").drop_duplicates("macro_date")

    for col in ("us10y_close", "us2y_close", "dxy_close", "oil_close", "zq_close"):
        if col not in df.columns:
            df[col] = np.nan
        df[col] = pd.to_numeric(df[col], errors="coerce")

    df["us10y_level"] = df["us10y_close"]
    df["us10y_delta_5d"] = df["us10y_close"] - df["us10y_close"].shift(5)
    df["us10y_delta_20d"] = df["us10y_close"] - df["us10y_close"].shift(20)
    df["us10y_delta_60d"] = df["us10y_close"] - df["us10y_close"].shift(60)

    df["us2y_level"] = df["us2y_close"]
    df["us2y_delta_5d"] = df["us2y_close"] - df["us2y_close"].shift(5)
    df["us2y_delta_20d"] = df["us2y_close"] - df["us2y_close"].shift(20)
    df["us2y_delta_60d"] = df["us2y_close"] - df["us2y_close"].shift(60)
    df["yield_curve_2s10s"] = df["us10y_level"] - df["us2y_level"]

    zq_valid = df["zq_close"].where((df["zq_close"] >= 70.0) & (df["zq_close"] <= 105.0))
    df["zq_close"] = zq_valid
    df["fedfunds_implied_rate"] = 100.0 - zq_valid
    df["fedfunds_implied_delta_5d"] = (
        df["fedfunds_implied_rate"] - df["fedfunds_implied_rate"].shift(5)
    )
    df["fedfunds_implied_delta_20d"] = (
        df["fedfunds_implied_rate"] - df["fedfunds_implied_rate"].shift(20)
    )

    df["dxy_level"] = df["dxy_close"]
    df["dxy_delta_5d"] = df["dxy_close"] - df["dxy_close"].shift(5)
    df["dxy_delta_20d"] = df["dxy_close"] - df["dxy_close"].shift(20)

    df["oil_level"] = df["oil_close"]
    df["oil_delta_20d"] = df["oil_close"] - df["oil_close"].shift(20)
    df["oil_delta_60d"] = df["oil_close"] - df["oil_close"].shift(60)
    return df


def _resolve_monthly_macro_path(
    macro_path: str | Path | None,
    monthly_macro_path: str | Path | None,
) -> Path | None:
    if monthly_macro_path is not None:
        return Path(monthly_macro_path)
    if macro_path is None:
        return None
    p = Path(macro_path)
    if p.name == "macro_context.csv":
        candidate = p.with_name("macro_monthly_indicators.csv")
        if candidate.exists():
            return candidate
    return None


def _load_monthly_macro_indicators(monthly_path: Path | None) -> pd.DataFrame:
    df: pd.DataFrame | None = None
    if _prefer_db_source(monthly_path):
        try:
            from src.db import load_macro_monthly_df

            df = load_macro_monthly_df()
        except Exception:  # noqa: BLE001
            df = None
    if (df is None or df.empty) and monthly_path is not None and monthly_path.exists():
        df = pd.read_csv(monthly_path)
    if df is None or df.empty or "series_id" not in df.columns or "available_utc" not in df.columns:
        return pd.DataFrame()
    df["available_ts"] = pd.to_datetime(df["available_utc"], utc=True, errors="coerce")
    for col in ("value", "mom_pct", "yoy_pct", "delta_1m", "delta_3m"):
        if col not in df.columns:
            df[col] = np.nan
        df[col] = pd.to_numeric(df[col], errors="coerce")
    return df.dropna(subset=["available_ts"]).sort_values("available_ts").reset_index(drop=True)


def _load_price_h1(price_path: str | Path | None) -> pd.DataFrame:
    path = Path(price_path) if price_path is not None else None
    df: pd.DataFrame | None = None
    if _prefer_db_source(path):
        try:
            from src.db import load_price_candles_df

            df = load_price_candles_df("1h")
        except Exception:  # noqa: BLE001
            df = None
    if (df is None or df.empty) and path is not None and path.exists():
        df = pd.read_csv(path)
    if df is None or df.empty or "time" not in df.columns:
        return pd.DataFrame()
    df["bar_ts"] = pd.to_datetime(df["time"], utc=True, errors="coerce")
    df = df.dropna(subset=["bar_ts"]).sort_values("bar_ts").drop_duplicates("bar_ts").reset_index(drop=True)
    for col in ("open", "high", "low", "close"):
        df[col] = pd.to_numeric(df[col], errors="coerce")
    return df


def _load_news_corpus(news_path: str | Path | None) -> pd.DataFrame:
    path = Path(news_path) if news_path is not None else None
    rows: list[dict[str, Any]] = []
    if _prefer_db_source(path):
        try:
            from src.db import load_news_articles_records

            db_records = load_news_articles_records() or []
            for obj in db_records:
                ts = obj.get("time_published_utc")
                score = obj.get("overall_sentiment_score", obj.get("sentiment_score"))
                if ts is not None:
                    rows.append({"news_ts": ts, "sentiment": score if score is not None else 0.0})
        except Exception:  # noqa: BLE001
            rows = []
    if not rows and path is not None and path.exists():
        try:
            with open(path, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        obj = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    ts = obj.get("time_published_utc")
                    score = obj.get("overall_sentiment_score")
                    if ts is None:
                        continue
                    rows.append({"news_ts": ts, "sentiment": score if score is not None else 0.0})
        except OSError:
            return pd.DataFrame()
    if not rows:
        return pd.DataFrame()
    df = pd.DataFrame(rows)
    df["news_ts"] = pd.to_datetime(df["news_ts"], utc=True, errors="coerce")
    df["sentiment"] = pd.to_numeric(df["sentiment"], errors="coerce").fillna(0.0)
    return df.dropna(subset=["news_ts"]).sort_values("news_ts").reset_index(drop=True)


def _compute_single_event_series(df_cal: pd.DataFrame, now_ts: pd.Timestamp) -> pd.DataFrame:
    """Bersihkan deret waktu per event_code dan siapkan target + lag autoregressive."""
    parts: list[pd.DataFrame] = []

    for code, meta in EVENT_CODE_META.items():
        sub = df_cal[df_cal["event_code"] == code].copy().sort_values("release_ts").reset_index(drop=True)
        if sub.empty:
            continue

        sub["is_scheduled_estimate"] = False
        # Pastikan ada jadwal event mendatang (actual masih kosong & belum jauh lewat)
        has_future = bool(((sub["actual"].isna()) & (sub["release_ts"] >= now_ts - pd.Timedelta(hours=2))).any())
        if not has_future:
            last_ts = sub["release_ts"].max()
            next_ts = _next_monthly_schedule(code, max(last_ts, now_ts))
            sub = pd.concat(
                [
                    sub,
                    pd.DataFrame(
                        [
                            {
                                "release_ts": next_ts,
                                "timestamp_utc": next_ts.isoformat(),
                                "event_name": meta["event_name"],
                                "event_code": code,
                                "actual": np.nan,
                                "previous": np.nan,
                                "forecast": np.nan,
                                "is_simulated": True,
                                "is_scheduled_estimate": True,
                            }
                        ]
                    ),
                ],
                ignore_index=True,
            ).sort_values("release_ts").reset_index(drop=True)

        # Hanya baris historis nyata (actual ada) dan baris mendatang yang diikutkan
        is_hist = sub["actual"].notna()
        is_upcoming = sub["actual"].isna() & (sub["release_ts"] >= now_ts - pd.Timedelta(hours=2))
        sub = sub[is_hist | is_upcoming].copy().sort_values("release_ts").reset_index(drop=True)

        # Hitung target_value bersih hanya dari rilis aktual terdahulu
        actual_vals = pd.to_numeric(sub["actual"], errors="coerce")
        if code == "nfp":
            raw_prev = actual_vals.shift(1)
            target = (actual_vals - raw_prev) * 1000.0
            sub["raw_actual_level"] = actual_vals
            sub["raw_previous_level"] = raw_prev
            sub["target_value"] = target
            sub["target_class"] = pd.Series([None] * len(sub), dtype="object")
            sub["prev_rate"] = np.nan
        elif code == "fomc":
            prev_rate = actual_vals.ffill().shift(1)
            delta_bps = (actual_vals - prev_rate) * 100.0
            sub["raw_actual_level"] = actual_vals
            sub["raw_previous_level"] = prev_rate
            sub["prev_rate"] = prev_rate
            sub["target_value"] = delta_bps
            cls = np.where(
                delta_bps.isna(),
                None,
                np.where(delta_bps < -1.0, "cut", np.where(delta_bps > 1.0, "hike", "hold")),
            )
            sub["target_class"] = pd.Series(cls, dtype="object")
        else:
            sub["raw_actual_level"] = actual_vals
            sub["raw_previous_level"] = actual_vals.ffill().shift(1)
            sub["prev_rate"] = np.nan
            sub["target_value"] = actual_vals
            sub["target_class"] = pd.Series([None] * len(sub), dtype="object")

        # Lag & rolling strict masa lalu (shift >= 1 dari nilai target bersih)
        hist_target = sub["target_value"].ffill() if sub["actual"].isna().any() else sub["target_value"]
        # Penting: untuk baris mendatang, shift(1) = target rilis real terakhir; jangan sampai ffill membocorkan ke histori!
        # Karena itu hitung lag memakai deret real yang di-shift(1) per rilis nyata:
        real_mask = sub["actual"].notna()
        real_targets = sub.loc[real_mask, "target_value"]
        # Map setiap indeks ke histori real sebelum baris tsb
        lag_cols = [1, 2, 3, 6, 12]
        for k in lag_cols:
            sub[f"lag_{k}"] = np.nan
        sub["roll_mean_3"] = np.nan
        sub["roll_mean_6"] = np.nan
        sub["roll_std_6"] = np.nan
        sub["roll_std_12"] = np.nan
        sub["previous_value"] = np.nan

        real_indices = list(sub.index[real_mask])
        real_values = [float(sub.loc[idx, "target_value"]) if pd.notna(sub.loc[idx, "target_value"]) else np.nan for idx in real_indices]

        for pos in sub.index:
            ts_cur = sub.loc[pos, "release_ts"]
            past_vals = [
                val
                for idx, val in zip(real_indices, real_values)
                if idx < pos and sub.loc[idx, "release_ts"] < ts_cur and not math.isnan(val)
            ]
            if past_vals:
                sub.loc[pos, "previous_value"] = past_vals[-1]
            for k in lag_cols:
                if len(past_vals) >= k:
                    sub.loc[pos, f"lag_{k}"] = past_vals[-k]
            if len(past_vals) >= 1:
                robust_past = (
                    [float(np.clip(v, -1500.0, 1500.0)) for v in past_vals]
                    if code == "nfp"
                    else past_vals
                )
                w3 = robust_past[-3:]
                w6 = robust_past[-6:]
                w12 = robust_past[-12:]
                sub.loc[pos, "roll_mean_3"] = float(np.mean(w3))
                sub.loc[pos, "roll_mean_6"] = float(np.mean(w6))
                sub.loc[pos, "roll_std_6"] = float(np.std(w6, ddof=1)) if len(w6) >= 2 else 0.0
                sub.loc[pos, "roll_std_12"] = float(np.std(w12, ddof=1)) if len(w12) >= 2 else 0.0

        sub["momentum_1_3"] = sub["lag_1"] - sub["roll_mean_3"]
        sub["month_sin"] = np.sin(2.0 * np.pi * sub["release_ts"].dt.month / 12.0)
        sub["month_cos"] = np.cos(2.0 * np.pi * sub["release_ts"].dt.month / 12.0)
        sub["unit"] = meta["unit"]
        sub["target_type"] = meta["target_type"]
        sub["is_upcoming"] = sub["actual"].isna() & (sub["release_ts"] >= now_ts - pd.Timedelta(hours=2))
        parts.append(sub)

    if not parts:
        return pd.DataFrame()
    return pd.concat(parts, ignore_index=True).sort_values("release_ts").reset_index(drop=True)


def _ts_to_ns(series: pd.Series) -> np.ndarray:
    """Konversi Series datetime UTC ke int64 nanosecond secara konsisten."""
    dt = pd.to_datetime(series, utc=True, errors="coerce")
    return dt.astype("datetime64[ns, UTC]").astype("int64").to_numpy()


def _attach_cross_event_features(panel: pd.DataFrame) -> pd.DataFrame:
    """Join strictly prior actual releases across event types (ts_other < ts_cur)."""
    out = panel.copy()
    real_by_code: dict[str, tuple[np.ndarray, np.ndarray]] = {}
    for code in ("nfp", "cpi", "pce", "fomc"):
        sub = out[(out["event_code"] == code) & out["target_value"].notna()].sort_values("release_ts")
        ns_arr = _ts_to_ns(sub["release_ts"])
        if code == "fomc":
            vals = sub["raw_actual_level"].to_numpy(dtype=float)
            deltas = sub["target_value"].to_numpy(dtype=float)
            real_by_code["fomc_delta"] = (ns_arr, deltas)
            real_by_code["fomc_rate"] = (ns_arr, vals)
        else:
            vals = sub["target_value"].to_numpy(dtype=float)
            real_by_code[code] = (ns_arr, vals)

    for col in (
        "latest_nfp_k",
        "latest_nfp_3m_mean",
        "latest_cpi_mom",
        "latest_cpi_3m_mean",
        "days_since_latest_cpi",
        "latest_pce_mom",
        "latest_pce_3m_mean",
        "latest_fomc_rate",
        "latest_fomc_delta_bps",
    ):
        out[col] = np.nan

    ts_arr = _ts_to_ns(out["release_ts"])
    for i, ts_val in enumerate(ts_arr):
        for code, prefix in (("nfp", "latest_nfp_k"), ("cpi", "latest_cpi_mom"), ("pce", "latest_pce_mom")):
            if code in real_by_code:
                ots, ovals = real_by_code[code]
                mask = ots < ts_val
                if mask.any():
                    valid = ovals[mask]
                    out.iloc[i, out.columns.get_loc(prefix)] = float(valid[-1])
                    mean_col = {
                        "nfp": "latest_nfp_3m_mean",
                        "cpi": "latest_cpi_3m_mean",
                        "pce": "latest_pce_3m_mean",
                    }[code]
                    out.iloc[i, out.columns.get_loc(mean_col)] = float(np.mean(valid[-3:]))
                    if code == "cpi":
                        last_cpi_ns = int(ots[mask][-1])
                        out.iloc[i, out.columns.get_loc("days_since_latest_cpi")] = float(
                            (int(ts_val) - last_cpi_ns) / (86400.0 * 1e9)
                        )
        if "fomc_rate" in real_by_code:
            ots, ovals = real_by_code["fomc_rate"]
            mask = ots < ts_val
            if mask.any():
                out.iloc[i, out.columns.get_loc("latest_fomc_rate")] = float(ovals[mask][-1])
                _, dvals = real_by_code["fomc_delta"]
                out.iloc[i, out.columns.get_loc("latest_fomc_delta_bps")] = float(dvals[mask][-1])

    # Pastikan prev_rate FOMC konsisten terisi jika kolom kosong
    fomc_mask = out["event_code"] == "fomc"
    out.loc[fomc_mask, "prev_rate"] = out.loc[fomc_mask, "prev_rate"].fillna(
        out.loc[fomc_mask, "latest_fomc_rate"]
    )
    return out


def _attach_macro_features(panel: pd.DataFrame, macro_df: pd.DataFrame) -> pd.DataFrame:
    """Join macro EOD context STRICTLY BEFORE release day (`macro_date < release_date`)."""
    out = panel.copy()
    macro_cols = [
        "us10y_level",
        "us10y_delta_5d",
        "us10y_delta_20d",
        "us10y_delta_60d",
        "us2y_level",
        "us2y_delta_5d",
        "us2y_delta_20d",
        "us2y_delta_60d",
        "yield_curve_2s10s",
        "dxy_level",
        "dxy_delta_5d",
        "dxy_delta_20d",
        "oil_level",
        "oil_delta_20d",
        "oil_delta_60d",
        "zq_close",
        "fedfunds_implied_rate",
        "fedfunds_implied_delta_5d",
        "fedfunds_implied_delta_20d",
    ]
    derived_cols = [
        "yield_minus_fed_rate",
        "us2y_minus_fed_rate",
        "real_fed_rate",
        "fedfunds_implied_delta_bps",
        "fedwatch_prob_cut",
        "fedwatch_prob_hold",
        "fedwatch_prob_hike",
    ]
    if macro_df.empty:
        for col in macro_cols + derived_cols:
            out[col] = np.nan
        return out

    # Trik strict `<`: kurangi 1 detik dari midnight release UTC agar hari rilis TIDAK pernah cocok!
    out["_macro_lookup_ts"] = out["release_ts"].dt.normalize() - pd.Timedelta(seconds=1)
    right = macro_df[["macro_date"] + macro_cols].sort_values("macro_date")
    left_sorted = out.sort_values("_macro_lookup_ts").reset_index()

    merged = pd.merge_asof(
        left_sorted,
        right,
        left_on="_macro_lookup_ts",
        right_on="macro_date",
        direction="backward",
        allow_exact_matches=True,
    )
    merged = merged.set_index("index").sort_index()
    merged = merged.drop(columns=["_macro_lookup_ts", "macro_date"], errors="ignore")
    eff_rate = merged["prev_rate"].fillna(merged["latest_fomc_rate"])
    merged["yield_minus_fed_rate"] = merged["us10y_level"] - eff_rate
    merged["us2y_minus_fed_rate"] = merged["us2y_level"] - eff_rate
    merged["real_fed_rate"] = eff_rate - (merged["latest_cpi_3m_mean"] * 12.0)

    delta_bps = (merged["fedfunds_implied_rate"] - (eff_rate - 0.125)) * 100.0
    merged["fedfunds_implied_delta_bps"] = delta_bps
    probs = [compute_fedwatch_probs_from_delta_bps(v) for v in delta_bps.to_numpy(dtype=float)]
    merged["fedwatch_prob_cut"] = [p[0] for p in probs]
    merged["fedwatch_prob_hold"] = [p[1] for p in probs]
    merged["fedwatch_prob_hike"] = [p[2] for p in probs]
    return merged


def _attach_monthly_macro_features(
    panel: pd.DataFrame,
    monthly_df: pd.DataFrame,
) -> pd.DataFrame:
    """Join PPI, Unemployment Rate, Upah, CPI YoY, dan Core CPI secara strict PIT (`available_utc < release_ts`)."""
    out = panel.copy()
    monthly_target_cols = [
        "latest_ppi_mom",
        "latest_ppi_yoy",
        "latest_unrate",
        "latest_unrate_delta_1m",
        "latest_unrate_delta_3m",
        "latest_wage_mom",
        "latest_wage_yoy",
        "latest_cpi_yoy",
        "latest_core_cpi_mom",
        "latest_core_cpi_yoy",
    ]
    for col in monthly_target_cols:
        out[col] = np.nan
    if monthly_df.empty or out.empty:
        return out

    series_col_map: dict[str, dict[str, str]] = {
        "PPIFIS": {"mom_pct": "latest_ppi_mom", "yoy_pct": "latest_ppi_yoy"},
        "UNRATE": {
            "value": "latest_unrate",
            "delta_1m": "latest_unrate_delta_1m",
            "delta_3m": "latest_unrate_delta_3m",
        },
        "CES0500000003": {"mom_pct": "latest_wage_mom", "yoy_pct": "latest_wage_yoy"},
        "CPIAUCSL": {"yoy_pct": "latest_cpi_yoy"},
        "CPILFESL": {"mom_pct": "latest_core_cpi_mom", "yoy_pct": "latest_core_cpi_yoy"},
    }

    out["_monthly_cutoff_ts"] = out["release_ts"] - pd.Timedelta(seconds=1)
    for sid, col_rename in series_col_map.items():
        sub = monthly_df[monthly_df["series_id"] == sid]
        if sub.empty:
            continue
        right = sub[["available_ts"] + list(col_rename.keys())].rename(columns=col_rename).sort_values("available_ts")
        drop_existing = [c for c in col_rename.values() if c in out.columns]
        left_sorted = out.drop(columns=drop_existing).sort_values("_monthly_cutoff_ts").reset_index()
        merged = pd.merge_asof(
            left_sorted,
            right,
            left_on="_monthly_cutoff_ts",
            right_on="available_ts",
            direction="backward",
            allow_exact_matches=True,
        )
        out = merged.set_index("index").sort_index().drop(columns=["available_ts"], errors="ignore")

    return out.drop(columns=["_monthly_cutoff_ts"], errors="ignore")


def _attach_news_features(panel: pd.DataFrame, news_df: pd.DataFrame) -> pd.DataFrame:
    """Hitung sentimen & jumlah artikel pada jendela strict `(T - 7d, T - 1m)`."""
    out = panel.copy()
    out["pre_news_sentiment_7d"] = 0.0
    out["pre_news_count_7d"] = 0.0
    if news_df.empty:
        return out

    news_ns = _ts_to_ns(news_df["news_ts"])
    sent = news_df["sentiment"].to_numpy(dtype=float)

    seven_days_ns = int(7 * 86400 * 1e9)
    one_min_ns = int(60 * 1e9)
    rel_ns = _ts_to_ns(out["release_ts"])

    avg_scores = np.zeros(len(out), dtype=float)
    counts = np.zeros(len(out), dtype=float)
    for i, rns in enumerate(rel_ns):
        lo = np.searchsorted(news_ns, rns - seven_days_ns, side="left")
        hi = np.searchsorted(news_ns, rns - one_min_ns, side="right")
        if hi > lo:
            avg_scores[i] = float(np.mean(sent[lo:hi]))
            counts[i] = float(hi - lo)

    out["pre_news_sentiment_7d"] = avg_scores
    out["pre_news_count_7d"] = counts
    return out


def _attach_xau_release_targets(panel: pd.DataFrame, price_df: pd.DataFrame) -> pd.DataFrame:
    """Hitung reaksi langsung XAU/USD saat rilis (hanya untuk kalibrasi Stage 2)."""
    out = panel.copy()
    out["xau_release_pips"] = np.nan
    out["xau_release_range_pips"] = np.nan
    out["xau_release_spot"] = np.nan
    out["xau_release_bps"] = np.nan
    out["xau_release_range_bps"] = np.nan
    if price_df.empty:
        return out

    bar_ns_arr = _ts_to_ns(price_df["bar_ts"])
    bar_map = {
        int(ns): (o, h, l, c)
        for ns, o, h, l, c in zip(
            bar_ns_arr,
            price_df["open"],
            price_df["high"],
            price_df["low"],
            price_df["close"],
        )
    }
    bar_close = price_df["close"].to_numpy(dtype=float)
    rel_hour_ns = _ts_to_ns(out["release_ts"].dt.floor("h"))

    pips = np.full(len(out), np.nan, dtype=float)
    ranges = np.full(len(out), np.nan, dtype=float)
    rel_spot = np.full(len(out), np.nan, dtype=float)
    bps = np.full(len(out), np.nan, dtype=float)
    rng_bps = np.full(len(out), np.nan, dtype=float)
    for i, rns in enumerate(rel_hour_ns):
        if bool(out.iloc[i]["is_upcoming"]):
            continue
        bar = bar_map.get(int(rns))
        if bar is None:
            continue
        o, h, l, c = bar
        # Cari close bar H1 tepat sebelum jam rilis sebagai referensi bebas slip pra-rilis
        idx = int(np.searchsorted(bar_ns_arr, int(rns), side="left")) - 1
        prev_c = float(bar_close[idx]) if idx >= 0 and np.isfinite(bar_close[idx]) else float(o)
        if np.isfinite(prev_c) and prev_c > 0.0:
            rel_spot[i] = prev_c
        if np.isfinite(c) and np.isfinite(prev_c):
            pips[i] = (float(c) - prev_c) * 10.0
            if prev_c > 0.0:
                bps[i] = (float(c) - prev_c) / prev_c * 10_000.0
        if np.isfinite(h) and np.isfinite(l):
            ranges[i] = (float(h) - float(l)) * 10.0
            if np.isfinite(prev_c) and prev_c > 0.0:
                rng_bps[i] = (float(h) - float(l)) / prev_c * 10_000.0

    out["xau_release_pips"] = pips
    out["xau_release_range_pips"] = ranges
    out["xau_release_spot"] = rel_spot
    out["xau_release_bps"] = bps
    out["xau_release_range_bps"] = rng_bps
    return out


def _load_calendar_frame(calendar_path: str | Path | None) -> pd.DataFrame:
    cal_file = Path(calendar_path) if calendar_path is not None else None
    raw_cal: pd.DataFrame | None = None
    if _prefer_db_source(cal_file):
        try:
            from src.db import load_economic_calendar_df

            raw_cal = load_economic_calendar_df()
        except Exception:  # noqa: BLE001
            raw_cal = None
    if raw_cal is None or raw_cal.empty:
        if cal_file is None or not cal_file.exists():
            raise FileNotFoundError(f"Kalender tidak ditemukan di DB maupun di {cal_file}")
        raw_cal = pd.read_csv(cal_file)
    return raw_cal


def build_event_panel(
    calendar_path: str | Path | None = "data/raw/calendar/economic_calendar_enriched.csv",
    macro_path: str | Path | None = "data/raw/macro/macro_context.csv",
    price_path: str | Path | None = "data/raw/price/xauusd_h1_complete.csv",
    news_path: str | Path | None = "data/processed/news_corpus.jsonl",
    now_utc: datetime | None = None,
    monthly_macro_path: str | Path | None = None,
    calendar_df: pd.DataFrame | None = None,
) -> pd.DataFrame:
    """Bangun panel event historis + event mendatang langsung dari DB atau CSV."""
    raw_cal = calendar_df.copy() if calendar_df is not None else _load_calendar_frame(calendar_path)
    raw_cal["event_code"] = raw_cal["event_name"].map(map_event_code)
    raw_cal = raw_cal[raw_cal["event_code"].notna()].copy()
    raw_cal["release_ts"] = pd.to_datetime(raw_cal["timestamp_utc"], utc=True, errors="coerce")
    raw_cal = raw_cal.dropna(subset=["release_ts"]).sort_values("release_ts").reset_index(drop=True)

    now_ts = pd.Timestamp(now_utc or datetime.now(timezone.utc))
    if now_ts.tzinfo is None:
        now_ts = now_ts.tz_localize("UTC")
    else:
        now_ts = now_ts.tz_convert("UTC")

    panel = _compute_single_event_series(raw_cal, now_ts=now_ts)
    if panel.empty:
        return panel

    macro_df = _load_macro_daily(macro_path)
    resolved_monthly_path = _resolve_monthly_macro_path(macro_path, monthly_macro_path)
    monthly_df = _load_monthly_macro_indicators(resolved_monthly_path)
    price_df = _load_price_h1(price_path)
    news_df = _load_news_corpus(news_path)

    panel = _attach_cross_event_features(panel)
    panel = _attach_macro_features(panel, macro_df)
    panel = _attach_monthly_macro_features(panel, monthly_df)
    daily_mkt_df = _build_daily_frame_from_loaded(price_df, macro_df)
    panel = _attach_xau_prerelease_features(panel, daily_mkt_df)
    panel = _attach_news_features(panel, news_df)
    panel = _attach_xau_release_targets(panel, price_df)

    # Standardized surprise historis untuk kalibrasi Stage 2
    std_fallback = panel.groupby("event_code")["target_value"].transform("std").replace(0, np.nan).fillna(1.0)
    eff_std = panel["roll_std_12"].where(panel["roll_std_12"] > 1e-6, std_fallback)
    panel["hist_surprise_vs_prev"] = panel["target_value"] - panel["previous_value"]
    panel["hist_surprise_z"] = np.where(
        panel["event_code"] == "fomc",
        panel["target_value"] / 25.0,
        panel["hist_surprise_vs_prev"] / eff_std,
    )
    return panel


def _compute_rsi14(close: pd.Series) -> pd.Series:
    delta = close.diff()
    gain = delta.clip(lower=0.0).rolling(14, min_periods=5).mean()
    loss = (-delta.clip(upper=0.0)).rolling(14, min_periods=5).mean()
    rs = gain / loss.replace(0.0, np.nan)
    rsi = 100.0 - (100.0 / (1.0 + rs))
    return rsi.fillna(50.0)


def _build_daily_frame_from_loaded(price_df: pd.DataFrame, macro_df: pd.DataFrame) -> pd.DataFrame:
    """Bangun deret harian XAU/USD + makro (ketat kausal tanpa melihat hari depan)."""
    if price_df.empty:
        return pd.DataFrame(columns=["daily_date"] + DAILY_MKT_MACRO_COLS)

    p = price_df.copy()
    p["bar_date"] = p["bar_ts"].dt.normalize()
    daily = (
        p.sort_values("bar_ts")
        .groupby("bar_date", as_index=False)
        .agg({"open": "first", "high": "max", "low": "min", "close": "last"})
        .sort_values("bar_date")
        .reset_index(drop=True)
    )
    daily["daily_date"] = daily["bar_date"]
    close = daily["close"].astype(float).replace(0.0, np.nan)
    prev_c = close.shift(1)
    tr = pd.concat(
        [
            (daily["high"].astype(float) - daily["low"].astype(float)),
            (daily["high"].astype(float) - prev_c).abs(),
            (daily["low"].astype(float) - prev_c).abs(),
        ],
        axis=1,
    ).max(axis=1)
    daily["xau_spot_close"] = close
    daily["xau_ret_1d"] = np.log(close / prev_c)
    daily["xau_ret_5d"] = np.log(close / close.shift(5))
    daily["xau_ret_20d"] = np.log(close / close.shift(20))
    daily["xau_range_pct"] = (daily["high"].astype(float) - daily["low"].astype(float)) / close
    daily["xau_vol_5d"] = daily["xau_ret_1d"].rolling(5, min_periods=2).std()
    daily["xau_atr14_pct"] = (tr / prev_c.replace(0.0, np.nan)).rolling(14, min_periods=3).mean()
    ma20 = close.rolling(20, min_periods=5).mean()
    daily["xau_ma20_dist"] = (close - ma20) / ma20.replace(0.0, np.nan)
    daily["xau_rsi14_norm"] = (_compute_rsi14(close) - 50.0) / 50.0

    if not macro_df.empty:
        m = macro_df[
            ["macro_date", "us10y_level", "us2y_level", "yield_curve_2s10s", "dxy_level", "oil_level"]
        ].sort_values("macro_date")
        merged = pd.merge_asof(
            daily.sort_values("daily_date"),
            m,
            left_on="daily_date",
            right_on="macro_date",
            direction="backward",
            allow_exact_matches=True,
        )
    else:
        merged = daily.copy()
        merged["us10y_level"] = np.nan
        merged["us2y_level"] = np.nan
        merged["yield_curve_2s10s"] = np.nan
        merged["dxy_level"] = np.nan
        merged["oil_level"] = np.nan

    merged["us10y_chg_1d"] = merged["us10y_level"] - merged["us10y_level"].shift(1)
    merged["us2y_chg_1d"] = merged["us2y_level"] - merged["us2y_level"].shift(1)
    dxy = merged["dxy_level"].where(merged["dxy_level"] > 0)
    oil = merged["oil_level"].where(merged["oil_level"] > 0)
    merged["dxy_ret_1d"] = np.log(dxy / dxy.shift(1))
    merged["oil_ret_1d"] = np.log(oil / oil.shift(1))
    return merged.sort_values("daily_date").reset_index(drop=True)


def build_daily_market_macro_frame(
    price_path: str | Path | None = "data/raw/price/xauusd_h1_complete.csv",
    macro_path: str | Path | None = "data/raw/macro/macro_context.csv",
) -> pd.DataFrame:
    """Bangun deret harian XAU/USD + makro untuk encoder sequence PyTorch."""
    return _build_daily_frame_from_loaded(_load_price_h1(price_path), _load_macro_daily(macro_path))


def _attach_xau_prerelease_features(panel: pd.DataFrame, daily_mkt_df: pd.DataFrame) -> pd.DataFrame:
    """Join rezim teknikal XAU harian STRICTLY `< release_ts.normalize()` (H-1)."""
    out = panel.copy()
    join_cols = DL_STAGE1_EXTRA_XAU_COLS + ["xau_spot_close", "xau_atr14_pct"]
    for col in DL_STAGE1_EXTRA_XAU_COLS + ["xau_pre_spot", "xau_atr14_pct"]:
        out[col] = np.nan
    if daily_mkt_df.empty or out.empty:
        return out

    available_join = [c for c in join_cols if c in daily_mkt_df.columns]
    out["_xau_lookup_ts"] = out["release_ts"].dt.normalize() - pd.Timedelta(seconds=1)
    right = daily_mkt_df[["daily_date"] + available_join].sort_values("daily_date")
    drop_cols = [c for c in DL_STAGE1_EXTRA_XAU_COLS + ["xau_spot_close", "xau_pre_spot", "xau_atr14_pct"] if c in out.columns]
    left_sorted = out.drop(columns=drop_cols).sort_values("_xau_lookup_ts").reset_index()

    merged = pd.merge_asof(
        left_sorted,
        right,
        left_on="_xau_lookup_ts",
        right_on="daily_date",
        direction="backward",
        allow_exact_matches=True,
    )
    merged = merged.set_index("index").sort_index()
    if "xau_spot_close" in merged.columns:
        merged = merged.rename(columns={"xau_spot_close": "xau_pre_spot"})
    else:
        merged["xau_pre_spot"] = np.nan
    if "xau_atr14_pct" not in merged.columns:
        merged["xau_atr14_pct"] = np.nan
    return merged.drop(columns=["_xau_lookup_ts", "daily_date"], errors="ignore")


def build_macro_sequences(
    panel: pd.DataFrame,
    event_code: str,
    seq_len: int = 12,
) -> dict[str, Any]:
    """Bangun tensor sequence historis [N, seq_len, F_seq] dan konteks [N, F_ctx] per event."""
    sub = panel[panel["event_code"] == event_code].sort_values("release_ts").reset_index(drop=True)
    ctx_cols = DL_STAGE1_CTX_COLS[event_code]
    if sub.empty:
        return {
            "X_seq": np.zeros((0, seq_len, len(MACRO_SEQ_STEP_COLS)), dtype=np.float32),
            "X_ctx": np.zeros((0, len(ctx_cols)), dtype=np.float32),
            "anchor_lag1": np.zeros(0, dtype=np.float32),
            "y_target": np.zeros(0, dtype=np.float32),
            "y_class": np.array([], dtype=object),
            "is_upcoming": np.zeros(0, dtype=bool),
            "release_ts": sub["release_ts"],
            "ctx_cols": ctx_cols,
            "df": sub,
        }

    step_df = sub[MACRO_SEQ_STEP_COLS].copy()
    step_arr = step_df.to_numpy(dtype=float)
    is_real_hist = (~sub["is_upcoming"].to_numpy(dtype=bool)) & sub["target_value"].notna().to_numpy(dtype=bool)
    real_indices = [i for i, ok in enumerate(is_real_hist) if ok]

    n_rows = len(sub)
    n_seq_feat = len(MACRO_SEQ_STEP_COLS)
    X_seq = np.zeros((n_rows, seq_len, n_seq_feat), dtype=np.float32)

    for i in range(n_rows):
        ts_i = sub.loc[i, "release_ts"]
        past_idx = [j for j in real_indices if j < i and sub.loc[j, "release_ts"] < ts_i][-seq_len:]
        if past_idx:
            block = np.nan_to_num(step_arr[past_idx], nan=0.0)
            X_seq[i, seq_len - len(past_idx) :, :] = block.astype(np.float32)

    X_ctx = sub[ctx_cols].to_numpy(dtype=np.float32)
    anchor_col = "prev_rate" if event_code == "fomc" else "previous_value"
    anchor = sub[anchor_col].fillna(0.0).to_numpy(dtype=np.float32)
    y_target = sub["target_value"].to_numpy(dtype=np.float32)
    y_class = sub["target_class"].to_numpy(dtype=object)
    is_up = sub["is_upcoming"].to_numpy(dtype=bool)

    return {
        "X_seq": X_seq,
        "X_ctx": X_ctx,
        "anchor_lag1": anchor,
        "y_target": y_target,
        "y_class": y_class,
        "is_upcoming": is_up,
        "release_ts": sub["release_ts"],
        "ctx_cols": ctx_cols,
        "df": sub,
    }


def build_xau_market_sequences(
    panel: pd.DataFrame,
    daily_mkt_df: pd.DataFrame,
    seq_len: int = 15,
) -> dict[str, Any]:
    """Bangun sequence harian XAU+Makro [N, seq_len, 11] STRICTLY `< release_ts.normalize()`."""
    n_rows = len(panel)
    n_feat = len(DAILY_MKT_MACRO_COLS)
    mkt_seq = np.zeros((n_rows, seq_len, n_feat), dtype=np.float32)
    max_seq_dates_ns = np.full(n_rows, -1, dtype=np.int64)

    if daily_mkt_df.empty or panel.empty:
        return {
            "mkt_seq": mkt_seq,
            "mkt_cols": DAILY_MKT_MACRO_COLS,
            "max_seq_dates_ns": max_seq_dates_ns,
        }

    daily_sorted = daily_mkt_df.sort_values("daily_date").reset_index(drop=True)
    daily_ns = _ts_to_ns(daily_sorted["daily_date"])
    feat_arr = np.nan_to_num(daily_sorted[DAILY_MKT_MACRO_COLS].to_numpy(dtype=float), nan=0.0)
    rel_midnight_ns = _ts_to_ns(panel["release_ts"].dt.normalize())

    for i, mns in enumerate(rel_midnight_ns):
        # searchsorted(side='left') memberi indeks pertama dengan daily_ns >= mns;
        # slice [:idx] menjamin STRICTLY daily_date < release_date.normalize()!
        idx = int(np.searchsorted(daily_ns, int(mns), side="left"))
        start = max(0, idx - seq_len)
        window = feat_arr[start:idx]
        if len(window) > 0:
            mkt_seq[i, seq_len - len(window) :, :] = window.astype(np.float32)
            max_seq_dates_ns[i] = int(daily_ns[idx - 1])

    return {
        "mkt_seq": mkt_seq,
        "mkt_cols": DAILY_MKT_MACRO_COLS,
        "max_seq_dates_ns": max_seq_dates_ns,
    }
