"""Backfill idempoten seluruh data live & pipeline dari file disk ke PostgreSQL.

Dapat dijalankan berkali-kali dengan aman (ON CONFLICT DO UPDATE / DO NOTHING,
dengan tetap menjaga immutability record `live` / `live_pre_release` yang
sudah ter-grade).

Jalankan dari `services/sentiment-analysis`:
    uv run python -m src.pipeline.backfill_sql
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path
from typing import Any

import pandas as pd

_SERVICE_DIR = Path(__file__).resolve().parents[2]
if str(_SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(_SERVICE_DIR))

from src.db import (  # noqa: E402
    finish_pipeline_run,
    is_db_configured,
    record_event_forecast_run,
    record_model_evaluation,
    start_pipeline_run,
    sync_forecast_archive_to_db,
    upsert_economic_calendar_df,
    upsert_macro_daily_df,
    upsert_macro_monthly_df,
)
from src.models.forecast_archive import (  # noqa: E402
    MACRO_ARCHIVE_COLUMNS,
    XAU_ARCHIVE_COLUMNS,
    _read_jsonl_by_id,
    _sort_records,
)


def run_backfill(service_dir: Path | None = None) -> dict[str, Any]:
    base = service_dir or _SERVICE_DIR
    if not is_db_configured():
        raise RuntimeError(
            "PostgreSQL tidak terkonfigurasi atau DISABLE_DB_SYNC=1. Pastikan DATABASE_URL terisi."
        )

    started_mono = time.monotonic()
    run_id = start_pipeline_run("backfill", trigger_source="cli")
    counts: dict[str, Any] = {}
    provenance_manifest: dict[str, Any] | None = None
    status_val = "failed"
    err_msg: str | None = None

    try:
        # 1. Kalender ekonomi
        cal_path = base / "data" / "raw" / "calendar" / "economic_calendar_enriched.csv"
        if cal_path.exists():
            df_cal = pd.read_csv(cal_path)
            counts["calendar"] = upsert_economic_calendar_df(df_cal)
            print(f"[Backfill] 1/6 calendar: {counts['calendar']}", flush=True)
        else:
            counts["calendar"] = {"skipped": "file_missing"}

        # 2. Makro harian
        macro_daily_path = base / "data" / "raw" / "macro" / "macro_context.csv"
        if macro_daily_path.exists():
            df_macro = pd.read_csv(macro_daily_path)
            counts["macro_daily_rows"] = upsert_macro_daily_df(df_macro)
            print(f"[Backfill] 2/6 macro_daily_observations: {counts['macro_daily_rows']}", flush=True)
        else:
            counts["macro_daily_rows"] = 0

        # 3. Makro bulanan PIT
        macro_monthly_path = base / "data" / "raw" / "macro" / "macro_monthly_indicators.csv"
        if macro_monthly_path.exists():
            df_monthly = pd.read_csv(macro_monthly_path)
            counts["macro_monthly_rows"] = upsert_macro_monthly_df(df_monthly)
            print(f"[Backfill] 3/6 macro_monthly_indicators: {counts['macro_monthly_rows']}", flush=True)
        else:
            counts["macro_monthly_rows"] = 0

        # 4. Proyeksi event mendatang
        forecasts_path = base / "data" / "processed" / "upcoming_event_forecasts.json"
        if forecasts_path.exists():
            forecasts_payload = json.loads(forecasts_path.read_text(encoding="utf-8"))
            counts["event_forecast_runs"] = record_event_forecast_run(
                forecasts_payload, pipeline_run_id=run_id
            )
            print(f"[Backfill] 4/6 event_forecast_runs: {counts['event_forecast_runs']}", flush=True)
        else:
            counts["event_forecast_runs"] = 0

        # 5. Evaluasi OOS walk-forward
        eval_path = base / "reports" / "event_forecast_eval.json"
        if eval_path.exists():
            eval_payload = json.loads(eval_path.read_text(encoding="utf-8"))
            eval_id = record_model_evaluation(
                "event_walk_forward",
                eval_payload,
                model_engine=str(eval_payload.get("model_engine") or "pytorch_deep_learning"),
            )
            counts["model_evaluation_id"] = eval_id
            print(f"[Backfill] 5/6 model_evaluations: {eval_id}", flush=True)

        # 6. Arsip Prediksi vs Aktual (macro & xau)
        archive_dir = base / "data" / "processed" / "forecast_archive"
        macro_archive_rows = _sort_records(
            list(
                _read_jsonl_by_id(
                    archive_dir / "macro_pred_vs_actual.jsonl", MACRO_ARCHIVE_COLUMNS
                ).values()
            )
        )
        xau_archive_rows = _sort_records(
            list(
                _read_jsonl_by_id(
                    archive_dir / "xau_pred_vs_actual.jsonl", XAU_ARCHIVE_COLUMNS
                ).values()
            )
        )
        counts["forecast_archive"] = sync_forecast_archive_to_db(
            macro_archive_rows, xau_archive_rows
        )
        print(f"[Backfill] 6/6 event_forecast_archive: {counts['forecast_archive']}", flush=True)

        # 7. Provenance manifest & stateless snapshot (significance, latest_prediction, market_context)
        prov_path = base / "data" / "processed" / "provenance.json"
        if prov_path.exists():
            provenance_manifest = json.loads(prov_path.read_text(encoding="utf-8"))

        sig_path = base / "reports" / "significance.json"
        if sig_path.exists():
            sig_payload = json.loads(sig_path.read_text(encoding="utf-8"))
            counts["significance_id"] = record_model_evaluation(
                "significance",
                sig_payload,
                model_engine=str(sig_payload.get("champion_model") or "champion_fair_model"),
            )

        pred_path = base / "data" / "processed" / "latest_prediction.json"
        if pred_path.exists():
            pred_payload = json.loads(pred_path.read_text(encoding="utf-8"))
            counts["latest_prediction_id"] = record_model_evaluation(
                "latest_prediction",
                pred_payload,
                model_engine=str(pred_payload.get("model_champion") or "champion_fair_model"),
            )

        feat_parquet = base / "data" / "processed" / "bucketed_features.parquet"
        if feat_parquet.exists():
            from src.models.predict import persist_market_context_snapshot

            counts["market_context_id"] = persist_market_context_snapshot(str(feat_parquet))

        status_val = "success"
        return {
            "status": "ok",
            "pipeline_run_id": run_id,
            "duration_ms": int((time.monotonic() - started_mono) * 1000),
            "counts": counts,
        }
    except Exception as exc:
        err_msg = f"{type(exc).__name__}: {exc}"
        raise
    finally:
        finish_pipeline_run(
            run_id,
            status_val,
            duration_ms=int((time.monotonic() - started_mono) * 1000),
            provenance=provenance_manifest,
            summary=counts,
            error_message=err_msg,
        )


if __name__ == "__main__":
    summary = run_backfill()
    print(json.dumps(summary, indent=2, ensure_ascii=False))
