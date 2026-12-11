"""Live inference engine: generate 4H XAUUSD return and directional forecast using the trained model."""

import json
import os
import re
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

import joblib
import numpy as np
import pandas as pd
import yaml

from src.acquire.news import DEFAULT_RSS_FEEDS, fetch_feed_articles, score_sentiment
from src.process.bucket_harmonize import TOPIC_PATTERNS


def load_config() -> dict:
    for path in [Path("config.yaml"), Path("services/sentiment-analysis/config.yaml")]:
        if path.exists():
            with open(path, "r") as f:
                return yaml.safe_load(f)
    return {}


def _classify_signal(pred_return_4h: float, vol_pre: float) -> tuple[str, str, float, float]:
    """Klasifikasikan prediksi return relatif terhadap volatilitas berjalan."""
    threshold = 0.5 * vol_pre
    if pred_return_4h > threshold:
        signal = "BULLISH"
        sentiment_label = "Menguat (Bullish)"
    elif pred_return_4h < -threshold:
        signal = "BEARISH"
        sentiment_label = "Melemah (Bearish)"
    else:
        signal = "NEUTRAL"
        sentiment_label = "Datar (Netral)"

    # Confidence calculation: magnitude relative to normal volatility band.
    # No artificial floor -- a low-conviction prediction must report low confidence.
    confidence = min(round(float(abs(pred_return_4h) / (vol_pre * 1.5 + 1e-8)) * 100, 1), 95.0)
    return signal, sentiment_label, confidence, float(threshold)


def _extract_macro_drivers(row: pd.Series) -> list[dict]:
    """Ekstrak ringkasan driver makro dari baris bucket."""
    macro_drivers: list[dict] = []
    if "macro_dxy_delta1d" in row and pd.notna(row["macro_dxy_delta1d"]):
        dxy_d1 = float(row["macro_dxy_delta1d"])
        macro_drivers.append({
            "driver": "US Dollar Index (DXY Δ1D)",
            "value": f"{dxy_d1:+.2f}",
            "impact_on_gold": "Bearish Emas" if dxy_d1 > 0 else "Bullish Emas",
        })
    if "macro_us10y_lag1d" in row and pd.notna(row["macro_us10y_lag1d"]):
        us10y = float(row["macro_us10y_lag1d"])
        macro_drivers.append({
            "driver": "US 10Y Yield",
            "value": f"{us10y:.2f}%",
            "impact_on_gold": "Opportunity cost tinggi" if us10y > 4.0 else "Normal",
        })
    if "z_score" in row and pd.notna(row["z_score"]):
        z = float(row["z_score"])
        macro_drivers.append({
            "driver": "Kejutan Kalender Makro",
            "value": f"Z={z:+.2f} ({row.get('related_event', 'Macro Event')})",
            "impact_on_gold": "Deviasi rilis terhadap konsensus",
        })
    return macro_drivers


def _transform_row_with_bundle(bundle: dict, row: pd.Series) -> np.ndarray:
    reducer = bundle.get("reducer")
    if reducer is not None:
        return reducer.transform_row(row)
    feature_cols = bundle["champion_feature_cols"]
    return row.reindex(feature_cols).fillna(0.0).values.reshape(1, -1).astype(float)


def _build_prediction_payload(
    *,
    champion_name: str,
    bucket_time: object,
    base_p0: float,
    pred_return_4h: float,
    vol_pre: float,
    macro_drivers: list[dict],
) -> dict:
    expected_price_change = base_p0 * pred_return_4h
    target_price_4h = round(base_p0 + expected_price_change, 2)
    expected_pips = round(expected_price_change * 10, 1)
    signal, sentiment_label, confidence, threshold = _classify_signal(pred_return_4h, vol_pre)
    return {
        "status": "success",
        "timestamp_utc": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC"),
        "bucket_time_utc": str(bucket_time),
        "model_champion": champion_name,
        "current_price": round(base_p0, 2),
        "prediction_horizon": "4 Jam (4H)",
        "predicted_return_pct": round(pred_return_4h * 100, 4),
        "predicted_target_price": target_price_4h,
        "predicted_pips_delta": f"{expected_pips:+.1f} pips",
        "signal": signal,
        "sentiment_label": sentiment_label,
        "confidence_pct": confidence,
        "confidence_method": "abs(predicted_return_4h) / (1.5 * vol_pre), capped at 95%; no artificial floor",
        "threshold": round(threshold, 6),
        "threshold_pct": round(threshold * 100, 4),
        "vol_pre": round(float(vol_pre), 6),
        "macro_drivers": macro_drivers,
        "compliance": "FR-10 Validated: Murni Analisis Informasi / Bukan Sinyal Trading Otomatis",
    }


def generate_live_prediction(
    features_parquet: str = "data/processed/bucketed_features.parquet",
    model_bundle_path: str = "models/champion_fair_model.joblib",
    output_json_path: str = "data/processed/latest_prediction.json",
    current_gold_price: float = None,
) -> dict:
    """Read latest market data, run inference with champion model, and emit real-time prediction payload."""
    os.makedirs(os.path.dirname(output_json_path) or ".", exist_ok=True)
    df = pd.read_parquet(features_parquet)

    latest_row = df.sort_values("time_bucket").iloc[-1]
    bucket_time = latest_row["time_bucket"]
    base_p0 = float(latest_row["p0"]) if current_gold_price is None else float(current_gold_price)

    from src.models.mlflow_registry import resolve_model_artifact_path

    resolved_bundle = (
        str(resolve_model_artifact_path("news_champion", model_bundle_path, artifact_name="primary"))
        if model_bundle_path == "models/champion_fair_model.joblib"
        else model_bundle_path
    )
    bundle = joblib.load(resolved_bundle)
    model = bundle["champion_model"]
    champion_name = bundle.get("champion_name", "Random_Forest")

    X_live = _transform_row_with_bundle(bundle, latest_row)
    pred_return_4h = float(model.predict(X_live)[0])

    vol_pre = float(latest_row["vol_pre"])
    macro_drivers = _extract_macro_drivers(latest_row)
    payload = _build_prediction_payload(
        champion_name=champion_name,
        bucket_time=bucket_time,
        base_p0=base_p0,
        pred_return_4h=pred_return_4h,
        vol_pre=vol_pre,
        macro_drivers=macro_drivers,
    )

    with open(output_json_path, "w") as f:
        json.dump(payload, f, indent=2)

    _persist_eval_safe(
        "latest_prediction",
        payload,
        model_engine=str(champion_name),
    )
    _persist_eval_safe(
        "market_context_latest",
        {
            "generated_at_utc": datetime.now(timezone.utc).isoformat(),
            "source": "bucketed_features_parquet",
            "row": _serialize_context_row(latest_row),
        },
        model_engine=str(champion_name),
    )

    print(f"[Predict] Live inference completed successfully!")
    print(
        f"          Signal: {payload['signal']} ({pred_return_4h*100:+.2f}%) | "
        f"Target 4H: ${payload['predicted_target_price']} ({payload['predicted_pips_delta']})"
    )
    print(f"          Saved to: {output_json_path}")
    return payload


def _serialize_context_row(row: pd.Series) -> dict:
    """Konversi 1 baris `pd.Series` konteks pasar ke JSON-safe dict untuk disimpan di PostgreSQL."""
    out: dict = {}
    for col, val in row.items():
        key = str(col)
        if val is None:
            continue
        if isinstance(val, (pd.Timestamp, datetime)):
            out[key] = val.isoformat()
            continue
        try:
            if pd.isna(val):
                continue
        except (TypeError, ValueError):
            pass
        if isinstance(val, (np.bool_, bool)):
            out[key] = bool(val)
        elif isinstance(val, (np.integer, int)):
            out[key] = int(val)
        elif isinstance(val, (np.floating, float)):
            fval = float(val)
            if np.isfinite(fval):
                out[key] = fval
        elif isinstance(val, str):
            out[key] = val
    return out


def _persist_eval_safe(eval_type: str, payload: dict, *, model_engine: str) -> str | None:
    try:
        from src.db import record_model_evaluation

        return record_model_evaluation(eval_type, payload, model_engine=model_engine)
    except Exception as exc:  # noqa: BLE001 - non-fatal agar unit test offline tetap berjalan
        print(f"[DB] Peringatan: gagal simpan model_evaluations ({eval_type}): {exc}")
        return None


def persist_market_context_snapshot(
    features_parquet: str = "data/processed/bucketed_features.parquet",
) -> str | None:
    """Simpan snapshot 1-baris konteks pasar terbaru ke PostgreSQL agar server stateless bisa /predict/news."""
    if not os.path.exists(features_parquet):
        return None
    df = pd.read_parquet(features_parquet)
    if df.empty:
        return None
    latest_row = df.sort_values("time_bucket").iloc[-1]
    return _persist_eval_safe(
        "market_context_latest",
        {
            "generated_at_utc": datetime.now(timezone.utc).isoformat(),
            "source": "bucketed_features_parquet",
            "row": _serialize_context_row(latest_row),
        },
        model_engine="feature_context",
    )


def _build_db_candle_macro_context_row() -> pd.Series | None:
    """Fallback ringan membangun 1-baris konteks pasar langsung dari `price_candles` + `macro_daily_observations`."""
    try:
        from src.db import is_db_configured, load_macro_daily_df, load_price_candles_df

        if not is_db_configured():
            return None
        df_price = load_price_candles_df("1h", limit=60)
        if df_price is None or df_price.empty:
            return None
        df_price = df_price.tail(48).reset_index(drop=True)
        closes = pd.to_numeric(df_price["close"], errors="coerce").dropna()
        if closes.empty:
            return None
        p0 = float(closes.iloc[-1])
        vol_pre = 0.004
        if len(closes) >= 3:
            rets = np.log(closes / closes.shift(1)).dropna()
            if len(rets) >= 2:
                est = float(rets.tail(24).std())
                if np.isfinite(est) and est > 1e-6:
                    vol_pre = est

        ctx: dict = {
            "time_bucket": str(df_price["time"].iloc[-1]),
            "p0": p0,
            "vol_pre": vol_pre,
            "z_score": 0.0,
        }
        try:
            df_macro = load_macro_daily_df(limit_days=5)
            if df_macro is not None and not df_macro.empty:
                m_last = df_macro.iloc[-1]
                for col in (
                    "macro_us10y_lag1d",
                    "macro_dxy_lag1d",
                    "macro_oil_lag1d",
                    "macro_us2y_lag1d",
                    "macro_zq_lag1d",
                    "fedfunds_implied_rate",
                    "yield_curve_2s10s",
                ):
                    if col in m_last and pd.notna(m_last[col]):
                        val = float(m_last[col])
                        if np.isfinite(val):
                            ctx[col] = val
        except Exception:  # noqa: BLE001
            pass
        return pd.Series(ctx)
    except Exception:  # noqa: BLE001
        return None


def _resolve_latest_context_row(features_parquet: str) -> tuple[pd.Series | None, str | None]:
    if os.path.exists(features_parquet):
        df = pd.read_parquet(features_parquet)
        if df.empty:
            return None, "bucketed_features.parquet kosong."
        return df.sort_values("time_bucket").iloc[-1], None

    try:
        from src.db import load_latest_model_evaluation

        snap = load_latest_model_evaluation("market_context_latest")
        row_dict = snap.get("row") if isinstance(snap, dict) else None
        if isinstance(row_dict, dict) and "p0" in row_dict and "vol_pre" in row_dict:
            return pd.Series(row_dict), None
    except Exception:  # noqa: BLE001
        pass

    db_row = _build_db_candle_macro_context_row()
    if db_row is not None:
        return db_row, None

    return (
        None,
        f"Konteks fitur belum ada di {features_parquet} maupun di database; jalankan pipeline data terlebih dahulu.",
    )


def _load_significance_meta(significance_path: str) -> dict:
    try:
        with open(significance_path, "r", encoding="utf-8") as f:
            data = json.load(f)
            if isinstance(data, dict) and data:
                return data
    except (OSError, json.JSONDecodeError):
        pass
    try:
        from src.db import load_latest_model_evaluation

        db_sig = load_latest_model_evaluation("significance")
        if isinstance(db_sig, dict):
            return db_sig
    except Exception:  # noqa: BLE001
        pass
    return {}


def _neutralize_news_fields(row: pd.Series) -> pd.Series:
    """Salin baris konteks pasar lalu nolkan fitur berita untuk perbandingan."""
    neutral = row.copy()
    neutral["article_count"] = 0
    for col in ("sentiment_score", "sentiment_min", "sentiment_max", "overall_sentiment_score"):
        neutral[col] = 0.0
    neutral["sentiment_x_surprise_pos"] = 0.0
    neutral["sentiment_x_surprise_neg"] = 0.0
    neutral["title"] = ""
    neutral["summary"] = ""
    neutral["text_full"] = ""
    for c in neutral.index:
        if (
            c.startswith("topic_")
            or c.startswith("sentiment_x_")
            or c.startswith("tfidf_")
            or c.startswith("emb_pc")
        ):
            neutral[c] = 0.0
    return neutral


def _score_articles_into_row(
    base_row: pd.Series,
    articles: list[dict],
    *,
    emb_reducer_path: str = "models/embeddings/bucket_reducer.joblib",
    tfidf_path: str = "models/embeddings/tfidf_vectorizer.joblib",
    encode_fn: Callable[[list[str]], np.ndarray] | None = None,
) -> tuple[pd.Series, dict]:
    """Bangun fitur berita di atas baris konteks pasar terakhir."""
    row = _neutralize_news_fields(base_row)
    scores: list[float] = []
    article_details: list[dict] = []
    texts: list[str] = []

    for art in articles:
        title = str(art.get("title") or "").strip()
        summary = str(art.get("summary") or "").strip()
        combined = f"{title} {summary}".strip()
        if not combined:
            continue
        texts.append(combined)

        provided = art.get("sentiment_score", art.get("overall_sentiment_score"))
        if provided is not None and pd.notna(provided):
            score = float(provided)
            label = "Bullish" if score >= 0.05 else ("Bearish" if score <= -0.05 else "Neutral")
            method = "provided"
        else:
            sc, lbl, method = score_sentiment(combined)
            score = float(sc) if sc is not None else 0.0
            label = lbl or "Unavailable"

        scores.append(score)
        article_details.append({
            "title": title,
            "sentiment_score": round(score, 4),
            "sentiment_label": label,
            "sentiment_method": method,
        })

    if not texts:
        return row, {"articles": [], "embedding_status": "skipped", "tfidf_status": "skipped"}

    mean_sent = float(np.mean(scores))
    row["article_count"] = len(texts)
    row["sentiment_score"] = mean_sent
    row["sentiment_min"] = float(np.min(scores))
    row["sentiment_max"] = float(np.max(scores))
    row["overall_sentiment_score"] = mean_sent

    z_val = float(row["z_score"]) if "z_score" in row and pd.notna(row["z_score"]) else 0.0
    row["sentiment_x_surprise_pos"] = mean_sent * float(z_val > 0.5)
    row["sentiment_x_surprise_neg"] = mean_sent * float(z_val < -0.5)

    joined_text = " ".join(texts)
    lowered = joined_text.lower()
    row["title"] = " ".join(str(a.get("title") or "") for a in articles).strip()
    row["summary"] = " ".join(str(a.get("summary") or "") for a in articles).strip()
    row["text_full"] = joined_text

    matched_topics: list[str] = []
    for topic_col, pattern in TOPIC_PATTERNS.items():
        hits = [1.0 if re.search(pattern, t.lower()) else 0.0 for t in texts]
        has_topic = float(max(hits)) if hits else 0.0
        row[topic_col] = has_topic
        short = topic_col.replace("topic_", "")
        inter = float(np.mean([s * h for s, h in zip(scores, hits)]))
        row[f"sentiment_x_{short}"] = inter
        row[f"{topic_col}_x_sentiment"] = inter
        if has_topic > 0 or re.search(pattern, lowered):
            matched_topics.append(short)

    tfidf_status = "unavailable"
    if os.path.exists(tfidf_path):
        try:
            vec = joblib.load(tfidf_path)
            mat = vec.transform([joined_text]).toarray()[0]
            for i, val in enumerate(mat):
                row[f"tfidf_{i}"] = float(val)
            tfidf_status = "ok"
        except Exception:  # noqa: BLE001 - fallback netral 0
            tfidf_status = "unavailable"

    emb_status = "unavailable"
    if os.path.exists(emb_reducer_path):
        try:
            emb_art = joblib.load(emb_reducer_path)
            if encode_fn is None:
                from src.features.embeddings import encode_texts

                raw_vec = encode_texts(
                    [joined_text],
                    model_name=emb_art.get("model", "sentence-transformers/all-MiniLM-L6-v2"),
                )
            else:
                raw_vec = encode_fn([joined_text])
            raw_arr = np.asarray(raw_vec, dtype=float)
            if raw_arr.ndim == 1:
                raw_arr = raw_arr.reshape(1, -1)
            reduced = emb_art["pca"].transform(emb_art["scaler"].transform(raw_arr))[0]
            for i, val in enumerate(reduced):
                row[f"emb_pc{i + 1}"] = float(val)
            emb_status = "ok"
        except Exception:  # noqa: BLE001 - fallback netral 0
            emb_status = "unavailable"

    return row, {
        "articles": article_details,
        "matched_topics": matched_topics,
        "mean_sentiment": round(mean_sent, 4),
        "embedding_status": emb_status,
        "tfidf_status": tfidf_status,
    }


def predict_news_with_existing_model(
    articles: list[dict],
    *,
    features_parquet: str = "data/processed/bucketed_features.parquet",
    model_bundle_path: str = "models/champion_fair_model.joblib",
    output_json_path: str = "data/processed/latest_prediction.json",
    significance_path: str = "reports/significance.json",
    emb_reducer_path: str = "models/embeddings/bucket_reducer.joblib",
    tfidf_path: str = "models/embeddings/tfidf_vectorizer.joblib",
    current_gold_price: float | None = None,
    write_latest: bool = False,
    encode_fn: Callable[[list[str]], np.ndarray] | None = None,
) -> dict:
    """Jalankan inferensi cepat untuk berita baru memakai champion_fair_model.joblib."""
    if not articles or not any(
        str(a.get("title") or "").strip() or str(a.get("summary") or "").strip()
        for a in articles
    ):
        return {
            "status": "unavailable",
            "reason": "Input berita kosong; minimal sertakan title atau summary.",
        }

    from src.models.mlflow_registry import resolve_model_artifact_path

    if model_bundle_path == "models/champion_fair_model.joblib":
        model_bundle_path = str(
            resolve_model_artifact_path("news_champion", model_bundle_path, artifact_name="primary")
        )
    if emb_reducer_path == "models/embeddings/bucket_reducer.joblib":
        emb_reducer_path = str(
            resolve_model_artifact_path("news_champion", emb_reducer_path, artifact_name="emb_reducer")
        )
    if tfidf_path == "models/embeddings/tfidf_vectorizer.joblib":
        tfidf_path = str(
            resolve_model_artifact_path("news_champion", tfidf_path, artifact_name="tfidf")
        )

    if not os.path.exists(model_bundle_path):
        return {
            "status": "unavailable",
            "reason": f"Model bundle belum ada di {model_bundle_path}; jalankan sync/training terlebih dahulu.",
        }

    latest_row, row_err = _resolve_latest_context_row(features_parquet)
    if latest_row is None:
        return {"status": "unavailable", "reason": row_err or "Konteks fitur tidak tersedia."}

    base_p0 = float(latest_row["p0"]) if current_gold_price is None else float(current_gold_price)
    vol_pre = float(latest_row["vol_pre"])
    bundle = joblib.load(model_bundle_path)
    model = bundle["champion_model"]
    champion_name = bundle.get("champion_name", "Ridge_Linear")

    row_with_news, news_meta = _score_articles_into_row(
        latest_row,
        articles,
        emb_reducer_path=emb_reducer_path,
        tfidf_path=tfidf_path,
        encode_fn=encode_fn,
    )
    row_no_news = _neutralize_news_fields(latest_row)

    pred_ret_full = float(model.predict(_transform_row_with_bundle(bundle, row_with_news))[0])
    pred_ret_no_news = float(model.predict(_transform_row_with_bundle(bundle, row_no_news))[0])
    news_delta_ret = pred_ret_full - pred_ret_no_news

    baseline_ret = None
    baseline_model = bundle.get("baseline_model")
    baseline_cols = bundle.get("baseline_feature_cols")
    if baseline_model is not None and baseline_cols:
        reducer = bundle.get("reducer")
        if reducer is not None:
            X_full_df = reducer.transform(pd.DataFrame([row_with_news]))
            X_base = X_full_df.reindex(columns=baseline_cols).fillna(0.0).to_numpy(dtype=float)
            baseline_ret = float(baseline_model.predict(X_base)[0])

    payload = _build_prediction_payload(
        champion_name=champion_name,
        bucket_time=latest_row["time_bucket"],
        base_p0=base_p0,
        pred_return_4h=pred_ret_full,
        vol_pre=vol_pre,
        macro_drivers=_extract_macro_drivers(row_with_news),
    )

    sig = _load_significance_meta(significance_path)
    payload.update({
        "inference_mode": "fast_existing_model",
        "article_count_used": len(news_meta["articles"]),
        "mean_sentiment_score": news_meta["mean_sentiment"],
        "matched_topics": news_meta["matched_topics"],
        "embedding_status": news_meta["embedding_status"],
        "tfidf_status": news_meta["tfidf_status"],
        "news_delta_return_pct": round(news_delta_ret * 100, 4),
        "no_news_return_pct": round(pred_ret_no_news * 100, 4),
        "baseline_return_pct": round(baseline_ret * 100, 4) if baseline_ret is not None else None,
        "sentiment_adds_value": sig.get("sentiment_adds_value"),
        "articles_scored": news_meta["articles"][:10],
    })

    if write_latest:
        os.makedirs(os.path.dirname(output_json_path) or ".", exist_ok=True)
        with open(output_json_path, "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=2)
        _persist_eval_safe(
            "latest_prediction",
            payload,
            model_engine=str(champion_name),
        )

    return payload


def _fetch_latest_gold_price() -> float | None:
    """Ambil harga penutupan GC=F terkini (yfinance); None bila offline."""
    try:
        import yfinance as yf

        hist = yf.Ticker("GC=F").history(period="2d", interval="1h")
        if hist is not None and not hist.empty and "Close" in hist.columns:
            val = float(hist["Close"].dropna().iloc[-1])
            return val if np.isfinite(val) and val > 0 else None
    except Exception:  # noqa: BLE001
        return None
    return None


def refresh_prediction_from_rss(
    *,
    feeds: dict[str, str] | None = None,
    feed_keys: tuple[str, ...] = ("gnews_gold", "gnews_gold_prices", "cnbc_markets"),
    max_per_feed: int = 20,
    write_prediction: bool = True,
    features_parquet: str = "data/processed/bucketed_features.parquet",
    model_bundle_path: str = "models/champion_fair_model.joblib",
    output_json_path: str = "data/processed/latest_prediction.json",
) -> dict:
    """Refresh prediksi cepat dari RSS terbaru memakai model champion yang sudah ada."""
    all_feeds = feeds or DEFAULT_RSS_FEEDS
    selected = {k: all_feeds[k] for k in feed_keys if k in all_feeds}
    articles: list[dict] = []
    seen_links: set[str] = set()
    for label, url in selected.items():
        for item in fetch_feed_articles(label, url, max_articles=max_per_feed):
            link = item.get("link") or item.get("title")
            if link and link not in seen_links:
                seen_links.add(link)
                articles.append(item)

    if not articles:
        return {
            "status": "unavailable",
            "reason": "Semua feed berita gagal diambil; prediksi tidak diperbarui.",
        }

    live_price = _fetch_latest_gold_price()
    return predict_news_with_existing_model(
        articles,
        features_parquet=features_parquet,
        model_bundle_path=model_bundle_path,
        output_json_path=output_json_path,
        current_gold_price=live_price,
        write_latest=write_prediction,
    )


if __name__ == "__main__":
    generate_live_prediction()


DEFAULT_BUCKETED_FEATURES_PARQUET = "data/processed/bucketed_features.parquet"
_LIVE_PRED_LOCK = threading.Lock()
_LIVE_PRED_CACHE: tuple[float, dict] | None = None
_LIVE_PRED_TTL_S = 60.0


def compute_live_prediction_from_db(
    *,
    news_limit: int = 12,
    features_parquet: str | None = None,
    force_refresh: bool = False,
) -> dict | None:
    """Bangun prediksi live dari berita + candle DB memakai champion_fair_model (mode stateless)."""
    global _LIVE_PRED_CACHE
    use_cache = (
        not force_refresh
        and features_parquet is None
        and not os.environ.get("PYTEST_CURRENT_TEST")
    )
    now_mono = time.monotonic()
    if (
        use_cache
        and _LIVE_PRED_CACHE is not None
        and (now_mono - _LIVE_PRED_CACHE[0]) < _LIVE_PRED_TTL_S
    ):
        return dict(_LIVE_PRED_CACHE[1])

    with _LIVE_PRED_LOCK:
        now_mono = time.monotonic()
        if (
            use_cache
            and _LIVE_PRED_CACHE is not None
            and (now_mono - _LIVE_PRED_CACHE[0]) < _LIVE_PRED_TTL_S
        ):
            return dict(_LIVE_PRED_CACHE[1])

        try:
            from src.db import is_db_configured, load_news_articles_records

            if not is_db_configured():
                return None
            raw_articles = load_news_articles_records(limit=news_limit)
            if not raw_articles:
                return None

            articles = [
                {
                    "title": str(a.get("title") or ""),
                    "summary": str(a.get("summary") or ""),
                    "sentiment_score": a.get("overall_sentiment_score", a.get("sentiment_score")),
                }
                for a in raw_articles
            ]
            result = predict_news_with_existing_model(
                articles,
                features_parquet=features_parquet or DEFAULT_BUCKETED_FEATURES_PARQUET,
                write_latest=False,
            )
            if result.get("status") not in ("ok", "success"):
                return None
            if use_cache:
                _LIVE_PRED_CACHE = (time.monotonic(), dict(result))
            _persist_eval_safe(
                "latest_prediction",
                result,
                model_engine=str(result.get("model_champion") or "champion_fair_model"),
            )
            return result
        except Exception as exc:  # noqa: BLE001
            print(f"[Predict] Peringatan compute_live_prediction_from_db: {type(exc).__name__}: {exc}")
            return None
