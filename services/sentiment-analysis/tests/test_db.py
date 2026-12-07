"""Unit test offline untuk src/db.py (tanpa menyentuh TiDB Cloud / network)."""

from __future__ import annotations

import pandas as pd

from src.db import (
    _ARCHIVE_UPSERT_CONFLICT_SQL,
    _clean_bool,
    _extract_forecast_model_name,
    _prepare_calendar_records,
    _sanitize_http_url,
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

    # Nilai 0.0 valid tidak boleh berubah menjadi None akibat falsy `or`
    zq_obs = next(r for r in melted if r["series_code"] == "zq")
    assert zq_obs["delta_1d"] == 0.0

    pivoted = pivot_macro_daily_rows(melted)
    assert len(pivoted) == 1
    assert float(pivoted.loc[0, "us10y_close"]) == 4.21
    assert float(pivoted.loc[0, "zq_delta_1d"]) == 0.0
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


def test_clean_bool_and_prepare_calendar_records():
    assert _clean_bool(True) is True
    assert _clean_bool(False) is False
    assert _clean_bool(None) is False
    assert _clean_bool(float("nan")) is False
    assert _clean_bool("true") is True
    assert _clean_bool(0) is False

    df = pd.DataFrame(
        [
            {
                "timestamp_utc": "2026-12-10 13:30:00+00:00",
                "currency": "USD",
                "event_name": "CPI m/m & y/y",
                "impact": "HIGH",
                "actual": float("nan"),
                "forecast": 0.3,
                "previous": 0.35,
                "historical_std_dev": 0.15,
                "source": "bls_schedule",
                "is_simulated": False,
            },
            {
                "timestamp_utc": "2026-12-10 13:30:00+00:00",
                "currency": "USD",
                "event_name": "CPI m/m & y/y",
                "impact": "HIGH",
                "actual": float("nan"),
                "forecast": 0.29,
                "previous": 0.35,
                "historical_std_dev": 0.15,
                "source": "bls_schedule",
                "is_simulated": float("nan"),
            },
            {
                "timestamp_utc": "2026-12-10 13:30:00+00:00",
                "currency": "USD",
                "event_name": "Core CPI m/m",
                "impact": "HIGH",
                "actual": float("nan"),
                "forecast": 0.25,
                "previous": 0.3,
                "historical_std_dev": 0.12,
                "source": "bls_schedule",
                "is_simulated": False,
            },
        ]
    )

    event_types, releases = _prepare_calendar_records(df, now_sec=1_700_000_000)
    assert len(event_types) == 1
    # Duplicate (CPI m/m & y/y) deduped keeping last forecast=0.29; Core CPI m/m stays distinct
    assert len(releases) == 2
    by_name = {r["event_name"]: r for r in releases}
    assert by_name["CPI m/m & y/y"]["forecast"] == 0.29
    assert by_name["CPI m/m & y/y"]["id"].startswith("rel-CPI-")
    assert by_name["Core CPI m/m"]["id"] != by_name["CPI m/m & y/y"]["id"]
    assert by_name["CPI m/m & y/y"]["is_simulated"] is False


def test_sanitize_http_url_blocks_xss_schemes():
    assert _sanitize_http_url("https://example.com/news/1") == "https://example.com/news/1"
    assert _sanitize_http_url("  http://news.test/item?a=1 ") == "http://news.test/item?a=1"
    assert _sanitize_http_url("javascript:alert(1)") is None
    assert _sanitize_http_url("data:text/html,<script>alert(1)</script>") is None
    assert _sanitize_http_url("ftp://example.com/file") is None
    assert _sanitize_http_url("/relative/path") is None
    assert _sanitize_http_url("") is None


def test_extract_forecast_model_name_and_archive_atomic_guard():
    assert _extract_forecast_model_name({"model_name": "direct_ridge"}) == "direct_ridge"
    assert (
        _extract_forecast_model_name({"oos_evaluation": {"selected_model": "fomc_macro_net"}})
        == "fomc_macro_net"
    )
    assert _extract_forecast_model_name({}) is None

    assert "ON CONFLICT (dataset, record_id) DO UPDATE SET" in _ARCHIVE_UPSERT_CONFLICT_SQL
    assert "event_forecast_archive.source IN ('live', 'live_pre_release')" in _ARCHIVE_UPSERT_CONFLICT_SQL
    assert "event_forecast_archive.status = 'graded'" in _ARCHIVE_UPSERT_CONFLICT_SQL


def test_run_full_sync_marks_failed_when_exception_occurs_after_manifest(monkeypatch):
    import pytest
    import src.db as db_mod
    import src.pipeline.sync as sync_mod

    recorded: list[tuple[tuple, dict]] = []

    monkeypatch.setattr(db_mod, "start_pipeline_run", lambda *_a, **_kw: "run-test-1")
    monkeypatch.setattr(
        db_mod,
        "finish_pipeline_run",
        lambda *args, **kwargs: recorded.append((args, kwargs)),
    )

    def _boom(*, state_out: dict, **_kw):
        state_out["manifest"] = {"step": "ok"}
        state_out["event_forecasts"] = {"status": "ok", "forecasts": [{"event_code": "cpi"}]}
        raise RuntimeError("boom after manifest")

    monkeypatch.setattr(sync_mod, "_execute_full_sync", _boom)

    with pytest.raises(RuntimeError, match="boom after manifest"):
        sync_mod.run_full_sync()

    assert len(recorded) == 1
    args, kwargs = recorded[0]
    assert args[0] == "run-test-1"
    assert args[1] == "failed"
    assert "RuntimeError: boom after manifest" in (kwargs.get("error_message") or "")


def test_load_forecast_archive_respects_empty_db_filter_without_jsonl_fallback(monkeypatch, tmp_path):
    import src.db as db_mod
    import src.models.forecast_archive as archive_mod

    monkeypatch.setattr(archive_mod, "DEFAULT_ARCHIVE_DIR", str(tmp_path))
    monkeypatch.setattr(db_mod, "is_db_configured", lambda: True)
    monkeypatch.setattr(db_mod, "load_archive_rows_from_db", lambda **_kw: [])

    # Jika fallback ke JSONL keliru terjadi, file ini akan terbaca
    (tmp_path / "macro_pred_vs_actual.jsonl").write_text(
        '{"record_id":"stale-1","source":"oos_walk_forward","event_code":"cpi","release_date":"2026-01-01"}\n',
        encoding="utf-8",
    )

    out = archive_mod.load_forecast_archive(
        archive_dir=str(tmp_path),
        dataset="macro",
        source="live",
        event_code="cpi",
    )
    assert out["total_rows"] == 0
    assert out["rows"] == []
