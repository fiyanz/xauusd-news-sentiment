"""Prediksi otomatis saat ada berita baru (news-driven trigger).

Masalah yang dipecahkan:
    ``run_full_sync`` (GDELT rate-limited + retrain CV + embedding) butuh
    ~10-20 menit. Dijalankan tanpa jeda akan habis untuk rate limit GDELT,
    dan dijalankan tiap 5 menit kebanyakan sia-sia karena RSS 14-hari nyaris
    tak berubah. Justru momen yang penting untuk memprediksi adalah saat ada
    berita BARU masuk.

Pendekatan:
    Loop polling ringan: ambil RSS gold-specific (``gnews_gold``,
    ``gnews_gold_prices``) + feed utama (cnbc_markets). Berita adalah headline
    yang belum pernah terlihat (dedup persisten ke state file, bukan dari
    korpus 14-hari yang bisa kosong/stale). Saat ada ``new_count`` >=
    ``min_new`` artikel baru (atau jeda melebihi ``max_idle``), jalankan
    ``run_full_sync`` sekali — penuh (GDELT + retrain + predict) supaya
    hasil konsisten dengan pipeline biasa. State file membuat deteksi
    idempoten antar-restart: restart tidak memicu sync palsu.

Invariant dipertahankan:
    - Tidak karang data: tak ada artikel yang "dibuat" demi memicu sync;
      kalau semua feed gagal, tidak ada trigger, loop hanya mencatat.
    - Single writer: prediksi tetap ditulis oleh ``run_full_sync`` saja.
    - Point-in-time: deteksi hanya membandingkan URL; tidak menyentuh label.
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time
import traceback
from datetime import datetime, timezone
from pathlib import Path

_repo_service_dir = Path(__file__).resolve().parents[2]
if str(_repo_service_dir) not in sys.path:
    sys.path.insert(0, str(_repo_service_dir))

from src.acquire.calendar import (  # noqa: E402
    enrich_economic_calendar,
    has_pending_released_event,
    write_calendar_provenance,
)
from src.acquire.news import DEFAULT_RSS_FEEDS, fetch_feed_articles, load_config  # noqa: E402
from src.models.dl_event_forecaster import refresh_event_forecasts_from_config  # noqa: E402
from src.pipeline.sync import run_full_sync  # noqa: E402

CALENDAR_POST_RELEASE_COOLDOWN_S = 900  # 15 menit cooldown bila rilis BLS/FRED belum keluar
_last_calendar_refresh_monotonic = 0.0


def _maybe_refresh_calendar_after_release(
    cfg: dict,
    sync_lock: threading.Lock | None = None,
) -> None:
    """Refresh ringan kalender ekonomi bila ada rilis HIGH-impact lampau yang belum terisi."""
    global _last_calendar_refresh_monotonic
    data_cfg = cfg.get("data", {})
    cal_complete = data_cfg.get(
        "calendar_file_complete",
        "data/raw/calendar/economic_calendar_enriched.csv",
    )
    cal_raw = data_cfg.get("calendar_file_raw") or cal_complete
    if not has_pending_released_event(cal_complete):
        return
    now_mono = time.monotonic()
    if (
        _last_calendar_refresh_monotonic > 0
        and now_mono - _last_calendar_refresh_monotonic < CALENDAR_POST_RELEASE_COOLDOWN_S
    ):
        return
    acquired = True if sync_lock is None else sync_lock.acquire(blocking=False)
    if not acquired:
        return
    try:
        _last_calendar_refresh_monotonic = now_mono
        print("[CalendarWatcher] Event HIGH-impact sudah rilis & actual masih kosong — refresh BLS/FRED...")
        enrich_economic_calendar(cal_raw, cal_complete, force_refresh=True)
        write_calendar_provenance(cal_complete)
        try:
            from src.models.dl_event_forecaster import refresh_event_forecasts_from_config

            refresh_event_forecasts_from_config(fast=True, cfg=cfg)
            print("[CalendarWatcher] Cascade re-forecast cepat via checkpoint diperbarui pasca-rilis.")
        except Exception as exc:  # noqa: BLE001
            print(f"[CalendarWatcher] Cascade re-forecast gagal: {exc}")
    except Exception as exc:  # noqa: BLE001 - jangan hentikan watcher loop
        print(f"[CalendarWatcher] Gagal refresh kalender pasca-rilis: {exc}")
    finally:
        if sync_lock is not None:
            sync_lock.release()

STATE_PATH = "data/processed/news_watcher_state.json"
STATUS_PATH = "data/processed/news_watcher_status.json"
MODEL_BUNDLE_PATH = "models/champion_fair_model.joblib"
FEATURES_PARQUET_PATH = "data/processed/bucketed_features.parquet"

# Feed yang dipakai untuk DETEKSI saja (ringan, cepat). GDELT/API tidak
# dipakai di sini karena rate-limit; sync penuh tetap menjalankannya.
DETECT_FEED_KEYS = ("gnews_gold", "gnews_gold_prices", "cnbc_markets")
DETECT_MAX_PER_FEED = 40


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _load_state(path: str) -> dict:
    try:
        with open(path, "r") as f:
            s = json.load(f)
            if isinstance(s, dict) and isinstance(s.get("seen_urls"), list):
                return s
    except (OSError, json.JSONDecodeError):
        pass
    return {"seen_urls": [], "last_check_at": None, "last_trigger_at": None, "sync_count": 0}


def _write_state(path: str, state: dict) -> None:
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w") as f:
        json.dump(state, f, indent=2)


def _write_status(payload: dict) -> None:
    try:
        Path(STATUS_PATH).parent.mkdir(parents=True, exist_ok=True)
        with open(STATUS_PATH, "w") as f:
            json.dump(payload, f, indent=2, default=str)
    except OSError:
        pass


def _max_idle_ok(last_trigger_at: str | None, max_idle_seconds: int) -> bool:
    """Fallback: sudah terlalu lama sejak trigger terakhir -> jalankan sync.

    ``None`` (belum pernah trigger) => False; sync awal dilakukan eksplisit
    di loop, bukan lewat fallback ini. Timestamp rusak => aman (True).
    """
    if not last_trigger_at:
        return False
    try:
        last = datetime.fromisoformat(last_trigger_at)
        age = (datetime.now(timezone.utc) - last).total_seconds()
    except ValueError:
        return True
    return age >= max_idle_seconds


def detect_new_articles(
    feeds: dict[str, str] | None = None,
    state_path: str = STATE_PATH,
    max_per_feed: int = DETECT_MAX_PER_FEED,
) -> tuple[list[str], int]:
    """Fetch feed deteksi, kembalikan (daftar URL baru, jumlah artikel total).

    Update ``state`` dengan URL yang kini diketahui (persisten), sehingga
    pemanggil berikutnya hanya melihat yang benar-benar baru. Tidak memicu
    apa pun di sini — keputusan trigger di loop.
    """
    all_feeds = feeds or DEFAULT_RSS_FEEDS
    feeds = {k: all_feeds[k] for k in DETECT_FEED_KEYS if k in all_feeds}
    state = _load_state(state_path)
    seen_list: list[str] = list(state.get("seen_urls") or [])
    seen_set = set(seen_list)

    urls: list[str] = []
    for label, url in feeds.items():
        for item in fetch_feed_articles(label, url, max_articles=max_per_feed):
            if item.get("link"):
                urls.append(item["link"])

    # Urutan pertama-kali-dilihat; URL baru di-append ke ekor agar cap di bawah
    # (yang menjaga ekor) tidak membuang URL terkini.
    fresh: list[str] = []
    for u in dict.fromkeys(urls):
        if u not in seen_set:
            fresh.append(u)
            seen_set.add(u)
            seen_list.append(u)
    if len(seen_list) > 20000:
        seen_list = seen_list[-20000:]

    state.update(
        seen_urls=seen_list,
        last_check_at=_now(),
        sync_count=state.get("sync_count", 0),
    )
    _write_state(state_path, state)
    return fresh, len(dict.fromkeys(urls))


def _should_trigger(fresh: list[str], state: dict, min_new: int, max_idle_seconds: int) -> bool:
    if len(fresh) >= min_new:
        return True
    return _max_idle_ok(state.get("last_trigger_at"), max_idle_seconds)


def _has_existing_model(
    macro_ckpt_path: str = "models/dl_macro_forecaster.pt",
    xau_ckpt_path: str = "models/dl_xau_response.pt",
) -> bool:
    return os.path.exists(macro_ckpt_path) and os.path.exists(xau_ckpt_path)


def execute_watcher_trigger(
    *,
    fresh_count: int,
    min_new: int,
    fast_predict: bool = True,
    is_idle_fallback: bool = False,
    write_prediction: bool = True,
    feeds: dict[str, str] | None = None,
) -> dict:
    """Jalankan inferensi cepat checkpoint Event Forecaster atau full sync saat idle."""
    use_fast = fast_predict and not is_idle_fallback and _has_existing_model()
    if use_fast:
        ef = refresh_event_forecasts_from_config(fast=True)
        return {
            "mode": "fast_predict",
            "event_forecasts": ef,
            "prediction": {"status": (ef or {}).get("status", "ok")},
        }
    result = run_full_sync(write_prediction=write_prediction)
    ef = (result or {}).get("event_forecasts") or {}
    return {
        "mode": "full_sync",
        "event_forecasts": ef,
        "prediction": (result or {}).get("prediction") or {"status": ef.get("status", "ok")},
    }


def run_news_watcher_loop(
    poll_seconds: int = 900,
    min_new: int = 1,
    max_idle_seconds: int = 10800,
    max_cycles: int | None = None,
    write_prediction: bool = True,
    fast_predict: bool = True,
    sync_lock: threading.Lock | None = None,
    stop_event: threading.Event | None = None,
) -> None:
    """Loop: deteksi berita baru -> prediksi cepat (model ada) atau sync penuh.

    ``poll_seconds`` jeda antar deteksi (default 15 menit).
    ``min_new`` artikel baru untuk memicu trigger (default 1).
    ``max_idle_seconds`` fallback: sync penuh bila jeda trigger terlalu lama
    (default 3 jam) sehingga model & fitur makro tidak basi.
    ``fast_predict`` True: artikel baru memicu inferensi cepat (<10s) dengan
    ``champion_fair_model.joblib``; False: selalu ``run_full_sync``.
    """
    print("=" * 60)
    print(
        f"[NewsWatcher] Mulai. poll={poll_seconds}s min_new={min_new} "
        f"max_idle={max_idle_seconds}s fast_predict={fast_predict}"
    )
    print("=" * 60)

    cfg = load_config()  # memvalidasi config terbaca; feed dari default module
    feeds = cfg.get("news", {}).get("rss_feeds", DEFAULT_RSS_FEEDS)

    cycle = 0
    while (max_cycles is None or cycle < max_cycles) and not (stop_event and stop_event.is_set()):
        cycle += 1
        _maybe_refresh_calendar_after_release(cfg, sync_lock=sync_lock)
        started = _now()
        _write_status({"status": "polling", "cycle": cycle, "started_at": started})
        try:
            fresh, total = detect_new_articles(feeds=feeds)
        except Exception as exc:  # noqa: BLE001 - feed gagal != matikan loop
            print(f"[NewsWatcher] deteksi gagal (siklus {cycle}): {type(exc).__name__}: {exc}")
            _write_status({"status": "poll_error", "cycle": cycle, "error": str(exc)})
            if max_cycles is not None and cycle >= max_cycles:
                break
            if stop_event:
                stop_event.wait(poll_seconds)
            else:
                time.sleep(poll_seconds)
            continue

        state = _load_state(STATE_PATH)
        idle_due = _max_idle_ok(state.get("last_trigger_at"), max_idle_seconds)
        trigger = _should_trigger(fresh, state, min_new, max_idle_seconds)
        if cycle == 1:
            # Siklus pertama selalu jalan: pastikan latest_prediction.json segar.
            trigger = True
            reason = "siklus awal (baseline prediksi)"
        else:
            reason = (
                f"{len(fresh)} artikel baru (min {min_new})"
                if len(fresh) >= min_new
                else "jeda melebihi max_idle (fallback)"
            )
        print(
            f"[NewsWatcher] siklus {cycle}: {total} artikel di feed, "
            f"{len(fresh)} baru -> {'TRIGGER' if trigger else 'tunggu'} ({reason})"
        )

        if trigger:
            acquired = True if sync_lock is None else sync_lock.acquire(blocking=False)
            if not acquired:
                print("[NewsWatcher] Sync lain sedang berjalan — siklus ini dilewati.")
                _write_status({"status": "skipped_busy", "cycle": cycle, "finished_at": _now()})
            else:
                try:
                    outcome = execute_watcher_trigger(
                        fresh_count=len(fresh),
                        min_new=min_new,
                        fast_predict=fast_predict,
                        is_idle_fallback=idle_due and len(fresh) < min_new and cycle > 1,
                        write_prediction=write_prediction,
                        feeds=feeds,
                    )
                    pred = outcome.get("prediction") or {}
                    mode = outcome.get("mode")
                    state = _load_state(STATE_PATH)
                    state["last_trigger_at"] = _now()
                    state["sync_count"] = state.get("sync_count", 0) + 1
                    _write_state(STATE_PATH, state)
                    _write_status({
                        "status": "ok",
                        "mode": mode,
                        "cycle": cycle,
                        "trigger_reason": reason,
                        "new_articles": len(fresh),
                        "finished_at": _now(),
                        "prediction_status": pred.get("status"),
                        "signal": pred.get("signal"),
                        "predicted_target_price": pred.get("predicted_target_price"),
                    })
                    print(f"[NewsWatcher] {mode} selesai: {pred.get('status')}")
                except Exception as exc:  # noqa: BLE001 - catat, jangan matikan loop
                    traceback.print_exc()
                    _write_status({"status": "sync_error", "cycle": cycle, "error": str(exc)})
                finally:
                    if sync_lock is not None:
                        sync_lock.release()
        else:
            _write_status({
                "status": "idle",
                "cycle": cycle,
                "new_articles": len(fresh),
                "finished_at": _now(),
            })

        if max_cycles is not None and cycle >= max_cycles:
            break
        print(f"[NewsWatcher] tidur {poll_seconds}s...")
        try:
            if stop_event:
                stop_event.wait(poll_seconds)
            else:
                time.sleep(poll_seconds)
        except KeyboardInterrupt:
            print("\n[NewsWatcher] Dihentikan (Ctrl+C).")
            _write_status({"status": "stopped", "cycle": cycle, "stopped_at": _now()})
            break


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="Prediksi otomatis saat ada berita baru")
    parser.add_argument("--poll", type=int, default=900, help="jeda deteksi (detik), default 900 (15 menit)")
    parser.add_argument("--min-new", type=int, default=1, help="artikel baru untuk memicu sync, default 1")
    parser.add_argument("--max-idle", type=int, default=10800, help="fallback sync paksa (detik), default 10800 (3 jam)")
    parser.add_argument("--max-cycles", type=int, default=None, help="batas siklus (debug)")
    parser.add_argument(
        "--no-fast",
        action="store_true",
        help="selalu jalankan run_full_sync penuh alih-alih fast inference saat ada berita baru",
    )
    args = parser.parse_args()

    run_news_watcher_loop(
        poll_seconds=args.poll,
        min_new=args.min_new,
        max_idle_seconds=args.max_idle,
        max_cycles=args.max_cycles,
        fast_predict=not args.no_fast,
    )
