"""HTTP service (FastAPI) untuk sentiment-analysis.

Membungkus pipeline sync dan inferensi cepat sebagai service terpisah:

    GET  /health        -> status service
    POST /sync          -> mulai run_full_sync di background (single-flight)
    GET  /sync/status   -> status sync terakhir
    GET  /prediction    -> isi data/processed/latest_prediction.json apa adanya
    GET  /significance  -> isi reports/significance.json apa adanya
    POST /predict/news  -> inferensi cepat memakai champion_fair_model.joblib

Jalankan dari direktori service:
    uvicorn src.serve:app --host 0.0.0.0 --port 8000
"""

from contextlib import asynccontextmanager
import hmac
import json
import os
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel

# Direktori service (services/sentiment-analysis). Pipeline memakai path
# relatif terhadap cwd (config.yaml, data/...), jadi pastikan cwd selalu di
# sini terlepas dari mana uvicorn dijalankan.
_SERVICE_DIR = Path(__file__).resolve().parents[1]
os.chdir(_SERVICE_DIR)

# Artifact prediksi & signifikansi ditulis pipeline relatif terhadap service dir.
_PREDICTION_PATH = _SERVICE_DIR / "data" / "processed" / "latest_prediction.json"
_SIGNIFICANCE_PATH = _SERVICE_DIR / "reports" / "significance.json"
_EVENT_FORECASTS_PATH = _SERVICE_DIR / "data" / "processed" / "upcoming_event_forecasts.json"
_EVENT_EVAL_PATH = _SERVICE_DIR / "reports" / "event_forecast_eval.json"

# Lock single-flight cross-request: hanya satu run_full_sync / fast-refresh
# yang menulis artifact pada satu waktu.
_sync_lock = threading.Lock()
_state_lock = threading.Lock()
_sync_state: dict = {
    "running": False,
    "last_started_at": None,
    "last_finished_at": None,
    "last_result": None,
    "last_error": None,
}
_watcher_stop = threading.Event()


def _now_utc() -> str:
    """Timestamp ISO-8601 UTC untuk field status sync."""
    return datetime.now(timezone.utc).isoformat()


def _verify_pipeline_token(request: Request, *, require_configured: bool) -> JSONResponse | None:
    """Verifikasi header `x-pipeline-token` secara constant-time untuk operasi mutasi berat."""
    expected = os.environ.get("PIPELINE_SYNC_TOKEN", "").strip()
    if not expected:
        if require_configured:
            return JSONResponse(
                {"status": "disabled", "reason": "PIPELINE_SYNC_TOKEN tidak diset; operasi ini dinonaktifkan."},
                status_code=503,
            )
        return None
    provided = (request.headers.get("x-pipeline-token") or "").strip()
    if not provided or not hmac.compare_digest(provided, expected):
        return JSONResponse(
            {"status": "unauthorized", "reason": "Header x-pipeline-token tidak valid."},
            status_code=401,
        )
    return None


def _is_truthy(val: str | None) -> bool:
    return (val or "").strip().lower() in ("1", "true", "yes", "on")


def _is_db_first_enabled() -> bool:
    return _is_truthy(os.environ.get("STATELESS_DB_FIRST", "false"))


def _read_eval_db_or_file(
    eval_type: str,
    path: Path,
    missing_reason: str,
    error_prefix: str,
) -> JSONResponse:
    def _try_db() -> JSONResponse | None:
        try:
            from src.db import load_latest_model_evaluation

            db_payload = load_latest_model_evaluation(eval_type)
            if isinstance(db_payload, dict) and db_payload:
                return JSONResponse(db_payload)
        except Exception as exc:  # noqa: BLE001
            print(f"[Serve] Peringatan baca DB ({eval_type}): {type(exc).__name__}: {exc}")
        return None

    def _try_file() -> JSONResponse | None:
        try:
            with open(path, "r", encoding="utf-8") as f:
                payload = json.load(f)
            return JSONResponse(payload)
        except FileNotFoundError:
            return None
        except (OSError, json.JSONDecodeError) as exc:
            print(f"[Serve] {error_prefix}: {type(exc).__name__}: {exc}")
            return JSONResponse({"status": "unavailable", "reason": error_prefix}, status_code=503)

    if _is_db_first_enabled():
        res = _try_db()
        if res is not None:
            return res
        file_res = _try_file()
        if file_res is not None:
            return file_res
    else:
        file_res = _try_file()
        if file_res is not None:
            return file_res
        res = _try_db()
        if res is not None:
            return res

    return JSONResponse({"status": "unavailable", "reason": missing_reason}, status_code=503)


def _read_json_or_503(path: Path, missing_reason: str, error_prefix: str) -> JSONResponse:
    try:
        with open(path, "r", encoding="utf-8") as f:
            payload = json.load(f)
    except FileNotFoundError:
        return JSONResponse({"status": "unavailable", "reason": missing_reason}, status_code=503)
    except (OSError, json.JSONDecodeError) as exc:
        print(f"[Serve] {error_prefix}: {type(exc).__name__}: {exc}")
        return JSONResponse(
            {"status": "unavailable", "reason": error_prefix},
            status_code=503,
        )
    return JSONResponse(payload)


def _start_news_watcher_if_enabled() -> threading.Thread | None:
    if os.environ.get("ENABLE_NEWS_WATCHER", "").strip().lower() not in ("1", "true", "yes"):
        return None
    _watcher_stop.clear()
    poll_s = int(os.environ.get("NEWS_WATCHER_POLL_SECONDS", "120") or "120")
    max_idle_s = int(os.environ.get("NEWS_WATCHER_MAX_IDLE_SECONDS", "10800") or "10800")

    def _runner() -> None:
        from src.pipeline.news_watcher import run_news_watcher_loop

        run_news_watcher_loop(
            poll_seconds=poll_s,
            max_idle_seconds=max_idle_s,
            fast_predict=True,
            sync_lock=_sync_lock,
            stop_event=_watcher_stop,
        )

    thread = threading.Thread(target=_runner, name="news-watcher", daemon=True)
    thread.start()
    return thread


def _sync_mlflow_on_startup_if_enabled() -> None:
    if os.environ.get("MLFLOW_AUTO_SYNC", "true").strip().lower() not in ("1", "true", "yes", "on"):
        return
    from src.models.mlflow_registry import get_tracking_uri, sync_production_models_from_mlflow

    if not get_tracking_uri():
        return
    status = sync_production_models_from_mlflow()
    synced = [
        k for k, m in (status.get("models") or {}).items() if m.get("source") == "mlflow"
    ]
    print(f"[MLflow] Startup sync selesai ({len(synced)} model dari registry: {', '.join(synced) or 'fallback lokal'}).")


@asynccontextmanager
async def _lifespan(_app: FastAPI):
    if os.environ.get("DB_AUTO_BOOTSTRAP", "true").strip().lower() in ("1", "true", "yes", "on"):
        try:
            from src.pipeline.db_bootstrap import bootstrap_data_from_db

            bootstrap_data_from_db()
        except Exception as exc:  # noqa: BLE001 - non-fatal agar service tetap hidup
            print(f"[DBBootstrap] Peringatan saat startup: {type(exc).__name__}: {exc}")
    _sync_mlflow_on_startup_if_enabled()
    watcher = _start_news_watcher_if_enabled()
    try:
        yield
    finally:
        if watcher is not None:
            _watcher_stop.set()
            watcher.join(timeout=2.0)


app = FastAPI(title="XAUUSD Sentiment Analysis Service", version="0.2.0", lifespan=_lifespan)


class NewsArticleInput(BaseModel):
    title: str = ""
    summary: str = ""
    sentiment_score: float | None = None


class PredictNewsRequest(BaseModel):
    title: str | None = None
    summary: str | None = None
    current_gold_price: float | None = None
    articles: list[NewsArticleInput] | None = None


def _run_sync_job(runner, *, thread_name: str):
    """Jalankan worker sync non-blocking di bawah single-flight lock."""
    if not _sync_lock.acquire(blocking=False):
        return JSONResponse({"status": "already_running"}, status_code=409)

    with _state_lock:
        _sync_state["running"] = True
        _sync_state["last_started_at"] = _now_utc()

    def _target() -> None:
        result, error = "error", None
        try:
            runner()
            result = "success"
        except Exception as exc:  # noqa: BLE001 - error apa pun harus tercatat, bukan men-crash service
            error = f"{type(exc).__name__}: {exc}"
        finally:
            with _state_lock:
                _sync_state["running"] = False
                _sync_state["last_finished_at"] = _now_utc()
                _sync_state["last_result"] = result
                _sync_state["last_error"] = error
            _sync_lock.release()

    try:
        threading.Thread(target=_target, name=thread_name, daemon=True).start()
    except Exception:
        with _state_lock:
            _sync_state["running"] = False
            _sync_state["last_finished_at"] = _now_utc()
            _sync_state["last_result"] = "error"
            _sync_state["last_error"] = "gagal memulai thread sync"
        _sync_lock.release()
        raise

    return JSONResponse({"status": "accepted"}, status_code=202)


def _run_full_sync_job() -> None:
    from src.pipeline.sync import run_full_sync

    run_full_sync(write_prediction=True, trigger_source="api")


def _run_stateless_sync_job() -> None:
    from src.pipeline.stateless_sync import run_stateless_db_sync

    run_stateless_db_sync(trigger_source="worker_stateless")


@app.get("/health")
def health() -> dict:
    """Liveness service + ringkasan status MLflow Model Registry."""
    from src.models.mlflow_registry import get_registry_status

    reg = get_registry_status()
    synced_models = {
        k: {
            "source": v.get("source"),
            "version": v.get("version"),
        }
        for k, v in (reg.get("models") or {}).items()
    }
    return {
        "status": "ok",
        "mlflow": {
            "enabled": bool(reg.get("enabled")),
            "alias": reg.get("alias"),
            "last_sync_utc": reg.get("last_sync_utc"),
            "synced_models": synced_models,
        },
    }


@app.get("/models/status")
def models_status() -> dict:
    """Status detail model produksi dari MLflow Model Registry / fallback lokal."""
    from src.models.mlflow_registry import get_registry_status

    return get_registry_status()


@app.post("/models/reload")
def reload_models_from_mlflow(request: Request):
    """Tarik ulang model ber-alias `@production` dari MLflow Model Registry tanpa restart container."""
    auth_err = _verify_pipeline_token(request, require_configured=True)
    if auth_err is not None:
        return auth_err
    from src.models.mlflow_registry import _is_truthy, sync_production_models_from_mlflow

    status = sync_production_models_from_mlflow(required=False)
    if status.get("last_error") and _is_truthy(os.environ.get("MLFLOW_REQUIRED")):
        return JSONResponse({"status": "unavailable", **status}, status_code=503)
    return {"status": "ok", **status}


@app.post("/sync", status_code=202)
def trigger_sync():
    """Mulai sync penuh di background thread; 409 kalau sedang berjalan."""
    if not _is_truthy(os.environ.get("ENABLE_HEAVY_PIPELINE_SYNC", "true")):
        return JSONResponse(
            {
                "status": "disabled",
                "reason": "Heavy pipeline sync dinonaktifkan di server stateless (gunakan /stateless/sync untuk sync in-app DB-only).",
            },
            status_code=503,
        )
    return _run_sync_job(_run_full_sync_job, thread_name="pipeline-sync")


@app.post("/stateless/sync", status_code=202)
def trigger_stateless_sync(request: Request):
    """Sync in-app DB-first (kalender/makro/berita/forecast/prediksi) memakai scratch /tmp."""
    auth_err = _verify_pipeline_token(request, require_configured=False)
    if auth_err is not None:
        return auth_err
    return _run_sync_job(_run_stateless_sync_job, thread_name="stateless-sync")


@app.post("/stateless/calendar/refresh")
def refresh_calendar_stateless_endpoint(request: Request, force_refresh: bool = True):
    """Refresh kalender ekonomi + aktual BLS/FRED ke Cloud DB tanpa meninggalkan file server."""
    auth_err = _verify_pipeline_token(request, require_configured=False)
    if auth_err is not None:
        return auth_err
    if not _sync_lock.acquire(blocking=False):
        return JSONResponse({"status": "busy", "reason": "Sync lain sedang berjalan."}, status_code=409)
    try:
        from src.pipeline.stateless_sync import refresh_calendar_stateless

        return JSONResponse(
            refresh_calendar_stateless(force_refresh=force_refresh, pre_event_forecasts=True)
        )
    except Exception as exc:  # noqa: BLE001
        print(f"[Serve] /stateless/calendar/refresh gagal: {type(exc).__name__}: {exc}")
        return JSONResponse(
            {"status": "unavailable", "reason": "Gagal memperbarui kalender stateless ke DB; cek log server."},
            status_code=503,
        )
    finally:
        _sync_lock.release()


@app.get("/sync/status")
def sync_status() -> dict:
    """Status sync terakhir; di-poll worker sampai running=false."""
    with _state_lock:
        return dict(_sync_state)


@app.get("/prediction")
def prediction():
    """Kembalikan prediksi terbaru dari PostgreSQL, file JSON, atau hitung live dari DB."""
    res = _read_eval_db_or_file(
        "latest_prediction",
        _PREDICTION_PATH,
        "latest_prediction belum tersedia di database maupun disk.",
        "gagal membaca prediksi",
    )
    if res.status_code == 200:
        return res

    from src.models.predict import compute_live_prediction_from_db

    live_pred = compute_live_prediction_from_db()
    if live_pred is not None:
        return JSONResponse(live_pred)
    return res


@app.get("/significance")
def significance():
    """Kembalikan signifikansi model dari PostgreSQL atau fallback reports/significance.json."""
    return _read_eval_db_or_file(
        "significance",
        _SIGNIFICANCE_PATH,
        "reports/significance.json belum tersedia di database maupun disk.",
        "gagal membaca laporan signifikansi",
    )


def _load_event_forecasts_with_db_fallback() -> tuple[dict | None, str | None]:
    def _from_db() -> dict | None:
        try:
            from src.db import load_latest_event_forecasts_payload

            return load_latest_event_forecasts_payload()
        except Exception:  # noqa: BLE001
            return None

    if _is_db_first_enabled():
        db_payload = _from_db()
        if db_payload:
            return db_payload, None

    try:
        with open(_EVENT_FORECASTS_PATH, "r", encoding="utf-8") as f:
            return json.load(f), None
    except (FileNotFoundError, OSError, json.JSONDecodeError) as exc:
        db_payload = _from_db()
        if db_payload:
            return db_payload, None
        if isinstance(exc, FileNotFoundError):
            return None, "upcoming_event_forecasts.json belum ada; jalankan event forecaster terlebih dahulu."
        print(f"[Serve] gagal membaca proyeksi event: {type(exc).__name__}: {exc}")
        return None, "gagal membaca proyeksi event"


@app.get("/events/forecasts")
def event_forecasts():
    """Kembalikan proyeksi event makro mendatang + skenario XAU/USD."""
    payload, err = _load_event_forecasts_with_db_fallback()
    if payload is None:
        return JSONResponse({"status": "unavailable", "reason": err}, status_code=503)
    return JSONResponse(payload)


@app.get("/events/forecasts/history")
def event_forecasts_history(event_code: str | None = None, limit: int = 50):
    """Kembalikan histori append-only prediksi Event Forecaster dari PostgreSQL."""
    try:
        from src.db import load_event_forecast_history

        rows = load_event_forecast_history(event_code=event_code, limit=limit)
    except Exception as exc:  # noqa: BLE001
        print(f"[Serve] gagal membaca histori prediksi: {type(exc).__name__}: {exc}")
        return JSONResponse(
            {"status": "unavailable", "reason": "gagal membaca histori prediksi dari database"},
            status_code=503,
        )
    return JSONResponse({"status": "ok", "count": len(rows), "records": rows})


@app.get("/events/forecasts/{event_code}")
def event_forecast_by_code(event_code: str):
    """Kembalikan proyeksi event spesifik (nfp | cpi | pce | fomc)."""
    code = event_code.strip().lower()
    if code == "core_pce":
        code = "pce"
    payload, err = _load_event_forecasts_with_db_fallback()
    if payload is None:
        return JSONResponse(
            {"status": "unavailable", "reason": err or "upcoming_event_forecasts.json belum tersedia."},
            status_code=503,
        )

    matches = [fc for fc in (payload.get("forecasts") or []) if str(fc.get("event_code")).lower() == code]
    if not matches:
        return JSONResponse(
            {"status": "unavailable", "reason": f"Proyeksi untuk event '{event_code}' tidak ditemukan."},
            status_code=404,
        )
    return JSONResponse(
        {
            "status": "ok",
            "generated_at_utc": payload.get("generated_at_utc"),
            "forecast": matches[0],
        }
    )


@app.get("/events/evaluation")
def event_evaluation():
    """Kembalikan laporan evaluasi OOS Walk-Forward CV dari PostgreSQL atau fallback disk."""
    return _read_eval_db_or_file(
        "event_walk_forward",
        _EVENT_EVAL_PATH,
        "reports/event_forecast_eval.json belum ada di database maupun disk.",
        "gagal membaca evaluasi event forecaster",
    )


@app.get("/events/archive")
def event_archive(
    dataset: str = "macro",
    source: str = "all",
    event_code: str = "all",
    format: str = "json",
    limit: int = 500,
):
    """Kembalikan atau ekspor arsip permanen Prediksi vs Aktual (JSON / CSV)."""
    from src.models.forecast_archive import (
        DEFAULT_ARCHIVE_DIR,
        export_archive_csv,
        load_forecast_archive,
    )

    ds = "xau" if dataset.strip().lower() == "xau" else "macro"
    if format.strip().lower() == "csv":
        csv_text = export_archive_csv(
            archive_dir=DEFAULT_ARCHIVE_DIR,
            dataset=ds,
            source=source,
            event_code=event_code,
        )
        return Response(
            content=csv_text,
            media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="{ds}_pred_vs_actual.csv"'},
        )
    return JSONResponse(
        load_forecast_archive(
            archive_dir=DEFAULT_ARCHIVE_DIR,
            dataset=ds,
            source=source,
            event_code=event_code,
            limit=limit,
        )
    )


@app.post("/events/forecast/refresh")
def refresh_event_forecasts(request: Request, fast: bool = True):
    """Jalankan ulang Pre-Event Forecaster + Direct XAU/USD Impact secara sinkron."""
    if not fast:
        auth_err = _verify_pipeline_token(request, require_configured=True)
        if auth_err is not None:
            return auth_err
    if not _sync_lock.acquire(blocking=False):
        return JSONResponse({"status": "busy", "reason": "Sync lain sedang berjalan."}, status_code=409)
    started_mono = time.monotonic()
    run_id = None
    try:
        from src.db import start_pipeline_run

        run_id = start_pipeline_run("event_forecast_refresh", trigger_source="api")
    except Exception:  # noqa: BLE001
        run_id = None
    status_val = "failed"
    err_msg = None
    summary_data = None
    try:
        from src.acquire.news import load_config
        from src.models.dl_event_forecaster import refresh_event_forecasts_from_config

        cfg = load_config()
        res = refresh_event_forecasts_from_config(fast=fast, cfg=cfg)
        status_val = "success" if res.get("status") == "ok" else "partial"
        summary_data = {
            "fast": fast,
            "forecast_count": len(res.get("forecasts") or []),
            "inference_mode": res.get("inference_mode"),
        }
        return JSONResponse(res)
    except Exception as exc:  # noqa: BLE001
        err_msg = f"{type(exc).__name__}: {exc}"
        print(f"[Serve] /events/forecast/refresh gagal: {err_msg}")
        return JSONResponse(
            {"status": "unavailable", "reason": "Gagal memperbarui proyeksi event; cek log server."},
            status_code=503,
        )
    finally:
        try:
            from src.db import finish_pipeline_run

            finish_pipeline_run(
                run_id,
                status_val,
                duration_ms=int((time.monotonic() - started_mono) * 1000),
                summary=summary_data,
                error_message=err_msg,
            )
        except Exception:  # noqa: BLE001
            pass
        _sync_lock.release()


@app.post("/predict/news")
def predict_news(req: PredictNewsRequest):
    """Prediksi dampak berita baru memakai champion_fair_model.joblib yang ada."""
    articles: list[dict] = []
    if req.articles:
        articles.extend(a.model_dump() for a in req.articles)
    elif (req.title or "").strip() or (req.summary or "").strip():
        articles.append({"title": req.title or "", "summary": req.summary or ""})

    if not articles or not any(
        str(a.get("title") or "").strip() or str(a.get("summary") or "").strip()
        for a in articles
    ):
        return JSONResponse(
            {"status": "unavailable", "reason": "Field title atau summary berita wajib diisi."},
            status_code=400,
        )

    try:
        from src.models.predict import predict_news_with_existing_model

        result = predict_news_with_existing_model(
            articles,
            current_gold_price=req.current_gold_price,
            write_latest=False,
        )
    except Exception as exc:  # noqa: BLE001
        import traceback

        traceback.print_exc()
        return JSONResponse(
            {
                "status": "unavailable",
                "reason": f"Gagal menjalankan model prediksi berita: {type(exc).__name__}: {exc}",
            },
            status_code=503,
        )
    if result.get("status") == "unavailable":
        return JSONResponse(result, status_code=503)
    return JSONResponse(result)


@app.post("/calendar/refresh")
def refresh_calendar(request: Request, force_refresh: bool = True):
    """Refresh ringan kalender ekonomi BLS/FRED tanpa menunggu full pipeline sync."""
    if not _is_truthy(os.environ.get("ENABLE_HEAVY_PIPELINE_SYNC", "true")):
        return JSONResponse(
            {
                "status": "disabled",
                "reason": "Calendar disk refresh dinonaktifkan di server stateless (kalender disync eksternal ke Cloud DB).",
            },
            status_code=503,
        )
    auth_err = _verify_pipeline_token(request, require_configured=False)
    if auth_err is not None:
        return auth_err
    if not _sync_lock.acquire(blocking=False):
        return JSONResponse({"status": "busy", "reason": "Sync lain sedang berjalan."}, status_code=409)
    try:
        from src.acquire.calendar import enrich_economic_calendar, write_calendar_provenance
        from src.acquire.news import load_config

        cfg = load_config()
        data_cfg = cfg.get("data", {})
        cal_complete = data_cfg.get(
            "calendar_file_complete",
            "data/raw/calendar/economic_calendar_enriched.csv",
        )
        cal_raw = data_cfg.get("calendar_file_raw") or cal_complete
        df = enrich_economic_calendar(cal_raw, cal_complete, force_refresh=force_refresh)
        write_calendar_provenance(cal_complete)
        try:
            from src.models.dl_event_forecaster import refresh_event_forecasts_from_config

            refresh_event_forecasts_from_config(fast=True, cfg=cfg)
        except Exception as exc:  # noqa: BLE001
            print(f"[Serve] Cascade re-forecast pasca /calendar/refresh gagal: {exc}")
        n_real = int((~df["is_simulated"]).sum()) if "is_simulated" in df.columns else 0
        return {
            "status": "ok",
            "total_events": int(len(df)),
            "real_events": n_real,
            "simulated_events": int(len(df) - n_real),
        }
    except Exception as exc:  # noqa: BLE001
        print(f"[Serve] /calendar/refresh gagal: {type(exc).__name__}: {exc}")
        return JSONResponse(
            {"status": "unavailable", "reason": "Gagal memperbarui kalender ekonomi; cek log server."},
            status_code=503,
        )
    finally:
        _sync_lock.release()
