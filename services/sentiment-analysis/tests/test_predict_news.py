"""Tests untuk inferensi cepat berita memakai model champion yang sudah ada."""

import json

import joblib
import numpy as np
import pandas as pd
from fastapi.testclient import TestClient
from sklearn.decomposition import PCA
from sklearn.linear_model import Ridge
from sklearn.preprocessing import StandardScaler

from src.features.reduce import FeatureReducer
from src.models.predict import predict_news_with_existing_model
from src.serve import app


def _make_training_frame(n: int = 24) -> pd.DataFrame:
    rng = np.random.default_rng(7)
    times = pd.date_range("2026-11-01", periods=n, freq="4h", tz="UTC")
    df = pd.DataFrame(
        {
            "time_bucket": times,
            "p0": np.linspace(2600.0, 2650.0, n),
            "vol_pre": np.full(n, 0.004),
            "ret_4h": rng.normal(0.0, 0.003, size=n),
            "z_score": rng.normal(0.0, 1.0, size=n),
            "surprise_val": rng.normal(0.0, 0.2, size=n),
            "surprise_age_hours": rng.uniform(1.0, 48.0, size=n),
            "has_event": rng.integers(0, 2, size=n),
            "hour_utc": times.hour,
            "dayofweek": times.day_of_week,
            "session_Asia": (times.hour < 7).astype(float),
            "session_London": ((times.hour >= 7) & (times.hour < 13)).astype(float),
            "session_NewYork": (times.hour >= 13).astype(float),
            "sentiment_score": rng.normal(0.0, 0.3, size=n),
            "sentiment_min": rng.normal(-0.2, 0.2, size=n),
            "sentiment_max": rng.normal(0.2, 0.2, size=n),
            "overall_sentiment_score": rng.normal(0.0, 0.3, size=n),
            "article_count": rng.integers(0, 5, size=n),
            "sentiment_x_surprise_pos": rng.normal(0.0, 0.1, size=n),
            "sentiment_x_surprise_neg": rng.normal(0.0, 0.1, size=n),
            "macro_us10y_lag1d": rng.uniform(3.8, 4.8, size=n),
            "macro_dxy_delta1d": rng.normal(0.0, 0.3, size=n),
            "macro_oil_lag1d": rng.uniform(65.0, 75.0, size=n),
            "topic_cpi": rng.integers(0, 2, size=n).astype(float),
            "topic_fomc": rng.integers(0, 2, size=n).astype(float),
            "sentiment_x_cpi": rng.normal(0.0, 0.2, size=n),
            "sentiment_x_fomc": rng.normal(0.0, 0.2, size=n),
            "related_event": ["Core CPI"] * n,
            **{f"emb_pc{i + 1}": rng.normal(size=n) for i in range(4)},
        }
    )
    return df


def _build_temp_artifacts(tmp_path):
    df = _make_training_frame()
    parquet_path = tmp_path / "bucketed_features.parquet"
    df.to_parquet(parquet_path, index=False)

    reducer = FeatureReducer().fit(df)
    X = reducer.transform(df).to_numpy(dtype=float)
    y = df["ret_4h"].to_numpy(dtype=float)

    champion = Ridge(alpha=1.0).fit(X, y)
    base_cols = reducer.base_cols + reducer.block_columns("macro")
    X_base = reducer.transform(df)[base_cols].to_numpy(dtype=float)
    baseline = Ridge(alpha=1.0).fit(X_base, y)

    bundle_path = tmp_path / "champion_fair_model.joblib"
    joblib.dump(
        {
            "champion_name": "Ridge_Linear",
            "champion_model": champion,
            "champion_feature_cols": reducer.feature_cols,
            "reducer": reducer,
            "baseline_name": "Ridge_Base",
            "baseline_model": baseline,
            "baseline_feature_cols": base_cols,
        },
        bundle_path,
    )

    emb_raw = np.random.default_rng(11).normal(size=(12, 8))
    scaler = StandardScaler().fit(emb_raw)
    pca = PCA(n_components=4, random_state=42).fit(scaler.transform(emb_raw))
    emb_path = tmp_path / "bucket_reducer.joblib"
    joblib.dump({"scaler": scaler, "pca": pca, "model": "mock-minilm"}, emb_path)

    sig_path = tmp_path / "significance.json"
    sig_path.write_text(json.dumps({"sentiment_adds_value": False}), encoding="utf-8")

    return parquet_path, bundle_path, emb_path, sig_path


def test_predict_news_with_existing_model_returns_valid_payload(tmp_path):
    parquet_path, bundle_path, emb_path, sig_path = _build_temp_artifacts(tmp_path)
    out_json = tmp_path / "latest_prediction.json"

    res = predict_news_with_existing_model(
        [{"title": "Gold surges as Fed signals dovish rate cut", "summary": "Dollar weakens sharply."}],
        features_parquet=str(parquet_path),
        model_bundle_path=str(bundle_path),
        output_json_path=str(out_json),
        significance_path=str(sig_path),
        emb_reducer_path=str(emb_path),
        tfidf_path=str(tmp_path / "absent_tfidf.joblib"),
        write_latest=True,
        encode_fn=lambda texts: np.ones((len(texts), 8), dtype=float),
    )

    assert res["status"] == "success"
    assert res["inference_mode"] == "fast_existing_model"
    assert res["model_champion"] == "Ridge_Linear"
    assert res["signal"] in {"BULLISH", "BEARISH", "NEUTRAL"}
    assert res["embedding_status"] == "ok"
    assert res["article_count_used"] == 1
    assert "fomc" in res["matched_topics"]
    assert isinstance(res["news_delta_return_pct"], float)
    assert isinstance(res["baseline_return_pct"], float)
    assert res["sentiment_adds_value"] is False
    assert out_json.exists()


def test_predict_news_unavailable_when_missing_or_empty(tmp_path):
    empty_res = predict_news_with_existing_model([{"title": "   "}])
    assert empty_res["status"] == "unavailable"

    missing_model = predict_news_with_existing_model(
        [{"title": "Gold climbs"}],
        model_bundle_path=str(tmp_path / "nope.joblib"),
        features_parquet=str(tmp_path / "nope.parquet"),
    )
    assert missing_model["status"] == "unavailable"


def test_serve_endpoints_significance_and_predict_news(monkeypatch, tmp_path):
    client = TestClient(app)

    # Empty payload -> 400
    r_bad = client.post("/predict/news", json={"title": "  "})
    assert r_bad.status_code == 400
    assert r_bad.json()["status"] == "unavailable"

    # Missing significance file -> 503
    import src.serve as serve_mod

    monkeypatch.setattr(serve_mod, "_SIGNIFICANCE_PATH", tmp_path / "missing_sig.json")
    r_sig_miss = client.get("/significance")
    assert r_sig_miss.status_code == 503
    assert r_sig_miss.json()["status"] == "unavailable"

    sig_file = tmp_path / "significance.json"
    sig_file.write_text(json.dumps({"champion_name": "Ridge_Linear", "rank_ic": 0.032}), encoding="utf-8")
    monkeypatch.setattr(serve_mod, "_SIGNIFICANCE_PATH", sig_file)
    r_sig_ok = client.get("/significance")
    assert r_sig_ok.status_code == 200
    assert r_sig_ok.json()["champion_name"] == "Ridge_Linear"

    # Mock predict_news_with_existing_model -> 200
    import src.models.predict as pred_mod

    monkeypatch.setattr(
        pred_mod,
        "predict_news_with_existing_model",
        lambda articles, **kwargs: {
            "status": "success",
            "signal": "BULLISH",
            "predicted_return_pct": 0.12,
            "article_count_used": len(articles),
        },
    )
    r_pred = client.post("/predict/news", json={"title": "Gold jumps on CPI miss"})
    assert r_pred.status_code == 200
    assert r_pred.json()["signal"] == "BULLISH"
