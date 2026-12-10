"""Tests untuk MLflow Model Registry registration, pull, fallback, dan API endpoints."""

from __future__ import annotations

import json
from pathlib import Path

import joblib
import pytest
import torch
from fastapi.testclient import TestClient

from src.models.mlflow_registry import (
    _sanitize_empty_s3_env,
    clear_registry_state_for_tests,
    get_registry_status,
    redact_uri,
    register_local_models,
    resolve_model_artifact_path,
    sync_production_models_from_mlflow,
)
from src.serve import app


def _make_fake_service_dir(root: Path) -> Path:
    svc = root / "svc"
    (svc / "models" / "embeddings").mkdir(parents=True, exist_ok=True)
    (svc / "reports").mkdir(parents=True, exist_ok=True)

    torch.save({"step": 1, "name": "macro"}, svc / "models" / "dl_macro_forecaster.pt")
    torch.save({"step": 1, "name": "xau"}, svc / "models" / "dl_xau_response.pt")
    joblib.dump({"champion_name": "Ridge_Linear"}, svc / "models" / "champion_fair_model.joblib")
    joblib.dump({"model": "mock-minilm"}, svc / "models" / "embeddings" / "bucket_reducer.joblib")
    joblib.dump({"vocab": 10}, svc / "models" / "embeddings" / "tfidf_vectorizer.joblib")

    (svc / "reports" / "event_forecast_eval.json").write_text(
        json.dumps(
            {
                "model_engine": "pytorch_deep_learning",
                "evaluation_method": "expanding_window_walk_forward_cv",
                "events": {
                    "nfp": {
                        "selected_model": "PyTorch_LSTM",
                        "mae_model": 10.5,
                        "mae_skill_pct": 4.2,
                        "direction_hit_rate_pct": 61.0,
                        "interval_80_coverage_pct": 80.0,
                        "brier_score": None,
                        "n_oos": 50,
                    }
                },
                "xau_response_model": {
                    "selected_model": "PyTorch_GRU",
                    "pips_mae": 42.1,
                    "interval_80_coverage_pct": 79.0,
                    "range_skill_pct": 5.5,
                    "range_rank_ic": 0.31,
                    "direction_hit_rate_pct": 58.0,
                    "n_oos": 40,
                },
            }
        ),
        encoding="utf-8",
    )
    (svc / "reports" / "significance.json").write_text(
        json.dumps(
            {
                "champion_name": "LightGBM",
                "selection_method": "cv_mean_rank_ic",
                "rank_ic": 0.025,
                "hit_ratio_sig": 0.54,
                "test_samples": 1200,
                "baseline_rank_ic": 0.015,
                "delta_rank_ic": 0.01,
            }
        ),
        encoding="utf-8",
    )
    return svc


def test_register_idempotent_and_pull_production_alias(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("MLFLOW_ALLOW_FILE_STORE", "true")
    svc = _make_fake_service_dir(tmp_path)
    tracking_uri = (tmp_path / "mlruns").as_uri()
    cache_dir = tmp_path / "cache"

    clear_registry_state_for_tests()
    try:
        reg1 = register_local_models(
            tracking_uri=tracking_uri,
            experiment_name="test-exp",
            alias="production",
            promote=True,
            base_dir=svc,
        )
        assert reg1["status"] == "ok"
        for key in ("macro_forecaster", "event_response", "news_champion"):
            entry = reg1["models"][key]
            assert entry["status"] == "registered"
            assert entry["version"] == "1"
            assert entry["alias"] == "production"

        # Registrasi kedua tanpa perubahan artefak harus idempoten (unchanged)
        reg2 = register_local_models(
            tracking_uri=tracking_uri,
            experiment_name="test-exp",
            alias="production",
            promote=True,
            base_dir=svc,
        )
        for key in ("macro_forecaster", "event_response", "news_champion"):
            assert reg2["models"][key]["status"] == "unchanged"
            assert reg2["models"][key]["version"] == "1"

        # Ubah bobot macro_forecaster -> harus naik ke versi 2
        torch.save({"step": 2, "name": "macro"}, svc / "models" / "dl_macro_forecaster.pt")
        reg3 = register_local_models(
            tracking_uri=tracking_uri,
            experiment_name="test-exp",
            alias="production",
            promote=True,
            base_dir=svc,
        )
        assert reg3["models"]["macro_forecaster"]["status"] == "registered"
        assert reg3["models"]["macro_forecaster"]["version"] == "2"
        assert reg3["models"]["event_response"]["status"] == "unchanged"

        # Pull pertama -> download dari MLflow (cache_hit False)
        sync1 = sync_production_models_from_mlflow(
            tracking_uri=tracking_uri,
            alias="production",
            cache_dir=cache_dir,
            required=True,
            base_dir=svc,
        )
        assert sync1["enabled"] is True
        assert sync1["models"]["macro_forecaster"]["source"] == "mlflow"
        assert sync1["models"]["macro_forecaster"]["version"] == "2"
        assert sync1["models"]["macro_forecaster"]["cache_hit"] is False
        assert sync1["models"]["news_champion"]["paths"].get("emb_reducer")
        assert sync1["models"]["news_champion"]["paths"].get("tfidf")

        # Pull kedua -> hit cache lokal
        sync2 = sync_production_models_from_mlflow(
            tracking_uri=tracking_uri,
            alias="production",
            cache_dir=cache_dir,
            required=True,
            base_dir=svc,
        )
        assert sync2["models"]["macro_forecaster"]["cache_hit"] is True

        resolved = resolve_model_artifact_path(
            "macro_forecaster",
            svc / "models" / "dl_macro_forecaster.pt",
        )
        assert str(resolved).startswith(str(cache_dir.resolve()))
        loaded = torch.load(resolved, map_location="cpu", weights_only=False)
        assert loaded["step"] == 2
    finally:
        clear_registry_state_for_tests()


def test_sync_fallback_and_strict_required(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("MLFLOW_ALLOW_FILE_STORE", "true")
    svc = _make_fake_service_dir(tmp_path)
    empty_uri = (tmp_path / "empty_mlruns").as_uri()
    cache_dir = tmp_path / "cache"

    clear_registry_state_for_tests()
    try:
        # Non-strict -> fallback lokal tanpa exception
        res = sync_production_models_from_mlflow(
            tracking_uri=empty_uri,
            alias="production",
            cache_dir=cache_dir,
            required=False,
            base_dir=svc,
        )
        assert res["enabled"] is True
        assert res["last_error"]
        assert res["models"]["macro_forecaster"]["source"] == "local_fallback"

        fallback = svc / "models" / "dl_macro_forecaster.pt"
        assert resolve_model_artifact_path("macro_forecaster", fallback) == fallback

        # Strict -> harus raise RuntimeError
        with pytest.raises(RuntimeError, match="Gagal memuat model wajib dari MLflow"):
            sync_production_models_from_mlflow(
                tracking_uri=empty_uri,
                alias="production",
                cache_dir=cache_dir,
                required=True,
                base_dir=svc,
            )
    finally:
        clear_registry_state_for_tests()


def test_redact_uri_strips_credentials():
    assert redact_uri("postgresql://postgres:secret123@db:5432/mlflow") == "postgresql://db:5432/mlflow"
    assert redact_uri("http://user:pass@mlflow:5000") == "http://mlflow:5000"
    assert redact_uri("http://mlflow:5000") == "http://mlflow:5000"


def test_serve_health_and_models_endpoints(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("MLFLOW_ALLOW_FILE_STORE", "true")
    svc = _make_fake_service_dir(tmp_path)
    tracking_uri = (tmp_path / "mlruns").as_uri()
    register_local_models(
        tracking_uri=tracking_uri,
        experiment_name="test-api",
        alias="production",
        promote=True,
        base_dir=svc,
    )

    monkeypatch.setenv("ENABLE_MLFLOW_IN_TESTS", "1")
    monkeypatch.setenv("MLFLOW_TRACKING_URI", tracking_uri)
    monkeypatch.setenv("PIPELINE_SYNC_TOKEN", "test-sync-secret")
    monkeypatch.setenv("MLFLOW_REQUIRED", "true")
    monkeypatch.setattr(
        "src.models.mlflow_registry.DEFAULT_CACHE_DIR",
        str(tmp_path / "runtime_cache"),
    )

    clear_registry_state_for_tests()
    try:
        with TestClient(app) as client:
            health_res = client.get("/health")
            assert health_res.status_code == 200
            health_json = health_res.json()
            assert health_json["status"] == "ok"
            assert health_json["mlflow"]["enabled"] is True

            status_res = client.get("/models/status")
            assert status_res.status_code == 200
            assert status_res.json()["models"]["macro_forecaster"]["source"] == "mlflow"

            # Reload tanpa token harus 401
            unauth = client.post("/models/reload")
            assert unauth.status_code == 401

            # Reload dengan token valid harus 200
            reloaded = client.post("/models/reload", headers={"x-pipeline-token": "test-sync-secret"})
            assert reloaded.status_code == 200
            assert reloaded.json()["status"] == "ok"
            assert get_registry_status()["enabled"] is True
    finally:
        clear_registry_state_for_tests()


def test_sanitize_empty_s3_env_clears_blank_vars(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("MLFLOW_S3_ENDPOINT_URL", "   ")
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "real-secret")
    monkeypatch.setenv("AWS_DEFAULT_REGION", "auto")

    _sanitize_empty_s3_env()

    import os

    assert "MLFLOW_S3_ENDPOINT_URL" not in os.environ
    assert "AWS_ACCESS_KEY_ID" not in os.environ
    assert os.environ.get("AWS_SECRET_ACCESS_KEY") == "real-secret"
    assert os.environ.get("AWS_DEFAULT_REGION") == "auto"
