"""Stateless DB-only sync helpers (tanpa ekspor atau membaca CSV/JSONL disk)."""

from __future__ import annotations

import json
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any


def _persist_significance_if_present(sig_path: Path = Path("reports/significance.json")) -> bool:
    if not sig_path.is_file():
        return False
    try:
        from src.db import is_db_configured, record_model_evaluation

        if not is_db_configured():
            return False
        data = json.loads(sig_path.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or not data:
            return False
        record_model_evaluation(
            "significance",
            data,
            model_engine=str(data.get("champion_model") or "champion_fair_model"),
        )
        return True
    except Exception as exc:  # noqa: BLE001
        print(f"[StatelessSync] Peringatan gagal persist significance.json: {exc}")
        return False


def refresh_calendar_stateless(
    *,
    force_refresh: bool = True,
    pre_event_forecasts: bool = True,
) -> dict[str, Any]:
    """Perbarui kalender ekonomi & actuals BLS/FRED langsung di Cloud DB tanpa CSV."""
    from src.acquire.calendar import enrich_economic_calendar
    from src.models.dl_event_forecaster import infer_events_from_checkpoints

    df = enrich_economic_calendar(raw_path=None, output_path=None, force_refresh=force_refresh)

    fc_status = "skipped"
    forecast_count = 0
    if pre_event_forecasts:
        try:
            fc_res = infer_events_from_checkpoints(
                calendar_path=None,
                macro_path=None,
                price_path=None,
                news_path=None,
                write_files=False,
            )
            fc_status = str(fc_res.get("status") or "unavailable")
            forecast_count = len(fc_res.get("forecasts") or [])
        except Exception as exc:  # noqa: BLE001
            print(f"[StatelessCalendar] Cascade Pre-Event Forecaster gagal: {exc}")
            fc_status = "error"

    n_real = int((~df["is_simulated"]).sum()) if "is_simulated" in df.columns else 0
    return {
        "status": "ok",
        "mode": "stateless_db",
        "total_events": int(len(df)),
        "real_events": n_real,
        "simulated_events": int(len(df) - n_real),
        "event_forecasts_status": fc_status,
        "forecast_count": forecast_count,
    }


def run_stateless_db_sync(*, trigger_source: str = "worker_stateless") -> dict[str, Any]:
    """Jalankan sync kalender, makro harian, berita RSS/API, event forecast & prediksi 4H murni lewat DB."""
    from src.acquire.calendar import enrich_economic_calendar
    from src.acquire.macro import DEFAULT_FRED_DAILY_SERIES, DEFAULT_TICKERS, fetch_and_align_macro_data
    from src.acquire.news import acquire_news_sentiment, load_config
    from src.db import finish_pipeline_run, load_macro_daily_df, start_pipeline_run
    from src.models.dl_event_forecaster import infer_events_from_checkpoints
    from src.models.predict import compute_live_prediction_from_db

    started_mono = time.monotonic()
    run_id = None
    try:
        run_id = start_pipeline_run("stateless_sync", trigger_source=trigger_source)
    except Exception:  # noqa: BLE001
        run_id = None

    status_val = "failed"
    err_msg: str | None = None
    summary: dict[str, Any] = {}
    try:
        cfg = load_config()
        macro_cfg = cfg.get("macro", {})
        news_cfg = cfg.get("news", {})

        df_cal = enrich_economic_calendar(raw_path=None, output_path=None, force_refresh=True)

        existing_macro = load_macro_daily_df(limit_days=5)
        macro_start = (
            (datetime.now(timezone.utc) - timedelta(days=60)).strftime("%Y-%m-%d")
            if existing_macro is not None and not existing_macro.empty
            else macro_cfg.get("start_date", "2010-01-01")
        )
        df_macro = fetch_and_align_macro_data(
            tickers=macro_cfg.get("tickers", DEFAULT_TICKERS),
            start_date=macro_start,
            end_date=macro_cfg.get("end_date"),
            output_path=None,
            lag_days=macro_cfg.get("lag_days", 1),
            fred_daily_series=macro_cfg.get("fred_daily_series", DEFAULT_FRED_DAILY_SERIES),
        )

        rss_articles = acquire_news_sentiment(
            output_dir=None,
            feeds=news_cfg.get("rss_feeds"),
            max_articles_per_feed=news_cfg.get("max_articles_per_feed", 60),
            lookback_days=news_cfg.get("lookback_days", 14),
            corpus_path=None,
        )

        api_added = 0
        api_cfg = news_cfg.get("api_news", {})
        if api_cfg.get("enabled", True):
            try:
                from src.acquire.news_api import fetch_gnews, fetch_newsapi_org

                for q in api_cfg.get("queries", ["gold XAUUSD", "Federal Reserve interest rate"]):
                    api_added += fetch_newsapi_org(corpus_path=None, query=q, max_pages=1)
                    api_added += fetch_gnews(corpus_path=None, query=q, max_pages=1)
            except Exception as exc:  # noqa: BLE001
                print(f"[StatelessSync] News API dilewati: {type(exc).__name__}: {exc}")

        try:
            fc_res = infer_events_from_checkpoints(
                calendar_path=None,
                macro_path=None,
                price_path=None,
                news_path=None,
                write_files=False,
            )
        except Exception as exc:  # noqa: BLE001
            print(f"[StatelessSync] Pre-Event Forecaster dilewati: {type(exc).__name__}: {exc}")
            fc_res = {"status": "unavailable", "reason": str(exc)}

        pred = compute_live_prediction_from_db(news_limit=12, force_refresh=True)
        sig_synced = _persist_significance_if_present()

        summary = {
            "calendar_events": int(len(df_cal)),
            "macro_rows": int(len(df_macro)) if df_macro is not None else 0,
            "rss_articles": len(rss_articles),
            "api_articles_added": api_added,
            "event_forecasts_status": fc_res.get("status"),
            "forecast_count": len(fc_res.get("forecasts") or []),
            "latest_prediction_status": (pred or {}).get("status"),
            "significance_synced": sig_synced,
        }
        status_val = "success" if fc_res.get("status") != "unavailable" else "partial"
        return {"status": status_val, **summary}
    except Exception as exc:
        err_msg = f"{type(exc).__name__}: {exc}"
        raise
    finally:
        try:
            finish_pipeline_run(
                run_id,
                status_val,
                duration_ms=int((time.monotonic() - started_mono) * 1000),
                summary=summary or None,
                error_message=err_msg,
            )
        except Exception:  # noqa: BLE001
            pass
