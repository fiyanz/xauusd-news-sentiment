"""Unit test offline untuk src/db.py (tanpa menyentuh TiDB Cloud / network)."""

from __future__ import annotations

import pandas as pd

from src.db import (
    classify_event_code,
    filter_mutable_archive_rows,
    is_db_configured,
    make_release_id,
    melt_macro_daily_df,
    pivot_macro_daily_rows,
)


def test_make_release_id_preserves_canonical_and_avoids_subevent_collision():
    ts = 1773405000
    assert classify_event_code("CPI m/m & y/y") == "CPI"
    assert classify_event_code("Core CPI m/m") == "CPI"

    id_primary = make_release_id("CPI", "CPI m/m & y/y", ts)
    id_core = make_release_id("CPI", "Core CPI m/m", ts)
    id_yoy = make_release_id("CPI", "CPI y/y", ts)

    assert id_primary == f"rel-CPI-{ts}"
    assert id_core != id_primary
    assert id_yoy != id_primary
    assert id_core != id_yoy


def test_melt_macro_daily_skips_nan_and_roundtrips():
    df = pd.DataFrame(
        [
            {
                "date": "2026-12-04 00:00:00+00:00",
                "us10y_raw_close": 4.21,
                "us10y_is_simulated": 0,
                "us10y_close": 4.21,
                "us10y_delta_1d": 0.03,
                "us10y_delta_5d": -0.05,
                "macro_us10y_lag1d": 4.21,
                "zq_raw_close": 95.93,
                "zq_is_simulated": 0,
                "zq_close": 95.93,
                "zq_delta_1d": 0.0,
                "zq_delta_5d": -0.02,
                "macro_zq_lag1d": 95.93,
                "fedfunds_implied_rate": 4.07,
                "fedfunds_implied_rate_delta_5d": 0.02,
                "yield_curve_2s10s": 0.52,
                "dxy_raw_close": float("nan"),
                "dxy_close": float("nan"),
                "dxy_delta_1d": float("nan"),
                "dxy_delta_5d": float("nan"),
                "macro_dxy_lag1d": float("nan"),
                "is_simulated": 0,
                "macro_status": "ok",
            }
        ]
    )

    melted = melt_macro_daily_df(df)
    codes = {r["series_code"] for r in melted}
    assert "us10y" in codes
    assert "zq" in codes
    assert "fedfunds_implied_rate" in codes
    assert "yield_curve_2s10s" in codes
    # dxy seluruh kolomnya NaN -> harus dilewati ketat agar tidak menimpa DB dengan null
    assert "dxy" not in codes

    pivoted = pivot_macro_daily_rows(melted)
    assert len(pivoted) == 1
    assert float(pivoted.loc[0, "us10y_close"]) == 4.21
    assert float(pivoted.loc[0, "fedfunds_implied_rate"]) == 4.07
    assert float(pivoted.loc[0, "yield_curve_2s10s"]) == 0.52


def test_is_db_configured_respects_disable_flag(monkeypatch):
    monkeypatch.setenv("DISABLE_DB_SYNC", "1")
    monkeypatch.setenv("DATABASE_URL", "postgres://user:pass@localhost:5432/db")
    assert is_db_configured() is False


def test_filter_mutable_archive_rows_protects_graded_live():
    rows = [
        {"record_id": "live:fomc:2026-09-18", "status": "graded"},
        {"record_id": "live:cpi:2026-12-10", "status": "pending"},
        {"record_id": "oos_walk_forward:nfp:2025-05-02", "status": "graded"},
    ]
    mutable = filter_mutable_archive_rows(rows, {"live:fomc:2026-09-18"})
    assert [r["record_id"] for r in mutable] == [
        "live:cpi:2026-12-10",
        "oos_walk_forward:nfp:2025-05-02",
    ]
