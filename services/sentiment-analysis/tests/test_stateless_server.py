"""Offline unit tests for Fase 2 stateless DB-first serving & no-parquet /predict/news fallback."""

from __future__ import annotations

import numpy as np
import pytest
from fastapi.testclient import TestClient

import src.serve as serve_mod
from src.models.predict import predict_news_with_existing_model


def test_stateless_server_reads_from_db_when_files_missing_and_blocks_heavy_sync(
    tmp_path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setenv("STATELESS_DB_FIRST", "true")
    monkeypatch.setenv("ENABLE_HEAVY_PIPELINE_SYNC", "false")
    monkeypatch.setenv("DB_AUTO_BOOTSTRAP", "false")
    monkeypatch.setenv("ENABLE_NEWS_WATCHER", "false")
    monkeypatch.setenv("MLFLOW_AUTO_SYNC", "false")

    monkeypatch.setattr(serve_mod, "_PREDICTION_PATH", tmp_path / "missing_pred.json")
    monkeypatch.setattr(serve_mod, "_SIGNIFICANCE_PATH", tmp_path / "missing_sig.json")
    monkeypatch.setattr(serve_mod, "_EVENT_EVAL_PATH", tmp_path / "missing_eval.json")
    monkeypatch.setattr(serve_mod, "_EVENT_FORECASTS_PATH", tmp_path / "missing_fc.json")

    eval_store = {
        "latest_prediction": {
            "status": "ok",
            "signal": "BULLISH",
            "predicted_return_pct": 0.42,
            "model_champion": "Ridge_Linear",
        },
        "significance": {
            "status": "ok",
            "champion_model": "Ridge_Linear",
            "sentiment_adds_value": True,
        },
        "event_walk_forward": {
            "status": "ok",
            "model_engine": "pytorch_deep_learning",
            "events": {"nfp": {"direction_accuracy": 0.68}},
        },
    }
    monkeypatch.setattr(
        "src.db.load_latest_model_evaluation",
        lambda eval_type: eval_store.get(eval_type),
    )
    monkeypatch.setattr(
        "src.db.load_latest_event_forecasts_payload",
        lambda: {
            "status": "ok",
            "generated_at_utc": "2026-12-10T00:00:00Z",
            "forecasts": [{"event_code": "nfp", "predicted_p50": 180.0}],
        },
    )

    with TestClient(serve_mod.app) as client:
        pred = client.get("/prediction")
        assert pred.status_code == 200
        assert pred.json()["signal"] == "BULLISH"

        sig = client.get("/significance")
        assert sig.status_code == 200
        assert sig.json()["sentiment_adds_value"] is True

        ev_eval = client.get("/events/evaluation")
        assert ev_eval.status_code == 200
        assert ev_eval.json()["events"]["nfp"]["direction_accuracy"] == 0.68

        fc = client.get("/events/forecasts")
        assert fc.status_code == 200
        assert fc.json()["forecasts"][0]["event_code"] == "nfp"

        fc_nfp = client.get("/events/forecasts/nfp")
        assert fc_nfp.status_code == 200
        assert fc_nfp.json()["forecast"]["predicted_p50"] == 180.0

        sync_res = client.post("/sync")
        assert sync_res.status_code == 503
        assert sync_res.json()["status"] == "disabled"

        cal_res = client.post("/calendar/refresh")
        assert cal_res.status_code == 503
        assert cal_res.json()["status"] == "disabled"


def test_predict_news_uses_db_market_context_snapshot_without_parquet(
    tmp_path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setattr(
        "src.db.load_latest_model_evaluation",
        lambda eval_type: (
            {
                "generated_at_utc": "2026-12-10T05:00:00+00:00",
                "row": {
                    "time_bucket": "2026-12-10 04:00:00+00:00",
                    "p0": 2680.0,
                    "vol_pre": 0.004,
                    "z_score": 0.25,
                    "macro_us10y_lag1d": 4.2,
                    "macro_dxy_lag1d": 106.0,
                },
            }
            if eval_type == "market_context_latest"
            else ({"sentiment_adds_value": False} if eval_type == "significance" else None)
        ),
    )

    res = predict_news_with_existing_model(
        [
            {
                "title": "Gold climbs as US yields soften ahead of CPI",
                "summary": "Bullion prices rose steadily on softer dollar demand.",
            }
        ],
        features_parquet=str(tmp_path / "does_not_exist.parquet"),
        significance_path=str(tmp_path / "missing_significance.json"),
        encode_fn=lambda texts: np.zeros((len(texts), 384), dtype=float),
    )

    assert res["status"] == "success"
    assert res["current_price"] == 2680.0
    assert res["inference_mode"] == "fast_existing_model"
    assert res["sentiment_adds_value"] is False


def test_prediction_endpoint_computes_live_from_db_when_snapshot_and_file_missing(
    tmp_path, monkeypatch: pytest.MonkeyPatch
):
    import pandas as pd

    monkeypatch.setenv("STATELESS_DB_FIRST", "true")
    monkeypatch.setenv("DB_AUTO_BOOTSTRAP", "false")
    monkeypatch.setenv("ENABLE_NEWS_WATCHER", "false")
    monkeypatch.setenv("MLFLOW_AUTO_SYNC", "false")
    monkeypatch.setattr(serve_mod, "_PREDICTION_PATH", tmp_path / "missing_pred.json")
    monkeypatch.setattr(
        "src.models.predict.DEFAULT_BUCKETED_FEATURES_PARQUET",
        str(tmp_path / "missing_bucketed.parquet"),
    )

    monkeypatch.setattr("src.db.is_db_configured", lambda: True)
    monkeypatch.setattr("src.db.load_latest_model_evaluation", lambda eval_type: None)
    monkeypatch.setattr("src.db.record_model_evaluation", lambda *a, **kw: "eval-live-1")
    monkeypatch.setattr(
        "src.db.load_news_articles_records",
        lambda limit=None: [
            {
                "title": "Gold climbs on softer US yields",
                "summary": "Bullion supported ahead of CPI.",
                "overall_sentiment_score": 0.3,
            }
        ],
    )
    candle_limits: list[int | None] = []
    macro_limits: list[int | None] = []

    def fake_candles(timeframe="1h", limit=None):
        candle_limits.append(limit)
        return pd.DataFrame(
            [
                {"time": "2026-12-10 04:00:00+00:00", "close": 2670.0},
                {"time": "2026-12-10 05:00:00+00:00", "close": 2675.0},
                {"time": "2026-12-10 06:00:00+00:00", "close": 2682.5},
            ]
        )

    def fake_macro(limit_days=None):
        macro_limits.append(limit_days)
        return None

    monkeypatch.setattr("src.db.load_price_candles_df", fake_candles)
    monkeypatch.setattr("src.db.load_macro_daily_df", fake_macro)
    monkeypatch.setattr(
        "src.features.embeddings._load_encoder",
        lambda *a, **kw: type(
            "FakeEncoder",
            (),
            {"encode": staticmethod(lambda texts, **kw: np.zeros((len(texts), 384), dtype=float))},
        )(),
    )

    with TestClient(serve_mod.app) as client:
        res = client.get("/prediction")
        assert res.status_code == 200
        body = res.json()
        assert body["status"] == "success"
        assert body["current_price"] == 2682.5
        assert candle_limits == [60]
        assert macro_limits == [5]


def test_predict_news_returns_structured_503_when_inference_raises(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setenv("DB_AUTO_BOOTSTRAP", "false")
    monkeypatch.setenv("ENABLE_NEWS_WATCHER", "false")
    monkeypatch.setenv("MLFLOW_AUTO_SYNC", "false")

    def boom(*_args, **_kwargs):
        raise RuntimeError("simulasi model rusak")

    monkeypatch.setattr("src.models.predict.predict_news_with_existing_model", boom)

    with TestClient(serve_mod.app) as client:
        res = client.post("/predict/news", json={"title": "Fed signals pause"})
        assert res.status_code == 503
        body = res.json()
        assert body["status"] == "unavailable"
        assert "RuntimeError: simulasi model rusak" in body["reason"]


def test_stateless_sync_and_calendar_refresh_endpoints(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("STATELESS_DB_FIRST", "true")
    monkeypatch.setenv("ENABLE_HEAVY_PIPELINE_SYNC", "false")
    monkeypatch.setenv("DB_AUTO_BOOTSTRAP", "false")
    monkeypatch.setenv("ENABLE_NEWS_WATCHER", "false")
    monkeypatch.setenv("MLFLOW_AUTO_SYNC", "false")
    monkeypatch.delenv("PIPELINE_SYNC_TOKEN", raising=False)

    cal_calls: list[dict] = []
    sync_calls: list[dict] = []

    monkeypatch.setattr(
        "src.pipeline.stateless_sync.refresh_calendar_stateless",
        lambda **kw: cal_calls.append(kw) or {"status": "ok", "mode": "stateless_db", "total_events": 12},
    )
    monkeypatch.setattr(
        "src.pipeline.stateless_sync.run_stateless_db_sync",
        lambda **kw: sync_calls.append(kw) or {"status": "success"},
    )

    with TestClient(serve_mod.app) as client:
        cal_res = client.post("/stateless/calendar/refresh?force_refresh=true")
        assert cal_res.status_code == 200
        assert cal_res.json()["mode"] == "stateless_db"
        assert cal_calls == [{"force_refresh": True, "pre_event_forecasts": True}]

        sync_res = client.post("/stateless/sync")
        assert sync_res.status_code == 202
        assert sync_res.json()["status"] == "accepted"

        status_res = client.get("/sync/status")
        assert status_res.status_code == 200

    assert sync_calls == [{"trigger_source": "worker_stateless"}]


def test_calendar_load_base_falls_back_to_db_and_computes_yoy(monkeypatch: pytest.MonkeyPatch):
    import pandas as pd
    from src.acquire import calendar as cal_mod

    assert cal_mod._yoy_pct({(2025, 11): 320.0, (2026, 11): 332.8}, 2026, 11) == pytest.approx(4.0)
    monkeypatch.setattr("src.db.is_db_configured", lambda: True)
    monkeypatch.setattr(
        "src.db.load_economic_calendar_df",
        lambda: pd.DataFrame(
            [
                {
                    "timestamp_utc": "2026-12-10 13:30:00+00:00",
                    "event_name": "CPI y/y",
                    "currency": "USD",
                    "impact": "HIGH",
                    "forecast": 3.7,
                }
            ]
        ),
    )
    df = cal_mod._load_base_calendar_frame(None)
    assert len(df) == 1
    assert df.iloc[0]["name"] == "CPI y/y"


def test_fomc_value_for_meeting_requires_post_cutoff_observation():
    import pandas as pd
    from src.acquire import calendar as cal_mod

    meeting = pd.Timestamp("2026-12-09 19:00:00+00:00")
    now_utc = pd.Timestamp("2026-12-10 17:00:00+00:00")
    pre_only = {pd.Timestamp("2026-12-09"): 4.0}
    assert cal_mod._fomc_value_for_meeting(pre_only, meeting, now_utc) is None

    with_t1 = {pd.Timestamp("2026-12-09"): 4.0, pd.Timestamp("2026-12-10"): 4.25}
    assert cal_mod._fomc_value_for_meeting(with_t1, meeting, now_utc) == pytest.approx(4.25)


def test_event_panel_prefer_db_source_does_not_raise_name_error(monkeypatch: pytest.MonkeyPatch):
    from src.process import event_panel

    monkeypatch.setattr("src.db.is_db_configured", lambda: True)
    monkeypatch.setenv("STATELESS_DB_FIRST", "true")
    assert event_panel._prefer_db_source(None) is True


def test_fetch_bls_falls_back_to_stale_cache_on_rate_limit(tmp_path, monkeypatch: pytest.MonkeyPatch):
    from src.acquire import data_sources as ds

    monkeypatch.setenv("STATELESS_DB_FIRST", "true")
    monkeypatch.setattr(ds, "CACHE_DIR", tmp_path)
    ds.write_cache(
        ds.bls_cache_name("CES0000000001", 2025, 2026),
        {"seriesid": "CES0000000001", "rows": [{"year": 2026, "month": 11, "value": 159209.0}]},
    )

    class RejectedResp:
        def raise_for_status(self):
            pass

        def json(self):
            return {"status": "REQUEST_NOT_SUCCEEDED", "message": ["daily threshold reached"]}

    monkeypatch.setattr(ds.requests, "post", lambda *a, **kw: RejectedResp())
    df, status = ds.fetch_bls_series("CES0000000001", 2025, 2026, cache_max_age_hours=0.0)
    assert status == "ok"
    assert len(df) == 1
    assert df.iloc[0]["value"] == pytest.approx(159209.0)


def test_sync_forecast_archive_stateless_grades_pending_live_row_in_db(
    tmp_path, monkeypatch: pytest.MonkeyPatch
):
    import pandas as pd
    from src.models import forecast_archive as fa

    pending_row = {
        "record_id": "live:cpi:2026-12-10",
        "source": "live",
        "status": "pending",
        "event_code": "cpi",
        "release_date": "2026-12-10",
        "release_timestamp_utc": "2026-12-10T13:30:00+00:00",
        "model_name": "PyTorch_LSTM",
        "unit": "% m/m",
        "previous_value": 0.3503,
        "predicted_p10": 0.08,
        "predicted_p50": 0.265,
        "predicted_p90": 0.549,
    }
    captured: dict[str, list[dict]] = {}

    monkeypatch.setattr("src.db.is_db_configured", lambda: True)
    monkeypatch.setattr(
        "src.db.load_archive_rows_from_db",
        lambda dataset="macro", **_kw: [pending_row] if dataset == "macro" else [],
    )
    monkeypatch.setattr(
        "src.db.sync_forecast_archive_to_db",
        lambda m_rows, x_rows: captured.update({"macro": m_rows, "xau": x_rows}) or {"macro": len(m_rows), "xau": len(x_rows)},
    )

    panel = pd.DataFrame(
        [
            {
                "event_code": "cpi",
                "release_ts": pd.Timestamp("2026-12-10T13:30:00+00:00"),
                "is_upcoming": False,
                "target_value": -0.083,
                "previous_value": 0.3503,
                "target_class": None,
                "xau_release_pips": None,
                "xau_release_range_pips": None,
            }
        ]
    )
    isolated_dir = tmp_path / "archive_should_not_exist"
    monkeypatch.setattr(fa, "DEFAULT_ARCHIVE_DIR", str(isolated_dir))

    summary = fa.sync_forecast_archive(
        archive_dir=str(isolated_dir),
        panel=panel,
        upcoming_forecasts=[],
        full_macro_oos=[],
        full_xau_oos=[],
        write_files=False,
    )

    assert not isolated_dir.exists()
    assert summary["macro_live_graded_rows"] == 1
    graded = captured["macro"][0]
    assert graded["status"] == "graded"
    assert graded["actual_value"] == pytest.approx(-0.083)
    assert graded["direction_hit"] is True
