"""Tests untuk news_watcher: deteksi artikel baru + keputusan trigger.

Tidak menyentuh jaringan: ``fetch_feed_articles`` di-mock. Loop penuh tidak
diuji (butuh run_full_sync); yang diuji adalah logika deteksi/trigger yang
menentukan KAPAN prediksi otomatis dijalankan.
"""

from datetime import datetime, timedelta, timezone

import pytest

import src.pipeline.news_watcher as nw


def _mk(url, published):
    return {"link": url, "title": "t", "summary": "", "published": published, "publisher": ""}


def _now_utc():
    return datetime.now(timezone.utc)


@pytest.fixture
def feeds():
    return {
        "gnews_gold": "http://gold",
        "gnews_gold_prices": "http://prices",
        "cnbc_markets": "http://cnbc",
    }


def test_detect_new_returns_only_unseen_and_persists(monkeypatch, tmp_path, feeds):
    monkeypatch.chdir(tmp_path)
    state_path = str(tmp_path / "state.json")

    calls = []

    def fake_fetch(label, url, max_articles=40):
        calls.append(label)
        if label == "gnews_gold":
            return [_mk("http://a/1", _now_utc()), _mk("http://a/2", _now_utc())]
        if label == "cnbc_markets":
            return [_mk("http://a/1", _now_utc()), _mk("http://b/1", _now_utc())]
        return []

    monkeypatch.setattr(nw, "fetch_feed_articles", fake_fetch)

    # Deteksi pertama: semua yang belum ada -> "baru"
    fresh, total = nw.detect_new_articles(feeds=feeds, state_path=state_path)
    assert set(fresh) == {"http://a/1", "http://a/2", "http://b/1"}
    assert total == 3
    # dedup url: http://a/1 muncul di 2 feed, dihitung 1

    # Deteksi kedua (feed tak berubah) -> tidak ada yang baru
    fresh2, total2 = nw.detect_new_articles(feeds=feeds, state_path=state_path)
    assert fresh2 == []
    assert total2 == 3

    # Deteksi ketiga: 1 artikel benar-benar baru -> hanya itu yang "baru"
    calls.clear()

    def fake_fetch2(label, url, max_articles=40):
        if label == "gnews_gold":
            return [_mk("http://a/1", _now_utc()), _mk("http://a/3", _now_utc())]
        return []

    monkeypatch.setattr(nw, "fetch_feed_articles", fake_fetch2)
    fresh3, _ = nw.detect_new_articles(feeds=feeds, state_path=state_path)
    assert fresh3 == ["http://a/3"]


def test_detect_handles_empty_and_missing_state(monkeypatch, tmp_path, feeds):
    monkeypatch.chdir(tmp_path)
    state_path = str(tmp_path / "absent.json")  # belum ada

    monkeypatch.setattr(nw, "fetch_feed_articles", lambda *a, **k: [])
    fresh, total = nw.detect_new_articles(feeds=feeds, state_path=state_path)
    assert fresh == []
    assert total == 0
    # state tetap dibuat (agar deteksi berikutnya idempoten)
    assert nw._load_state(state_path)["seen_urls"] == []


def test_should_trigger_on_min_new():
    state = {"last_trigger_at": None}
    assert nw._should_trigger(["x", "y"], state, min_new=1, max_idle_seconds=999999) is True
    assert nw._should_trigger([], state, min_new=1, max_idle_seconds=999999) is False
    # min_new=2 -> 1 artikel baru tidak cukup
    assert nw._should_trigger(["x"], state, min_new=2, max_idle_seconds=999999) is False
    assert nw._should_trigger(["x", "y"], state, min_new=2, max_idle_seconds=999999) is True


def test_should_trigger_fallback_on_max_idle():
    recent = _now_utc().isoformat()
    old = (_now_utc() - timedelta(hours=4)).isoformat()
    # belum pernah trigger -> fallback tidak aktif (sync awal dijaga di loop,
    # siklus pertama); tanpa artikel baru -> tidak trigger
    assert nw._should_trigger([], {}, min_new=5, max_idle_seconds=10800) is False
    # trigger baru saja -> fallback tidak aktif
    assert nw._should_trigger([], {"last_trigger_at": recent}, min_new=5, max_idle_seconds=10800) is False
    # trigger 4 jam lalu, max_idle 3 jam -> fallback aktif
    assert nw._should_trigger([], {"last_trigger_at": old}, min_new=5, max_idle_seconds=10800) is True
    # timestamp rusak -> fallback aman (trigger)
    assert nw._should_trigger([], {"last_trigger_at": "bukan-date"}, min_new=5, max_idle_seconds=10800) is True


def test_detect_capped_state_does_not_blow_up(monkeypatch, tmp_path, feeds):
    monkeypatch.chdir(tmp_path)
    state_path = str(tmp_path / "cap.json")
    # simpan state dengan 25000 URL lama
    nw._write_state(state_path, {"seen_urls": [f"http://old/{i}" for i in range(25000)],
                                 "last_trigger_at": None, "sync_count": 0})

    def fake_fetch(label, url, max_articles=40):
        return [_mk("http://new/1", _now_utc())] if label == "gnews_gold" else []

    monkeypatch.setattr(nw, "fetch_feed_articles", fake_fetch)
    fresh, _ = nw.detect_new_articles(feeds=feeds, state_path=state_path)
    assert fresh == ["http://new/1"]
    stored = nw._load_state(state_path)["seen_urls"]
    assert len(stored) <= 20000
    assert "http://new/1" in stored


def test_execute_watcher_trigger_uses_fast_when_model_exists(monkeypatch):
    calls = []

    monkeypatch.setattr(nw, "_has_existing_model", lambda: True)
    monkeypatch.setattr(
        nw,
        "refresh_prediction_from_rss",
        lambda **kw: calls.append(("fast", kw)) or {"status": "success", "signal": "NEUTRAL"},
    )
    monkeypatch.setattr(
        nw,
        "run_full_sync",
        lambda **kw: calls.append(("full", kw)) or {"prediction": {"status": "success"}},
    )

    res_fast = nw.execute_watcher_trigger(fresh_count=2, min_new=1, fast_predict=True, is_idle_fallback=False)
    assert res_fast["mode"] == "fast_predict"

    res_idle = nw.execute_watcher_trigger(fresh_count=0, min_new=1, fast_predict=True, is_idle_fallback=True)
    assert res_idle["mode"] == "full_sync"

    res_nofast = nw.execute_watcher_trigger(fresh_count=2, min_new=1, fast_predict=False, is_idle_fallback=False)
    assert res_nofast["mode"] == "full_sync"
    assert [c[0] for c in calls] == ["fast", "full", "full"]
