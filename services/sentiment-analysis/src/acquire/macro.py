"""Point-in-Time Macro Context Acquisition Engine (US10Y, US2Y, DXY, WTI Oil, Fed Funds Futures ZQ=F & Monthly BLS/FRED).

Downloads daily macro drivers from Yahoo Finance and FRED, enforces zero-lookahead
point-in-time lagging (shift 1 day), computes short-horizon change deltas, and builds
Point-in-Time conservative monthly macro indicators (PPIFIS, UNRATE, CES0500000003,
CPIAUCSL, CPILFESL).

Fallback policy: when a download fails the series stays ``NaN`` and the row is
marked ``is_simulated = true`` / ``macro_status = "unavailable"``. The previous
implementation silently substituted a random-walk series; that is gone.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

# Prevent directory from shadowing standard library modules
_script_dir = str(Path(__file__).resolve().parent)
if sys.path and sys.path[0] == _script_dir:
    sys.path.pop(0)

import numpy as np
import pandas as pd
import yfinance as yf
import yaml

from src.acquire.data_sources import (
    _fred_to_frame,
    _read_fred_cache,
    fetch_fred_series,
)

DEFAULT_TICKERS: dict[str, str] = {
    "us10y": "^TNX",
    "dxy": "DX-Y.NYB",
    "oil": "CL=F",
    "zq": "ZQ=F",
}

DEFAULT_FRED_DAILY_SERIES: dict[str, str] = {
    "us2y": "DGS2",
}

DEFAULT_MONTHLY_MACRO_SERIES: dict[str, dict[str, str]] = {
    "PPIFIS": {"label": "PPI Final Demand", "group": "ppi"},
    "UNRATE": {"label": "Unemployment Rate", "group": "labor"},
    "CES0500000003": {"label": "Average Hourly Earnings (All Private)", "group": "wages"},
    "CPIAUCSL": {"label": "CPI All Items (SA)", "group": "cpi"},
    "CPILFESL": {"label": "Core CPI Ex Food & Energy (SA)", "group": "core_cpi"},
}


def load_config() -> dict:
    """Load configuration from config.yaml."""
    config_path = Path("config.yaml")
    if not config_path.exists():
        config_path = Path("services/sentiment-analysis/config.yaml")
    with open(config_path, "r") as f:
        return yaml.safe_load(f)


def _download_series_yf(ticker: str, start_date: str = "2009-12-01", end_date: str | None = None) -> pd.Series:
    """Download single ticker closing price series via yfinance with error handling."""
    print(f"[Macro] Downloading {ticker} from {start_date}...")
    try:
        df = yf.download(ticker, start=start_date, end=end_date, progress=False)
        if df.empty:
            raise ValueError(f"Empty data returned for ticker {ticker}")

        if isinstance(df.columns, pd.MultiIndex):
            if "Close" in df.columns.levels[0]:
                close_df = df["Close"]
                if ticker in close_df.columns:
                    s = close_df[ticker]
                else:
                    s = close_df.iloc[:, 0]
            else:
                s = df.iloc[:, 0]
        elif "Close" in df.columns:
            s = df["Close"]
        else:
            s = df.iloc[:, 0]

        s = pd.to_numeric(s, errors="coerce").dropna()
        s.index = pd.to_datetime(s.index, utc=True).normalize()
        s = s[~s.index.duplicated(keep="last")]
        return s.sort_index()

    except Exception as e:
        print(f"[Macro] Warning: yfinance download failed for {ticker}: {e}")
        return pd.Series(dtype=float)


def _load_fred_daily_series(
    series_id: str,
    cache_max_age_hours: float = 24.0,
) -> tuple[pd.Series, str]:
    """Load FRED daily observations with stale cache fallback."""
    df, status = fetch_fred_series(series_id, cache_max_age_hours=cache_max_age_hours)
    if df.empty:
        stale = _read_fred_cache(f"fred_{series_id}.csv")
        if stale:
            df = _fred_to_frame(stale, series_id)
            status = "ok (cache stale)"
    if df.empty:
        return pd.Series(dtype=float), status

    clean = df.dropna(subset=["observation_date", "value"]).copy()
    if clean.empty:
        return pd.Series(dtype=float), "unavailable: empty numeric observations"

    idx = pd.to_datetime(clean["observation_date"], utc=True).dt.normalize()
    s = pd.Series(pd.to_numeric(clean["value"], errors="coerce").to_numpy(dtype=float), index=idx)
    s = s.dropna()
    s = s[~s.index.duplicated(keep="last")]
    return s.sort_index(), status


def _resolve_yf_cache_dir(output_path: str | None, cache_dir: str | Path | None = None) -> Path:
    if cache_dir is not None:
        return Path(cache_dir)
    if not output_path:
        return Path(os.environ.get("TMPDIR") or "/tmp") / "xauusd-cache"
    norm = str(output_path).replace("\\", "/")
    if norm.startswith("data/") or "/data/" in norm:
        return Path("data/cache")
    return Path(output_path).parent / "_yf_cache"


def _save_yf_cache(name: str, s: pd.Series, cache_dir: Path) -> None:
    if s.empty:
        return
    try:
        cache_dir.mkdir(parents=True, exist_ok=True)
        out = pd.DataFrame({"date": s.index.strftime("%Y-%m-%d"), "value": s.to_numpy(dtype=float)})
        out.to_csv(cache_dir / f"yf_{name}.csv", index=False)
    except OSError:
        pass


def _load_yf_cache(name: str, cache_dir: Path) -> pd.Series:
    p = cache_dir / f"yf_{name}.csv"
    if not p.exists():
        return pd.Series(dtype=float)
    try:
        df = pd.read_csv(p)
        if df.empty or "date" not in df.columns or "value" not in df.columns:
            return pd.Series(dtype=float)
        idx = pd.to_datetime(df["date"], utc=True).dt.normalize()
        s = pd.Series(pd.to_numeric(df["value"], errors="coerce").to_numpy(dtype=float), index=idx).dropna()
        s = s[~s.index.duplicated(keep="last")]
        return s.sort_index()
    except Exception:  # noqa: BLE001
        return pd.Series(dtype=float)


def _load_existing_csv_series(existing_df: pd.DataFrame | None, name: str) -> pd.Series:
    if existing_df is None or existing_df.empty:
        return pd.Series(dtype=float)
    raw_col = f"{name}_raw_close"
    if "date" not in existing_df.columns or raw_col not in existing_df.columns:
        return pd.Series(dtype=float)
    try:
        idx = pd.to_datetime(existing_df["date"], utc=True).dt.normalize()
        s = pd.Series(pd.to_numeric(existing_df[raw_col], errors="coerce").to_numpy(dtype=float), index=idx).dropna()
        s = s[~s.index.duplicated(keep="last")]
        return s.sort_index()
    except Exception:  # noqa: BLE001
        return pd.Series(dtype=float)


def fetch_and_align_macro_data(
    tickers: dict[str, str] | None = None,
    start_date: str = "2010-01-01",
    end_date: str | None = None,
    output_path: str | None = "data/raw/macro/macro_context.csv",
    lag_days: int = 1,
    fred_daily_series: dict[str, str] | None = None,
    cache_dir: str | Path | None = None,
) -> pd.DataFrame:
    """Acquire, align, compute deltas, and PIT-shift macro series.

    Zero-lookahead: features at date T only contain information from T - lag_days.
    Preserves previously cached or existing valid series when a transient network
    outage occurs instead of overwriting valid history with NaN.
    """
    if tickers is None and fred_daily_series is None:
        tickers = dict(DEFAULT_TICKERS)
        fred_daily_series = dict(DEFAULT_FRED_DAILY_SERIES)
    else:
        tickers = dict(tickers or {})
        fred_daily_series = dict(fred_daily_series or {})

    if output_path:
        os.makedirs(os.path.dirname(output_path) or ".", exist_ok=True)
    yf_cache_dir = _resolve_yf_cache_dir(output_path, cache_dir=cache_dir)

    existing_df: pd.DataFrame | None = None
    if output_path and os.path.exists(output_path):
        try:
            existing_df = pd.read_csv(output_path)
        except Exception:  # noqa: BLE001
            existing_df = None
    if existing_df is None or existing_df.empty:
        try:
            from src.db import load_macro_daily_df

            db_df = load_macro_daily_df()
            if db_df is not None and not db_df.empty:
                existing_df = db_df
        except Exception as exc:  # noqa: BLE001
            print(f"[DB] Gagal memuat fallback macro_daily_observations: {exc}")

    # Default to "today" so the artifact is never stale by construction.
    end_dt = pd.Timestamp(end_date, tz="UTC") if end_date else pd.Timestamp.now(tz="UTC")

    # Pre-buffer by 35 days so delta_5d and shift(1) have no NaNs on start_date
    pre_buffer_start = (pd.to_datetime(start_date, utc=True) - pd.Timedelta(days=35)).strftime("%Y-%m-%d")

    raw_series: dict[str, pd.Series] = {}
    series_status: dict[str, str] = {}
    for name, ticker in tickers.items():
        # yfinance `end` is exclusive; add a day so the requested end is included.
        end_iso = (end_dt + pd.Timedelta(days=1)).strftime("%Y-%m-%d")
        s = _download_series_yf(ticker, start_date=pre_buffer_start, end_date=end_iso)
        if not s.empty:
            _save_yf_cache(name, s, yf_cache_dir)
            series_status[name] = "ok"
        else:
            cached = _load_yf_cache(name, yf_cache_dir)
            if not cached.empty:
                s = cached
                series_status[name] = "ok (cache stale)"
            else:
                from_csv = _load_existing_csv_series(existing_df, name)
                if not from_csv.empty:
                    s = from_csv
                    series_status[name] = "ok (existing csv fallback)"
                else:
                    try:
                        from src.db import load_macro_daily_df

                        db_macro = load_macro_daily_df()
                        from_db = _load_existing_csv_series(db_macro, name)
                        if not from_db.empty:
                            s = from_db
                            series_status[name] = "ok (postgres fallback)"
                        else:
                            series_status[name] = "unavailable: download failed"
                    except Exception:  # noqa: BLE001
                        series_status[name] = "unavailable: download failed"
        raw_series[name] = s

    for name, series_id in fred_daily_series.items():
        s, status = _load_fred_daily_series(series_id, cache_max_age_hours=24.0)
        if not s.empty:
            s = s[(s.index >= pd.to_datetime(pre_buffer_start, utc=True)) & (s.index <= end_dt.normalize() + pd.Timedelta(days=1))]
        raw_series[name] = s
        series_status[name] = status if not s.empty else f"unavailable: {status}"

    all_names = list(raw_series.keys())
    valid_dates = [s.index.max() for s in raw_series.values() if not s.empty]
    max_dt = max(valid_dates) if valid_dates else end_dt.normalize()
    min_dt = pd.to_datetime(pre_buffer_start, utc=True)

    master_dates = pd.bdate_range(start=min_dt, end=max_dt, tz="UTC")

    aligned_raw: dict[str, pd.Series] = {}
    for name in all_names:
        s = raw_series[name]
        if s.empty:
            print(f"[Macro] {name}: source unavailable — leaving NaN and marking is_simulated.")
            aligned = pd.Series(np.nan, index=master_dates, name=name)
        else:
            aligned = s.reindex(master_dates)
            # Forward-fill only *observed* values; do not backfill before the
            # first real observation (that would invent history).
            aligned = aligned.ffill()
        aligned_raw[name] = aligned

    df_features = pd.DataFrame(index=master_dates)

    for name in all_names:
        s_raw = aligned_raw[name]
        is_sim = s_raw.isna()

        df_features[f"{name}_raw_close"] = s_raw
        df_features[f"{name}_is_simulated"] = is_sim.astype(int)

        delta_1d = s_raw.diff(1)
        delta_5d = s_raw.diff(5)

        df_features[f"{name}_close"] = s_raw.shift(lag_days)
        df_features[f"{name}_delta_1d"] = delta_1d.shift(lag_days)
        df_features[f"{name}_delta_5d"] = delta_5d.shift(lag_days)

        df_features[f"macro_{name}_lag1d"] = df_features[f"{name}_close"]
        df_features[f"macro_{name}_delta1d"] = df_features[f"{name}_delta_1d"]
        df_features[f"macro_{name}_delta5d"] = df_features[f"{name}_delta_5d"]

    if "zq" in aligned_raw:
        implied_raw = 100.0 - aligned_raw["zq"]
        df_features["fedfunds_implied_rate"] = implied_raw.shift(lag_days)
        df_features["fedfunds_implied_rate_delta_5d"] = implied_raw.diff(5).shift(lag_days)

    if "us10y_close" in df_features.columns and "us2y_close" in df_features.columns:
        df_features["yield_curve_2s10s"] = df_features["us10y_close"] - df_features["us2y_close"]

    # Row-level provenance flag: True when any underlying source was unavailable.
    df_features["is_simulated"] = (
        df_features[[f"{n}_is_simulated" for n in all_names]].max(axis=1).astype(int)
        if all_names
        else 0
    )
    df_features["macro_status"] = np.where(
        df_features["is_simulated"] == 1, "unavailable", "ok"
    )

    start_dt = pd.to_datetime(start_date, utc=True)
    df_sliced = df_features[df_features.index >= start_dt].copy()

    df_sliced = df_sliced.reset_index(names=["date"])
    df_sliced["date"] = df_sliced["date"].dt.strftime("%Y-%m-%d %H:%M:%S+00:00")

    if output_path:
        df_sliced.to_csv(output_path, index=False)
    try:
        from src.db import upsert_macro_daily_df

        db_rows = upsert_macro_daily_df(df_sliced)
        if db_rows > 0:
            print(f"[DB] Upserted {db_rows} rows into macro_daily_observations.")
    except Exception as exc:  # noqa: BLE001
        print(f"[DB] Peringatan: gagal sinkron macro_daily_observations: {exc}")
    n_sim = int(df_sliced["is_simulated"].sum())
    print(
        f"[Macro] Point-in-time macro context saved: {output_path} "
        f"({len(df_sliced)} rows, {n_sim} simulated/unavailable)."
    )
    print(f"[Macro] series status: {series_status}")
    return df_sliced


def _conservative_release_ts(obs_month: pd.Timestamp, series_id: str) -> pd.Timestamp:
    """Tetapkan timestamp rilis Point-in-Time konservatif di bulan M+1 (UTC)."""
    year = int(obs_month.year)
    month = int(obs_month.month) + 1
    if month > 12:
        month = 1
        year += 1

    if series_id in ("UNRATE", "CES0500000003"):
        d = pd.Timestamp(year=year, month=month, day=1, hour=13, minute=30, tz="UTC")
        while d.weekday() != 4:
            d += pd.Timedelta(days=1)
        if d.month == 1 and d.day == 1:
            d += pd.Timedelta(days=7)
        return d

    release_day = 15 if series_id in ("CPIAUCSL", "CPILFESL") else 16
    d = pd.Timestamp(year=year, month=month, day=release_day, hour=13, minute=30, tz="UTC")
    while d.weekday() >= 5:
        d += pd.Timedelta(days=1)
    return d


def fetch_and_align_monthly_macro_indicators(
    series_ids: list[str] | None = None,
    start_date: str = "2008-01-01",
    output_path: str = "data/raw/macro/macro_monthly_indicators.csv",
    cache_max_age_hours: float = 24.0,
) -> pd.DataFrame:
    """Ambil seri bulanan FRED (PPI, Unemployment, Upah, CPI YoY, Core CPI) + stempel PIT M+1."""
    target_series = list(series_ids or DEFAULT_MONTHLY_MACRO_SERIES.keys())
    os.makedirs(os.path.dirname(output_path) or ".", exist_ok=True)
    start_ts = pd.to_datetime(start_date, utc=True)

    frames: list[pd.DataFrame] = []
    statuses: dict[str, str] = {}

    for sid in target_series:
        df, status = fetch_fred_series(sid, cache_max_age_hours=cache_max_age_hours)
        if df.empty:
            stale = _read_fred_cache(f"fred_{sid}.csv")
            if stale:
                df = _fred_to_frame(stale, sid)
                status = "ok (cache stale)"
        statuses[sid] = status

        if df.empty:
            continue

        clean = df.dropna(subset=["observation_date", "value"]).copy()
        obs_dt = pd.to_datetime(clean["observation_date"], utc=True)
        clean["obs_month"] = pd.to_datetime(obs_dt.dt.strftime("%Y-%m-01"), utc=True)
        clean = clean.sort_values("obs_month").drop_duplicates("obs_month").reset_index(drop=True)
        vals = pd.to_numeric(clean["value"], errors="coerce")

        clean["series_id"] = sid
        clean["value"] = vals
        clean["mom_pct"] = vals.pct_change(1) * 100.0
        clean["yoy_pct"] = vals.pct_change(12) * 100.0
        clean["delta_1m"] = vals.diff(1)
        clean["delta_3m"] = vals.diff(3)
        clean["available_utc"] = [
            _conservative_release_ts(ts, sid).strftime("%Y-%m-%d %H:%M:%S+00:00")
            for ts in clean["obs_month"]
        ]
        clean["source"] = f"fred_csv:{sid}"
        clean = clean[clean["obs_month"] >= start_ts].copy()
        clean["obs_month"] = clean["obs_month"].dt.strftime("%Y-%m-%d")

        frames.append(
            clean[
                [
                    "series_id",
                    "obs_month",
                    "available_utc",
                    "value",
                    "mom_pct",
                    "yoy_pct",
                    "delta_1m",
                    "delta_3m",
                    "source",
                ]
            ]
        )

    out_df = (
        pd.concat(frames, ignore_index=True)
        if frames
        else pd.DataFrame(
            columns=[
                "series_id",
                "obs_month",
                "available_utc",
                "value",
                "mom_pct",
                "yoy_pct",
                "delta_1m",
                "delta_3m",
                "source",
            ]
        )
    )
    if not out_df.empty:
        out_df = out_df.sort_values(["available_utc", "series_id"]).reset_index(drop=True)
    out_df.to_csv(output_path, index=False)
    try:
        from src.db import upsert_macro_monthly_df

        db_monthly = upsert_macro_monthly_df(out_df)
        if db_monthly > 0:
            print(f"[DB] Upserted {db_monthly} rows into macro_monthly_indicators.")
    except Exception as exc:  # noqa: BLE001
        print(f"[DB] Peringatan: gagal sinkron macro_monthly_indicators: {exc}")
    print(
        f"[Macro] Monthly PIT macro indicators saved: {output_path} "
        f"({len(out_df)} rows) | statuses={statuses}"
    )
    return out_df


if __name__ == "__main__":
    cfg = load_config()
    m_cfg = cfg.get("macro", {})
    t_map = m_cfg.get("tickers", DEFAULT_TICKERS)
    f_map = m_cfg.get("fred_daily_series", DEFAULT_FRED_DAILY_SERIES)
    s_date = m_cfg.get("start_date", "2010-01-01")
    e_date = m_cfg.get("end_date")
    out = m_cfg.get("output_file", "data/raw/macro/macro_context.csv")
    monthly_out = m_cfg.get("monthly_output_file", "data/raw/macro/macro_monthly_indicators.csv")
    lag = m_cfg.get("lag_days", 1)

    fetch_and_align_macro_data(
        tickers=t_map,
        start_date=s_date,
        end_date=e_date,
        output_path=out,
        lag_days=lag,
        fred_daily_series=f_map,
    )
    fetch_and_align_monthly_macro_indicators(
        output_path=monthly_out,
    )
