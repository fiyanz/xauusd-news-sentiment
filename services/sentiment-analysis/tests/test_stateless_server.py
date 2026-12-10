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
