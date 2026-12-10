"""Offline unit tests for Cloud PostgreSQL data bootstrap (`src.pipeline.db_bootstrap`)."""

from __future__ import annotations

import json
from pathlib import Path

import pandas as pd

from src.pipeline.db_bootstrap import bootstrap_data_from_db


def test_bootstrap_skips_when_db_not_configured(monkeypatch, tmp_path: Path):
    monkeypatch.setattr("src.db.is_db_configured", lambda: False)
    result = bootstrap_data_from_db(data_dir=tmp_path)
    assert result["status"] == "skipped"
    assert result["reason"] == "db_not_configured"
    assert result["exported"] == {}


def test_bootstrap_exports_all_datasets_and_is_idempotent(monkeypatch, tmp_path: Path):
    calls: dict[str, int] = {
        "price": 0,
        "calendar": 0,
        "macro_daily": 0,
        "macro_monthly": 0,
        "news": 0,
    }

    def fake_price(timeframe: str = "1h") -> pd.DataFrame:
        calls["price"] += 1
        return pd.DataFrame(
            [
                {
                    "time": "2026-12-01 00:00:00+00:00",
                    "open": 2650.0,
                    "high": 2655.0,
                    "low": 2648.0,
                    "close": 2652.5,
                    "volume": 1200,
                    "spread": 15,
                }
            ]
        )

    def fake_calendar() -> pd.DataFrame:
        calls["calendar"] += 1
        return pd.DataFrame(
            [
                {
                    "timestamp_utc": "2026-12-04 13:30:00+00:00",
                    "event_name": "Non-Farm Employment Change",
                    "event_code": "NFP",
                    "currency": "USD",
                    "impact": "High",
                    "actual": 227.0,
                    "forecast": 200.0,
                    "previous": 36.0,
                }
            ]
        )

    def fake_macro_daily() -> pd.DataFrame:
        calls["macro_daily"] += 1
        return pd.DataFrame(
            [
                {
                    "date": "2026-12-04 00:00:00+00:00",
                    "us10y_close": 4.21,
                    "dxy_close": 106.1,
                }
            ]
        )

    def fake_macro_monthly() -> pd.DataFrame:
        calls["macro_monthly"] += 1
        return pd.DataFrame(
            [
                {
                    "obs_month": "2026-11-01",
                    "cpi_yoy": 2.7,
                    "pce_yoy": 2.4,
                }
            ]
        )

    def fake_news() -> list[dict]:
        calls["news"] += 1
        return [
            {
                "id": "art-1",
                "title": "Gold steady ahead of US payrolls",
                "published_at": "2026-12-04T10:00:00Z",
                "source": "Reuters",
                "url": "https://example.com/gold-payrolls",
                "sentiment_score": 0.25,
                "sentiment_label": "bullish",
            }
        ]

    monkeypatch.setattr("src.db.is_db_configured", lambda: True)
    monkeypatch.setattr("src.db.load_price_candles_df", fake_price)
    monkeypatch.setattr("src.db.load_economic_calendar_df", fake_calendar)
    monkeypatch.setattr("src.db.load_macro_daily_df", fake_macro_daily)
    monkeypatch.setattr("src.db.load_macro_monthly_df", fake_macro_monthly)
    monkeypatch.setattr("src.db.load_news_articles_records", fake_news)

    first = bootstrap_data_from_db(data_dir=tmp_path)
    assert first["status"] == "ok"
    assert calls == {"price": 2, "calendar": 1, "macro_daily": 1, "macro_monthly": 1, "news": 1}

    h1_path = tmp_path / "raw/price/xauusd_h1_complete.csv"
    m15_path = tmp_path / "raw/price/xauusd_m15.csv"
    cal_path = tmp_path / "raw/calendar/economic_calendar_enriched.csv"
    macro_d_path = tmp_path / "raw/macro/macro_context.csv"
    macro_m_path = tmp_path / "raw/macro/macro_monthly_indicators.csv"
    corpus_path = tmp_path / "processed/news_corpus.jsonl"
    feed_path = tmp_path / "raw/news/news_sentiment_feed.json"

    for p in (h1_path, m15_path, cal_path, macro_d_path, macro_m_path, corpus_path, feed_path):
        assert p.exists() and p.stat().st_size > 0

    h1_df = pd.read_csv(h1_path)
    assert list(h1_df.columns) == ["time", "open", "high", "low", "close", "volume", "spread"]
    cal_df = pd.read_csv(cal_path)
    assert "timestamp_utc" in cal_df.columns and "event_name" in cal_df.columns
    macro_m_df = pd.read_csv(macro_m_path)
    assert "obs_month" in macro_m_df.columns

    corpus_lines = corpus_path.read_text(encoding="utf-8").strip().splitlines()
    assert len(corpus_lines) == 1
    assert json.loads(corpus_lines[0])["id"] == "art-1"

    feed_payload = json.loads(feed_path.read_text(encoding="utf-8"))
    assert feed_payload["status"] == "ok"
    assert len(feed_payload["articles"]) == 1

    # Second run without force must be a no-op and not invoke DB loaders again
    second = bootstrap_data_from_db(data_dir=tmp_path, force=False)
    assert second["status"] == "ok"
    assert second["exported"] == {}
    assert calls == {"price": 2, "calendar": 1, "macro_daily": 1, "macro_monthly": 1, "news": 1}

    # Forced run re-exports all datasets
    forced = bootstrap_data_from_db(data_dir=tmp_path, force=True)
    assert forced["status"] == "ok"
    assert len(forced["exported"]) > 0
    assert calls == {"price": 4, "calendar": 2, "macro_daily": 2, "macro_monthly": 2, "news": 2}
