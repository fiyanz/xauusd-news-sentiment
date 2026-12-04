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
import json
import os
import threading
from datetime import datetime, timezone
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import JSONResponse
from pydantic import BaseModel

# Direktori service (services/sentiment-analysis). Pipeline memakai path
# relatif terhadap cwd (config.yaml, data/...), jadi pastikan cwd selalu di
# sini terlepas dari mana uvicorn dijalankan.
_SERVICE_DIR = Path(__file__).resolve().parents[1]
os.chdir(_SERVICE_DIR)

# Artifact prediksi & signifikansi ditulis pipeline relatif terhadap service dir.
_PREDICTION_PATH = _SERVICE_DIR / "data" / "processed" / "latest_prediction.json"
_SIGNIFICANCE_PATH = _SERVICE_DIR / "reports" / "significance.json"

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


def _read_json_or_503(path: Path, missing_reason: str, error_prefix: str) -> JSONResponse:
    try:
        with open(path, "r", encoding="utf-8") as f:
            payload = json.load(f)
    except FileNotFoundError:
        return JSONResponse({"status": "unavailable", "reason": missing_reason}, status_code=503)
    except (OSError, json.JSONDecodeError) as exc:
        return JSONResponse(
            {"status": "unavailable", "reason": f"{error_prefix}: {exc}"},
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


@asynccontextmanager
async def _lifespan(_app: FastAPI):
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


def _run_sync_background() -> None:
    """Worker thread: jalankan pipeline penuh, lalu catat hasil akhirnya."""
    result, error = "error", None
    try:
        from src.pipeline.sync import run_full_sync

        run_full_sync(write_prediction=True)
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


@app.get("/health")
def health() -> dict:
    """Liveness sederhana untuk healthcheck container."""
    return {"status": "ok"}


@app.post("/sync", status_code=202)
def trigger_sync():
    """Mulai sync penuh di background thread; 409 kalau sedang berjalan."""
    if not _sync_lock.acquire(blocking=False):
        return JSONResponse({"status": "already_running"}, status_code=409)

    with _state_lock:
        _sync_state["running"] = True
        _sync_state["last_started_at"] = _now_utc()

    try:
        threading.Thread(
            target=_run_sync_background, name="pipeline-sync", daemon=True
        ).start()
    except Exception:
        with _state_lock:
            _sync_state["running"] = False
            _sync_state["last_finished_at"] = _now_utc()
            _sync_state["last_result"] = "error"
            _sync_state["last_error"] = "gagal memulai thread sync"
        _sync_lock.release()
        raise

    return {"status": "accepted"}


@app.get("/sync/status")
def sync_status() -> dict:
    """Status sync terakhir; di-poll worker sampai running=false."""
    with _state_lock:
        return dict(_sync_state)


@app.get("/prediction")
def prediction():
    """Kembalikan isi latest_prediction.json apa adanya, atau 503."""
    return _read_json_or_503(
        _PREDICTION_PATH,
        "latest_prediction.json belum ada; jalankan POST /sync terlebih dahulu.",
        "gagal membaca prediksi",
    )


@app.get("/significance")
def significance():
    """Kembalikan isi reports/significance.json apa adanya, atau 503."""
    return _read_json_or_503(
        _SIGNIFICANCE_PATH,
        "reports/significance.json belum ada; jalankan POST /sync terlebih dahulu.",
        "gagal membaca laporan signifikansi",
    )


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

    from src.models.predict import predict_news_with_existing_model

    result = predict_news_with_existing_model(
        articles,
        current_gold_price=req.current_gold_price,
        write_latest=False,
    )
    if result.get("status") == "unavailable":
        return JSONResponse(result, status_code=503)
    return JSONResponse(result)
