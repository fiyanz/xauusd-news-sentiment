"""PostgreSQL (TiDB Cloud PG) adapter untuk pipeline sentiment-analysis.

Menjadikan PostgreSQL (Relational + JSONB) sebagai Single Source of Truth untuk
seluruh data operasional & histori pipeline:
- Kalender ekonomi & audit revisi (`event_types`, `economic_releases`, `economic_release_revisions`)
- Seri makro harian & bulanan (`macro_daily_observations`, `macro_monthly_indicators`)
- Berita live (`news_articles`)
- Riwayat inferensi & arsip evaluasi model (`event_forecast_runs`, `event_forecast_archive`, `model_evaluations`)
- Provenance & log eksekusi pipeline (`pipeline_runs`)

Ketahanan produksi:
- Batch insert/upsert dibatasi <= 150 baris (batas stabilitas gateway TiDB Cloud).
- Retry 1x otomatis pada koneksi yang terputus.
- Seluruh operasi DB aman dilewati saat `DISABLE_DB_SYNC=1`, saat test pytest
  offline (`PYTEST_CURRENT_TEST` aktif), atau bila `DATABASE_URL` kosong.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import threading
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterator
from urllib.parse import urlparse

import pandas as pd

try:
    import psycopg
    from psycopg.types.json import Jsonb
except ImportError:  # pragma: no cover - fallback saat environment belum uv sync
    psycopg = None  # type: ignore[assignment]
    Jsonb = None  # type: ignore[assignment]

BATCH_SIZE = 150

CANONICAL_EVENT_TYPES: dict[str, tuple[str, str, float]] = {
    "NFP": ("Non-Farm Employment Change (NFP)", "HIGH", 0.055),
    "CPI": ("CPI m/m & y/y", "HIGH", 0.2),
    "PCE": ("Core PCE Price Index", "HIGH", 0.15),
    "PPI": ("PPI Final Demand m/m", "HIGH", 0.25),
    "FOMC": ("FOMC Statement & Rate Decision", "HIGH", 0.25),
    "GDP": ("US Real GDP q/q (Annualized)", "HIGH", 0.5),
    "RETAIL": ("US Retail Sales m/m", "HIGH", 0.4),
    "UNEMPLOYMENT": ("US Unemployment Rate", "HIGH", 0.1),
    "WAGES": ("Average Hourly Earnings m/m", "HIGH", 0.1),
    "PMI": ("ISM Manufacturing PMI", "HIGH", 1.5),
}

CANONICAL_PRIMARY_NAMES: dict[str, str] = {
    code: meta[0].strip().lower() for code, meta in CANONICAL_EVENT_TYPES.items()
}

DAILY_SERIES_PREFIXES: tuple[str, ...] = ("us10y", "us2y", "dxy", "oil", "zq")


def _load_env_file_if_needed() -> None:
    if os.environ.get("DATABASE_URL"):
        return
    repo_root = Path(__file__).resolve().parents[3]
    for candidate in (repo_root / ".env", Path.cwd() / ".env"):
        if not candidate.exists():
            continue
        try:
            for raw_line in candidate.read_text(encoding="utf-8").splitlines():
                line = raw_line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                key = k.strip()
                val = v.strip().strip('"').strip("'")
                if key and os.environ.get(key) is None:
                    os.environ[key] = val
            return
        except OSError:
            continue


def get_db_url() -> str:
    _load_env_file_if_needed()
    return (os.environ.get("DATABASE_URL") or "").strip()


def _is_truthy(val: str | None) -> bool:
    return (val or "").strip().lower() in ("1", "true", "yes", "on")


def is_db_configured() -> bool:
    if psycopg is None:
        return False
    if _is_truthy(os.environ.get("DISABLE_DB_SYNC")):
        return False
    if os.environ.get("PYTEST_CURRENT_TEST") and not _is_truthy(
        os.environ.get("ENABLE_DB_IN_TESTS")
    ):
        return False
    return bool(get_db_url())


_thread_conn_local = threading.local()


def _close_cached_conn() -> None:
    conn = getattr(_thread_conn_local, "conn", None)
    _thread_conn_local.conn = None
    _thread_conn_local.url = None
    if conn is not None:
        try:
            conn.close()
        except Exception:  # noqa: BLE001
            pass


@contextmanager
def get_conn() -> Iterator["psycopg.Connection[Any]"]:
    url = get_db_url()
    if not url or psycopg is None:
        raise RuntimeError("PostgreSQL DATABASE_URL tidak tersedia atau psycopg belum terpasang.")

    cache_allowed = not os.environ.get("PYTEST_CURRENT_TEST")
    conn = getattr(_thread_conn_local, "conn", None) if cache_allowed else None
    cached_url = getattr(_thread_conn_local, "url", None) if cache_allowed else None
    if conn is not None and (cached_url != url or conn.closed):
        _close_cached_conn()
        conn = None

    if conn is None:
        conn = psycopg.connect(url, autocommit=False, connect_timeout=10)
        if cache_allowed:
            _thread_conn_local.conn = conn
            _thread_conn_local.url = url

    try:
        yield conn
        conn.commit()
    except Exception:
        try:
            if not conn.closed:
                conn.rollback()
        except Exception:  # noqa: BLE001
            pass
        if cache_allowed:
            _close_cached_conn()
        else:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass
        raise
    else:
        if not cache_allowed:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass


def _run_with_retry(fn):
    try:
        with get_conn() as conn:
            return fn(conn)
    except Exception:
        time.sleep(0.15)
        with get_conn() as conn:
            return fn(conn)


def _execute_multi_values(
    conn: "psycopg.Connection[Any]",
    prefix_sql: str,
    n_cols: int,
    suffix_sql: str,
    rows: list[tuple[Any, ...]],
    batch_size: int = BATCH_SIZE,
    commit_each_batch: bool = False,
) -> int:
    """Eksekusi batch multi-row `INSERT ... VALUES (...), (...) ...` untuk efisiensi WAN."""
    if not rows:
        return 0
    row_placeholder = "(" + ",".join(["%s"] * n_cols) + ")"
    total = 0
    with conn.cursor() as cur:
        for start in range(0, len(rows), batch_size):
            batch = rows[start : start + batch_size]
            values_sql = ",".join([row_placeholder] * len(batch))
            flat_params = [val for row in batch for val in row]
            sql = f"{prefix_sql} VALUES {values_sql}"
            if suffix_sql:
                sql = f"{sql} {suffix_sql}"
            cur.execute(sql, flat_params)
            if commit_each_batch:
                conn.commit()
            total += len(batch)
    return total


def _clean_float(val: Any) -> float | None:
    if val is None or isinstance(val, bool):
        return None
    try:
        f = float(val)
        return f if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


def _clean_str(val: Any) -> str | None:
    if val is None:
        return None
    if isinstance(val, float) and not math.isfinite(val):
        return None
    s = str(val).strip()
    if not s or s.lower() == "nan" or s.lower() == "none":
        return None
    return s


def _clean_bool(val: Any) -> bool:
    if val is None or isinstance(val, bool):
        return bool(val) if val is not None else False
    if isinstance(val, float) and not math.isfinite(val):
        return False
    if isinstance(val, (int, float)):
        return bool(int(val))
    return str(val).strip().lower() in ("1", "true", "yes", "on")


def _sanitize_http_url(val: Any) -> str | None:
    """Izinkan hanya URL HTTP/HTTPS valid dengan host; tolak skema berbahaya (javascript:, data:, dll.)."""
    cleaned = _clean_str(val)
    if not cleaned:
        return None
    try:
        parsed = urlparse(cleaned)
    except ValueError:
        return None
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        return None
    return cleaned


def _parse_ts(val: Any) -> datetime | None:
    s = _clean_str(val)
    if not s:
        return None
    try:
        ts = pd.to_datetime(s, utc=True)
        if pd.isna(ts):
            return None
        return ts.to_pydatetime()
    except Exception:
        return None


def classify_event_code(event_name: str) -> str:
    """Klasifikasi kanonik kode event makro (selaras calendar-repository.ts)."""
    name = (event_name or "").upper()
    if "NON-FARM" in name or "NONFARM" in name or "NFP" in name:
        return "NFP"
    if "CORE CPI" in name or "CPI" in name:
        return "CPI"
    if "CORE PCE" in name or "PCE" in name:
        return "PCE"
    if "PPI" in name or "PRODUCER PRICE" in name:
        return "PPI"
    if "FOMC" in name or "FEDERAL FUNDS" in name or "RATE DECISION" in name:
        return "FOMC"
    if "GROSS DOMESTIC" in name or "GDP" in name:
        return "GDP"
    if "RETAIL SALES" in name:
        return "RETAIL"
    if "HOURLY EARNINGS" in name or "WAGE" in name:
        return "WAGES"
    if "UNEMPLOYMENT" in name:
        return "UNEMPLOYMENT"
    if "PMI" in name:
        return "PMI"
    return "NEWS"


def make_release_id(event_code: str, event_name: str, release_date_utc: int) -> str:
    """Bangun ID deterministik tanpa menabrak 87 baris `rel-{CODE}-{ts}` eksisting."""
    code = (event_code or classify_event_code(event_name)).upper()
    norm_name = (event_name or "").strip().lower()
    if CANONICAL_PRIMARY_NAMES.get(code) == norm_name:
        return f"rel-{code}-{release_date_utc}"
    suffix = hashlib.sha1(norm_name.encode("utf-8")).hexdigest()[:8]
    return f"rel-{code}-{release_date_utc}-{suffix}"


# ---------------------------------------------------------------------------
# Pure DataFrame <-> normalized row helpers (testable offline)
# ---------------------------------------------------------------------------


def _extract_series_observation(
    rec: pd.Series,
    obs_date: str,
    prefix: str,
    row_sim: bool,
    macro_status: str,
) -> dict[str, Any] | None:
    """Ekstrak satu observasi seri makro harian (skip jika seluruh nilai NaN)."""
    raw_close = _clean_float(rec.get(f"{prefix}_raw_close"))
    close = _clean_float(rec.get(f"{prefix}_close"))
    delta_1d = _clean_float(rec.get(f"{prefix}_delta_1d"))
    if delta_1d is None:
        delta_1d = _clean_float(rec.get(f"macro_{prefix}_delta1d"))
    delta_5d = _clean_float(rec.get(f"{prefix}_delta_5d"))
    if delta_5d is None:
        delta_5d = _clean_float(rec.get(f"macro_{prefix}_delta5d"))
    lag_1d = _clean_float(rec.get(f"macro_{prefix}_lag1d"))
    if all(v is None for v in (raw_close, close, delta_1d, delta_5d, lag_1d)):
        return None
    series_sim = bool(int(_clean_float(rec.get(f"{prefix}_is_simulated")) or 0))
    return {
        "obs_date": obs_date,
        "series_code": prefix,
        "raw_close": raw_close,
        "close": close,
        "delta_1d": delta_1d,
        "delta_5d": delta_5d,
        "lag_1d": lag_1d,
        "is_simulated": series_sim or row_sim,
        "source": f"macro_pipeline:{macro_status}",
    }


def melt_macro_daily_df(df: pd.DataFrame) -> list[dict[str, Any]]:
    """Normalisasi DataFrame macro_context menjadi baris `(obs_date, series_code)`.

    Baris yang seluruh angka metriknya NaN/None dilewati ketat agar kegagalan
    download satu seri tidak pernah menimpa nilai historis valid di PostgreSQL.
    """
    if df is None or df.empty or "date" not in df.columns:
        return []

    rows: list[dict[str, Any]] = []
    for _, rec in df.iterrows():
        raw_date = _clean_str(rec.get("date"))
        if not raw_date:
            continue
        obs_date = raw_date[:10]
        row_sim = bool(int(_clean_float(rec.get("is_simulated")) or 0))
        macro_status = _clean_str(rec.get("macro_status")) or "ok"

        for prefix in DAILY_SERIES_PREFIXES:
            obs = _extract_series_observation(rec, obs_date, prefix, row_sim, macro_status)
            if obs is not None:
                rows.append(obs)

        ff_rate = _clean_float(rec.get("fedfunds_implied_rate"))
        ff_delta5d = _clean_float(rec.get("fedfunds_implied_rate_delta_5d"))
        if ff_rate is not None or ff_delta5d is not None:
            zq_sim = bool(int(_clean_float(rec.get("zq_is_simulated")) or 0))
            rows.append(
                {
                    "obs_date": obs_date,
                    "series_code": "fedfunds_implied_rate",
                    "raw_close": ff_rate,
                    "close": ff_rate,
                    "delta_1d": None,
                    "delta_5d": ff_delta5d,
                    "lag_1d": ff_rate,
                    "is_simulated": zq_sim or row_sim,
                    "source": f"derived_zq:{macro_status}",
                }
            )

        yc = _clean_float(rec.get("yield_curve_2s10s"))
        if yc is not None:
            rows.append(
                {
                    "obs_date": obs_date,
                    "series_code": "yield_curve_2s10s",
                    "raw_close": yc,
                    "close": yc,
                    "delta_1d": None,
                    "delta_5d": None,
                    "lag_1d": yc,
                    "is_simulated": row_sim,
                    "source": f"derived_2s10s:{macro_status}",
                }
            )
    return rows


def pivot_macro_daily_rows(rows: list[dict[str, Any]]) -> pd.DataFrame:
    """Bangun kembali format DataFrame `macro_context` dari baris DB."""
    if not rows:
        return pd.DataFrame()
    by_date: dict[str, dict[str, Any]] = {}
    for row in rows:
        obs_date = str(row["obs_date"])[:10]
        slot = by_date.setdefault(
            obs_date,
            {"date": f"{obs_date} 00:00:00+00:00", "is_simulated": 0, "macro_status": "ok"},
        )
        code = str(row["series_code"])
        sim_int = 1 if row.get("is_simulated") else 0
        if sim_int:
            slot["is_simulated"] = 1
        if code in DAILY_SERIES_PREFIXES:
            slot[f"{code}_raw_close"] = row.get("raw_close")
            slot[f"{code}_is_simulated"] = sim_int
            slot[f"{code}_close"] = row.get("close")
            slot[f"{code}_delta_1d"] = row.get("delta_1d")
            slot[f"{code}_delta_5d"] = row.get("delta_5d")
            slot[f"macro_{code}_lag1d"] = row.get("lag_1d")
            slot[f"macro_{code}_delta1d"] = row.get("delta_1d")
            slot[f"macro_{code}_delta5d"] = row.get("delta_5d")
        elif code == "fedfunds_implied_rate":
            slot["fedfunds_implied_rate"] = row.get("close")
            slot["fedfunds_implied_rate_delta_5d"] = row.get("delta_5d")
        elif code == "yield_curve_2s10s":
            slot["yield_curve_2s10s"] = row.get("close")

    ordered = [by_date[d] for d in sorted(by_date.keys())]
    return pd.DataFrame(ordered)


def filter_mutable_archive_rows(
    rows: list[dict[str, Any]],
    locked_record_ids: set[str],
) -> list[dict[str, Any]]:
    """Buang record_id `live_pre_release` yang sudah ter-grade di DB (immutable)."""
    if not locked_record_ids:
        return list(rows)
    return [r for r in rows if str(r.get("record_id") or "") not in locked_record_ids]


# ---------------------------------------------------------------------------
# PostgreSQL read / write adapters
# ---------------------------------------------------------------------------


def _prepare_calendar_records(
    df: pd.DataFrame,
    now_sec: int,
) -> tuple[list[tuple[Any, ...]], list[dict[str, Any]]]:
    """Bangun tuple `event_types` unik & list `economic_releases` ter-dedupe (offline/pure)."""
    if df is None or df.empty:
        return [], []

    deduped_releases: dict[str, dict[str, Any]] = {}
    event_types_map: dict[str, tuple[str, str, str, str, str, float, int]] = {}

    for _, rec in df.iterrows():
        dt = _parse_ts(rec.get("timestamp_utc"))
        event_name = _clean_str(rec.get("event_name"))
        if dt is None or not event_name:
            continue
        ts_sec = int(dt.timestamp())
        code = classify_event_code(event_name)
        evt_id = f"evt-{code}"
        rel_id = make_release_id(code, event_name, ts_sec)

        currency = _clean_str(rec.get("currency")) or "USD"
        impact = (_clean_str(rec.get("impact")) or "HIGH").upper()
        std_dev = _clean_float(rec.get("historical_std_dev"))
        if code not in event_types_map:
            meta = CANONICAL_EVENT_TYPES.get(code)
            canonical_name = meta[0] if meta else event_name
            canonical_std = std_dev if std_dev is not None else (meta[2] if meta else 0.2)
            event_types_map[code] = (
                evt_id,
                code,
                canonical_name,
                currency,
                impact,
                float(canonical_std),
                now_sec,
            )

        deduped_releases[rel_id] = {
            "id": rel_id,
            "event_type_id": evt_id,
            "release_date_utc": ts_sec,
            "actual": _clean_float(rec.get("actual")),
            "forecast": _clean_float(rec.get("forecast")),
            "previous": _clean_float(rec.get("previous")),
            "surprise_val": _clean_float(rec.get("surprise_val")),
            "z_score": _clean_float(rec.get("z_score")),
            "event_name": event_name,
            "currency": currency,
            "impact": impact,
            "historical_std_dev": std_dev,
            "source": _clean_str(rec.get("source")),
            "forecast_source": _clean_str(rec.get("forecast_source")),
            "surprise_method": _clean_str(rec.get("surprise_method")),
            "is_simulated": _clean_bool(rec.get("is_simulated")),
        }

    return list(event_types_map.values()), list(deduped_releases.values())


def _detect_calendar_revisions(
    conn: "psycopg.Connection[Any]",
    deduped_rows: list[dict[str, Any]],
) -> list[tuple[Any, ...]]:
    """Bandingkan rilis baru vs state DB untuk mencatat perubahan `actual` / `forecast`."""
    existing_by_id: dict[str, tuple[float | None, float | None]] = {}
    ids = [r["id"] for r in deduped_rows]
    with conn.cursor() as cur:
        for start in range(0, len(ids), BATCH_SIZE):
            cur.execute(
                "SELECT id, actual, forecast FROM economic_releases WHERE id = ANY(%s)",
                (ids[start : start + BATCH_SIZE],),
            )
            for row in cur.fetchall():
                existing_by_id[str(row[0])] = (_clean_float(row[1]), _clean_float(row[2]))

    revisions: list[tuple[Any, ...]] = []
    for r in deduped_rows:
        prev_state = existing_by_id.get(r["id"])
        if prev_state is None:
            continue
        old_act, old_fc = prev_state
        act_changed = r["actual"] is not None and (old_act is None or abs(old_act - r["actual"]) > 1e-6)
        fc_changed = r["forecast"] is not None and (old_fc is None or abs(old_fc - r["forecast"]) > 1e-6)
        if act_changed or fc_changed:
            revisions.append(
                (
                    f"rev-{uuid.uuid4()}",
                    r["id"],
                    r["actual"],
                    r["forecast"],
                    r["previous"],
                    r["source"],
                    r["forecast_source"],
                )
            )
    return revisions


def upsert_economic_calendar_df(df: pd.DataFrame) -> dict[str, int]:
    """Upsert `event_types` + `economic_releases` + catat revisi `economic_release_revisions`."""
    if not is_db_configured() or df is None or df.empty:
        return {"event_types": 0, "releases": 0, "revisions": 0}

    event_type_tuples, deduped_rows = _prepare_calendar_records(df, int(time.time()))
    if not deduped_rows:
        return {"event_types": 0, "releases": 0, "revisions": 0}

    rel_tuples = [
        (
            r["id"],
            r["event_type_id"],
            r["release_date_utc"],
            r["actual"],
            r["forecast"],
            r["previous"],
            r["surprise_val"],
            r["z_score"],
            r["event_name"],
            r["currency"],
            r["impact"],
            r["historical_std_dev"],
            r["source"],
            r["forecast_source"],
            r["surprise_method"],
            r["is_simulated"],
        )
        for r in deduped_rows
    ]

    def _op(conn: "psycopg.Connection[Any]") -> dict[str, int]:
        et_count = _execute_multi_values(
            conn,
            "INSERT INTO event_types (id, code, name, country, impact, historical_std_dev, created_at)",
            7,
            "ON CONFLICT (id) DO NOTHING",
            event_type_tuples,
            batch_size=50,
        )
        revisions = _detect_calendar_revisions(conn, deduped_rows)
        rel_count = _execute_multi_values(
            conn,
            """
            INSERT INTO economic_releases (
                id, event_type_id, release_date_utc, actual, forecast, previous,
                surprise_val, z_score, event_name, currency, impact,
                historical_std_dev, source, forecast_source, surprise_method,
                is_simulated
            )
            """.strip(),
            16,
            """
            ON CONFLICT (id) DO UPDATE SET
                actual = COALESCE(EXCLUDED.actual, economic_releases.actual),
                forecast = COALESCE(EXCLUDED.forecast, economic_releases.forecast),
                previous = COALESCE(EXCLUDED.previous, economic_releases.previous),
                surprise_val = COALESCE(EXCLUDED.surprise_val, economic_releases.surprise_val),
                z_score = COALESCE(EXCLUDED.z_score, economic_releases.z_score),
                event_name = COALESCE(EXCLUDED.event_name, economic_releases.event_name),
                currency = EXCLUDED.currency,
                impact = EXCLUDED.impact,
                historical_std_dev = COALESCE(EXCLUDED.historical_std_dev, economic_releases.historical_std_dev),
                source = CASE
                    WHEN EXCLUDED.source = 'simulated' AND economic_releases.is_simulated = FALSE
                    THEN economic_releases.source
                    ELSE COALESCE(EXCLUDED.source, economic_releases.source)
                END,
                forecast_source = COALESCE(EXCLUDED.forecast_source, economic_releases.forecast_source),
                surprise_method = COALESCE(EXCLUDED.surprise_method, economic_releases.surprise_method),
                is_simulated = CASE
                    WHEN EXCLUDED.is_simulated = TRUE AND economic_releases.is_simulated = FALSE
                    THEN FALSE
                    ELSE EXCLUDED.is_simulated
                END,
                updated_at = NOW()
            """.strip(),
            rel_tuples,
        )
        # Bersihkan baris FOMC Statement & Rate Decision yatim pada tahun jadwal resmi (mis. 2026-11-18/19)
        fomc_sync_rows = [
            r
            for r in deduped_rows
            if r["event_type_id"] == "evt-FOMC"
            and r["event_name"] == "FOMC Statement & Rate Decision"
        ]
        if len(fomc_sync_rows) >= 8:
            valid_fomc_ids = [r["id"] for r in fomc_sync_rows]
            min_fomc_ts = min(r["release_date_utc"] for r in fomc_sync_rows)
            max_fomc_ts = max(r["release_date_utc"] for r in fomc_sync_rows)
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT id FROM economic_releases
                    WHERE event_type_id = 'evt-FOMC'
                      AND event_name = 'FOMC Statement & Rate Decision'
                      AND release_date_utc BETWEEN %s AND %s
                      AND id <> ALL(%s)
                    """,
                    (min_fomc_ts, max_fomc_ts, valid_fomc_ids),
                )
                orphan_ids = [str(row[0]) for row in cur.fetchall()]
                if orphan_ids:
                    cur.execute("DELETE FROM event_reactions WHERE release_id = ANY(%s)", (orphan_ids,))
                    cur.execute("DELETE FROM economic_releases WHERE id = ANY(%s)", (orphan_ids,))
        rev_count = _execute_multi_values(
            conn,
            "INSERT INTO economic_release_revisions (id, release_id, actual, forecast, previous, source, forecast_source)",
            7,
            "",
            revisions,
            batch_size=100,
        )
        return {"event_types": et_count, "releases": rel_count, "revisions": rev_count}

    return _run_with_retry(_op)


def load_economic_calendar_df() -> pd.DataFrame | None:
    if not is_db_configured():
        return None

    def _op(conn: "psycopg.Connection[Any]") -> pd.DataFrame | None:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT
                    r.release_date_utc, r.currency, COALESCE(r.event_name, t.name) AS event_name,
                    COALESCE(r.impact, t.impact) AS impact, r.actual, r.forecast, r.previous,
                    r.surprise_val, r.z_score,
                    COALESCE(r.historical_std_dev, t.historical_std_dev) AS historical_std_dev,
                    r.source, r.forecast_source, r.surprise_method, r.is_simulated
                FROM economic_releases r
                JOIN event_types t ON t.id = r.event_type_id
                ORDER BY r.release_date_utc ASC
                """
            )
            rows = cur.fetchall()
        if not rows:
            return None
        records = []
        for row in rows:
            ts_str = datetime.fromtimestamp(int(row[0]), tz=timezone.utc).strftime(
                "%Y-%m-%d %H:%M:%S+00:00"
            )
            records.append(
                {
                    "timestamp_utc": ts_str,
                    "currency": row[1],
                    "event_name": row[2],
                    "impact": row[3],
                    "actual": row[4],
                    "forecast": row[5],
                    "previous": row[6],
                    "surprise_val": row[7],
                    "z_score": row[8],
                    "historical_std_dev": row[9],
                    "source": row[10],
                    "forecast_source": row[11],
                    "surprise_method": row[12],
                    "is_simulated": bool(row[13]),
                }
            )
        return pd.DataFrame(records)

    return _run_with_retry(_op)


def upsert_macro_daily_df(df: pd.DataFrame) -> int:
    if not is_db_configured():
        return 0
    rows = melt_macro_daily_df(df)
    if not rows:
        return 0
    deduped = {(r["obs_date"], r["series_code"]): r for r in rows}
    tuples = [
        (
            r["obs_date"],
            r["series_code"],
            r["raw_close"],
            r["close"],
            r["delta_1d"],
            r["delta_5d"],
            r["lag_1d"],
            r["is_simulated"],
            r["source"],
        )
        for r in deduped.values()
    ]

    def _op(conn: "psycopg.Connection[Any]") -> int:
        return _execute_multi_values(
            conn,
            "INSERT INTO macro_daily_observations (obs_date, series_code, raw_close, close, delta_1d, delta_5d, lag_1d, is_simulated, source)",
            9,
            """
            ON CONFLICT (obs_date, series_code) DO UPDATE SET
                raw_close = EXCLUDED.raw_close,
                close = EXCLUDED.close,
                delta_1d = EXCLUDED.delta_1d,
                delta_5d = EXCLUDED.delta_5d,
                lag_1d = EXCLUDED.lag_1d,
                is_simulated = EXCLUDED.is_simulated,
                source = EXCLUDED.source,
                fetched_at = NOW()
            """.strip(),
            tuples,
            batch_size=500,
            commit_each_batch=True,
        )

    return _run_with_retry(_op)


def load_macro_daily_df(limit_days: int | None = None) -> pd.DataFrame | None:
    if not is_db_configured():
        return None
    safe_limit = int(limit_days) if limit_days is not None and int(limit_days) > 0 else None

    def _op(conn: "psycopg.Connection[Any]") -> pd.DataFrame | None:
        with conn.cursor() as cur:
            if safe_limit is not None:
                cur.execute(
                    """
                    SELECT obs_date, series_code, raw_close, close, delta_1d, delta_5d, lag_1d, is_simulated
                    FROM macro_daily_observations
                    ORDER BY obs_date DESC
                    LIMIT %s
                    """,
                    (safe_limit * 12,),
                )
                fetched = list(reversed(cur.fetchall()))
            else:
                cur.execute(
                    """
                    SELECT obs_date, series_code, raw_close, close, delta_1d, delta_5d, lag_1d, is_simulated
                    FROM macro_daily_observations
                    ORDER BY obs_date ASC
                    """
                )
                fetched = cur.fetchall()
        if not fetched:
            return None
        row_dicts = [
            {
                "obs_date": r[0],
                "series_code": r[1],
                "raw_close": r[2],
                "close": r[3],
                "delta_1d": r[4],
                "delta_5d": r[5],
                "lag_1d": r[6],
                "is_simulated": bool(r[7]),
            }
            for r in fetched
        ]
        df = pivot_macro_daily_rows(row_dicts)
        return df if not df.empty else None

    return _run_with_retry(_op)


def upsert_macro_monthly_df(df: pd.DataFrame) -> int:
    if not is_db_configured() or df is None or df.empty:
        return 0
    deduped_monthly: dict[tuple[str, str], tuple[Any, ...]] = {}
    for _, rec in df.iterrows():
        series_id = _clean_str(rec.get("series_id"))
        obs_month = _clean_str(rec.get("obs_month"))
        avail_dt = _parse_ts(rec.get("available_utc"))
        val = _clean_float(rec.get("value"))
        if not series_id or not obs_month or avail_dt is None or val is None:
            continue
        obs_key = obs_month[:10]
        deduped_monthly[(series_id, obs_key)] = (
            series_id,
            obs_key,
            avail_dt,
            val,
            _clean_float(rec.get("mom_pct")),
            _clean_float(rec.get("yoy_pct")),
            _clean_float(rec.get("delta_1m")),
            _clean_float(rec.get("delta_3m")),
            _clean_str(rec.get("source")) or f"fred_csv:{series_id}",
        )
    tuples = list(deduped_monthly.values())
    if not tuples:
        return 0

    def _op(conn: "psycopg.Connection[Any]") -> int:
        return _execute_multi_values(
            conn,
            "INSERT INTO macro_monthly_indicators (series_id, obs_month, available_utc, value, mom_pct, yoy_pct, delta_1m, delta_3m, source)",
            9,
            """
            ON CONFLICT (series_id, obs_month) DO UPDATE SET
                available_utc = EXCLUDED.available_utc,
                value = EXCLUDED.value,
                mom_pct = EXCLUDED.mom_pct,
                yoy_pct = EXCLUDED.yoy_pct,
                delta_1m = EXCLUDED.delta_1m,
                delta_3m = EXCLUDED.delta_3m,
                source = EXCLUDED.source,
                fetched_at = NOW()
            """.strip(),
            tuples,
            batch_size=400,
            commit_each_batch=True,
        )

    return _run_with_retry(_op)


def upsert_news_articles(articles: list[dict[str, Any]]) -> int:
    """Upsert berita live ke `news_articles` (dedupe url/id sebelum insert)."""
    if not is_db_configured() or not articles:
        return 0

    seen_urls: set[str] = set()
    seen_ids: set[str] = set()
    tuples: list[tuple[Any, ...]] = []
    for art in articles:
        url = _sanitize_http_url(art.get("url"))
        title = _clean_str(art.get("title"))
        pub_dt = _parse_ts(art.get("time_published_utc"))
        if not url or not title or pub_dt is None:
            continue
        art_id = _clean_str(art.get("id")) or hashlib.sha1(url.encode("utf-8")).hexdigest()[:24]
        if url in seen_urls or art_id in seen_ids:
            continue
        seen_urls.add(url)
        seen_ids.add(art_id)
        topics_raw = art.get("topics")
        if isinstance(topics_raw, list):
            topics_str = json.dumps(topics_raw, ensure_ascii=False)
        elif isinstance(topics_raw, str) and topics_raw.strip():
            topics_str = topics_raw.strip()
        else:
            topics_str = None
        tuples.append(
            (
                art_id,
                url,
                title,
                _clean_str(art.get("summary")),
                _clean_str(art.get("publisher")),
                _clean_str(art.get("source_feed")),
                pub_dt,
                _clean_float(art.get("overall_sentiment_score")),
                _clean_str(art.get("overall_sentiment_label")),
                _clean_float(art.get("sentiment_lm")),
                topics_str,
            )
        )
    if not tuples:
        return 0

    def _op(conn: "psycopg.Connection[Any]") -> int:
        return _execute_multi_values(
            conn,
            "INSERT INTO news_articles (id, url, title, summary, publisher, source_feed, time_published_utc, sentiment_score, sentiment_label, sentiment_lm, topics)",
            11,
            "ON CONFLICT (url) DO NOTHING",
            tuples,
            batch_size=50,
        )

    return _run_with_retry(_op)


def start_pipeline_run(run_type: str, trigger_source: str = "cli") -> str | None:
    if not is_db_configured():
        return None
    run_id = f"run-{uuid.uuid4()}"

    def _op(conn: "psycopg.Connection[Any]") -> str:
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO pipeline_runs (id, run_type, trigger_source, status, started_at)
                VALUES (%s, %s, %s, 'running', NOW())
                """,
                (run_id, run_type, trigger_source),
            )
        return run_id

    return _run_with_retry(_op)


def finish_pipeline_run(
    run_id: str | None,
    status: str,
    *,
    duration_ms: int | None = None,
    provenance: dict[str, Any] | None = None,
    summary: dict[str, Any] | None = None,
    error_message: str | None = None,
) -> None:
    if not run_id or not is_db_configured():
        return

    def _op(conn: "psycopg.Connection[Any]") -> None:
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE pipeline_runs
                SET status = %s,
                    finished_at = NOW(),
                    duration_ms = %s,
                    provenance_json = %s,
                    summary_json = %s,
                    error_message = %s
                WHERE id = %s
                """,
                (
                    status,
                    duration_ms,
                    Jsonb(provenance) if provenance is not None else None,
                    Jsonb(summary) if summary is not None else None,
                    error_message,
                    run_id,
                ),
            )

    _run_with_retry(_op)


def record_model_evaluation(
    eval_type: str,
    payload: dict[str, Any],
    model_engine: str = "pytorch_deep_learning",
) -> str | None:
    if not is_db_configured() or not payload:
        return None
    eval_id = f"eval-{eval_type}-{uuid.uuid4().hex[:12]}"
    gen_dt = _parse_ts(payload.get("generated_at_utc")) or datetime.now(timezone.utc)

    def _op(conn: "psycopg.Connection[Any]") -> str:
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO model_evaluations (id, eval_type, model_engine, generated_at, payload_json)
                VALUES (%s, %s, %s, %s, %s)
                """,
                (eval_id, eval_type, model_engine, gen_dt, Jsonb(payload)),
            )
        return eval_id

    return _run_with_retry(_op)


def load_latest_model_evaluation(eval_type: str) -> dict[str, Any] | None:
    """Ambil payload_json terbaru dari `model_evaluations` berdasarkan eval_type."""
    if not is_db_configured():
        return None
    clean_type = str(eval_type or "").strip()
    if not clean_type:
        return None

    def _op(conn: "psycopg.Connection[Any]") -> dict[str, Any] | None:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT payload_json
                FROM model_evaluations
                WHERE eval_type = %s
                ORDER BY generated_at DESC
                LIMIT 1
                """,
                (clean_type,),
            )
            row = cur.fetchone()
            if not row or not row[0]:
                return None
            return dict(row[0]) if isinstance(row[0], dict) else row[0]

    return _run_with_retry(_op)


def _extract_forecast_model_name(fc: dict[str, Any]) -> str | None:
    """Ambil nama model dari level atas atau fallback ke `oos_evaluation.selected_model`."""
    top = _clean_str(fc.get("model_name"))
    if top:
        return top
    oos = fc.get("oos_evaluation")
    if isinstance(oos, dict):
        return _clean_str(oos.get("selected_model"))
    return None


def record_event_forecast_run(
    forecasts_payload: dict[str, Any],
    pipeline_run_id: str | None = None,
) -> int:
    if not is_db_configured() or not forecasts_payload:
        return 0
    forecasts = forecasts_payload.get("forecasts") or []
    if not isinstance(forecasts, list) or not forecasts:
        return 0

    gen_dt = _parse_ts(forecasts_payload.get("generated_at_utc")) or datetime.now(timezone.utc)
    inf_mode = str(forecasts_payload.get("inference_mode") or "checkpoint_fast")
    model_engine = str(forecasts_payload.get("model_engine") or "pytorch_deep_learning")

    tuples: list[tuple[Any, ...]] = []
    for fc in forecasts:
        if not isinstance(fc, dict):
            continue
        code = str(fc.get("event_code") or "").strip().lower()
        rel_dt = _parse_ts(fc.get("release_timestamp_utc"))
        if not code or rel_dt is None:
            continue
        rel_date = str(fc.get("release_date") or rel_dt.date().isoformat())[:10]
        xau = fc.get("xau_impact") or {}
        tuples.append(
            (
                f"fc-{code}-{rel_date}-{uuid.uuid4().hex[:10]}",
                pipeline_run_id,
                code,
                rel_date,
                rel_dt,
                inf_mode,
                model_engine,
                _extract_forecast_model_name(fc),
                _clean_float(fc.get("predicted_p50")),
                _clean_str(fc.get("fomc_predicted_action")),
                _clean_str(xau.get("expected_bias")),
                _clean_float(xau.get("expected_median_pips")),
                _clean_str(xau.get("volatility_regime")),
                bool(fc.get("is_pre_release_lock", False)),
                Jsonb(fc),
                gen_dt,
            )
        )
    if not tuples:
        return 0

    def _op(conn: "psycopg.Connection[Any]") -> int:
        inserted = _execute_multi_values(
            conn,
            """
            INSERT INTO event_forecast_runs (
                id, pipeline_run_id, event_code, release_date, release_timestamp_utc,
                inference_mode, model_engine, model_name, predicted_p50,
                fomc_predicted_action, expected_xau_bias, expected_median_pips,
                volatility_regime, is_pre_release_lock, payload_json, generated_at
            )
            """.strip(),
            16,
            "",
            tuples,
            batch_size=50,
        )
        scoreboard = forecasts_payload.get("scoreboard")
        if isinstance(scoreboard, dict) and scoreboard:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO model_evaluations (id, eval_type, model_engine, generated_at, payload_json)
                    VALUES (%s, 'event_scoreboard', %s, %s, %s)
                    """,
                    (
                        f"eval-scoreboard-{uuid.uuid4().hex[:12]}",
                        model_engine,
                        gen_dt,
                        Jsonb(scoreboard),
                    ),
                )
        return inserted

    return _run_with_retry(_op)


def load_latest_event_forecasts_payload() -> dict[str, Any] | None:
    if not is_db_configured():
        return None

    def _op(conn: "psycopg.Connection[Any]") -> dict[str, Any] | None:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT event_code, release_date, release_timestamp_utc, inference_mode,
                       model_engine, payload_json, generated_at
                FROM event_forecast_runs
                ORDER BY generated_at DESC
                LIMIT 40
                """
            )
            runs = cur.fetchall()
            if not runs:
                return None
            cur.execute(
                """
                SELECT payload_json
                FROM model_evaluations
                WHERE eval_type = 'event_scoreboard'
                ORDER BY generated_at DESC
                LIMIT 1
                """
            )
            sb_row = cur.fetchone()

        latest_by_code: dict[str, tuple[Any, ...]] = {}
        for r in runs:
            code = str(r[0]).lower()
            if code not in latest_by_code:
                latest_by_code[code] = r
        now_dt = datetime.now(timezone.utc)
        cutoff_dt = now_dt - timedelta(hours=2)
        all_ordered = sorted(latest_by_code.values(), key=lambda x: x[2])
        future_ordered = [
            r
            for r in all_ordered
            if (r[2].replace(tzinfo=timezone.utc) if r[2].tzinfo is None else r[2]) >= cutoff_dt
        ]
        ordered = future_ordered if future_ordered else all_ordered
        forecasts = [r[5] for r in ordered]
        newest = max(ordered, key=lambda x: x[6])
        return {
            "status": "ok",
            "model_engine": newest[4],
            "inference_mode": newest[3],
            "generated_at_utc": newest[6].astimezone(timezone.utc).isoformat(),
            "next_primary_event": forecasts[0] if forecasts else None,
            "forecasts": forecasts,
            "scoreboard": sb_row[0] if sb_row else None,
            "source": "postgres",
        }

    return _run_with_retry(_op)


def load_event_forecast_history(
    event_code: str | None = None,
    limit: int = 50,
) -> list[dict[str, Any]]:
    if not is_db_configured():
        return []
    safe_limit = min(200, max(1, int(limit)))

    def _op(conn: "psycopg.Connection[Any]") -> list[dict[str, Any]]:
        norm_code = (event_code or "").strip().lower()
        has_filter = bool(norm_code and norm_code != "all")
        where_sql = "WHERE event_code = %s" if has_filter else ""
        params: tuple[Any, ...] = (norm_code, safe_limit) if has_filter else (safe_limit,)
        with conn.cursor() as cur:
            cur.execute(
                f"""
                SELECT id, pipeline_run_id, event_code, release_date, release_timestamp_utc,
                       inference_mode, model_engine, model_name, predicted_p50,
                       fomc_predicted_action, expected_xau_bias, expected_median_pips,
                       volatility_regime, is_pre_release_lock, payload_json, generated_at
                FROM event_forecast_runs
                {where_sql}
                ORDER BY generated_at DESC
                LIMIT %s
                """,
                params,
            )
            rows = cur.fetchall()
        out = []
        for r in rows:
            out.append(
                {
                    "id": r[0],
                    "pipeline_run_id": r[1],
                    "event_code": r[2],
                    "release_date": r[3],
                    "release_timestamp_utc": r[4].astimezone(timezone.utc).isoformat(),
                    "inference_mode": r[5],
                    "model_engine": r[6],
                    "model_name": r[7],
                    "predicted_p50": r[8],
                    "fomc_predicted_action": r[9],
                    "expected_xau_bias": r[10],
                    "expected_median_pips": r[11],
                    "volatility_regime": r[12],
                    "is_pre_release_lock": bool(r[13]),
                    "payload": r[14],
                    "generated_at_utc": r[15].astimezone(timezone.utc).isoformat(),
                }
            )
        return out

    return _run_with_retry(_op)


_ARCHIVE_LOCKED_LIVE_SQL = (
    "event_forecast_archive.source IN ('live', 'live_pre_release') "
    "AND event_forecast_archive.status = 'graded'"
)
_ARCHIVE_UPSERT_COLS = (
    "source",
    "status",
    "event_code",
    "release_date",
    "release_timestamp_utc",
    "model_name",
    "predicted_p50",
    "actual_value",
    "abs_error",
    "within_80_interval",
    "direction_hit",
    "record_json",
    "forecast_saved_at",
    "graded_at",
)
_ARCHIVE_UPSERT_CONFLICT_SQL = (
    "ON CONFLICT (dataset, record_id) DO UPDATE SET\n    "
    + ",\n    ".join(
        f"{col} = CASE WHEN {_ARCHIVE_LOCKED_LIVE_SQL} "
        f"THEN event_forecast_archive.{col} ELSE EXCLUDED.{col} END"
        for col in _ARCHIVE_UPSERT_COLS
    )
    + f",\n    updated_at = CASE WHEN {_ARCHIVE_LOCKED_LIVE_SQL} "
    "THEN event_forecast_archive.updated_at ELSE NOW() END"
)


def sync_forecast_archive_to_db(
    macro_rows: list[dict[str, Any]],
    xau_rows: list[dict[str, Any]],
) -> dict[str, int]:
    """Sinkronkan baris arsip `macro` & `xau` ke Postgres dengan menjamin immutability graded live."""
    if not is_db_configured():
        return {"macro": 0, "xau": 0}

    def _upsert_dataset(conn: "psycopg.Connection[Any]", dataset: str, rows: list[dict[str, Any]]) -> int:
        if not rows:
            return 0
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT record_id FROM event_forecast_archive
                WHERE dataset = %s AND source IN ('live', 'live_pre_release') AND status = 'graded'
                """,
                (dataset,),
            )
            locked_ids = {str(r[0]) for r in cur.fetchall()}

        mutable = filter_mutable_archive_rows(rows, locked_ids)
        if not mutable:
            return 0

        tuples: list[tuple[Any, ...]] = []
        for row in mutable:
            rec_id = _clean_str(row.get("record_id"))
            if not rec_id:
                continue
            pred_key = "predicted_p50" if dataset == "macro" else "pred_pips_p50"
            act_key = "actual_value" if dataset == "macro" else "actual_pips"
            err_key = "abs_error" if dataset == "macro" else "abs_error_pips"
            tuples.append(
                (
                    dataset,
                    rec_id,
                    _clean_str(row.get("source")) or "oos_walk_forward",
                    _clean_str(row.get("status")) or "pending",
                    (_clean_str(row.get("event_code")) or "").lower(),
                    (_clean_str(row.get("release_date")) or "")[:10],
                    _parse_ts(row.get("release_timestamp_utc")),
                    _clean_str(row.get("model_name")),
                    _clean_float(row.get(pred_key)),
                    _clean_float(row.get(act_key)),
                    _clean_float(row.get(err_key)),
                    row.get("within_80_interval") if isinstance(row.get("within_80_interval"), bool) else None,
                    row.get("direction_hit") if isinstance(row.get("direction_hit"), bool) else None,
                    Jsonb(row),
                    _parse_ts(row.get("forecast_saved_at_utc")),
                    _parse_ts(row.get("graded_at_utc")),
                )
            )

        return _execute_multi_values(
            conn,
            """
            INSERT INTO event_forecast_archive (
                dataset, record_id, source, status, event_code, release_date,
                release_timestamp_utc, model_name, predicted_p50, actual_value,
                abs_error, within_80_interval, direction_hit, record_json,
                forecast_saved_at, graded_at
            )
            """.strip(),
            16,
            _ARCHIVE_UPSERT_CONFLICT_SQL,
            tuples,
            batch_size=50,
        )

    def _op(conn: "psycopg.Connection[Any]") -> dict[str, int]:
        return {
            "macro": _upsert_dataset(conn, "macro", macro_rows),
            "xau": _upsert_dataset(conn, "xau", xau_rows),
        }

    return _run_with_retry(_op)


def load_archive_rows_from_db(
    dataset: str = "macro",
    source: str = "all",
    event_code: str = "all",
) -> list[dict[str, Any]] | None:
    """Ambil seluruh record arsip tersortir kronologis dari PostgreSQL (None bila kosong/off)."""
    if not is_db_configured():
        return None
    ds = "xau" if str(dataset).strip().lower() == "xau" else "macro"
    src_f = str(source or "all").strip().lower()
    evt_f = str(event_code or "all").strip().lower()
    if evt_f == "core_pce":
        evt_f = "pce"

    def _op(conn: "psycopg.Connection[Any]") -> list[dict[str, Any]] | None:
        where_clauses = ["dataset = %s"]
        params: list[Any] = [ds]
        if src_f in ("live", "live_pre_release"):
            where_clauses.append("source IN ('live', 'live_pre_release')")
        elif src_f == "oos_walk_forward":
            where_clauses.append("source = 'oos_walk_forward'")
        if evt_f in ("nfp", "cpi", "pce", "fomc"):
            where_clauses.append("event_code = %s")
            params.append(evt_f)

        where_sql = " AND ".join(where_clauses)
        with conn.cursor() as cur:
            cur.execute(
                "SELECT COUNT(*) FROM event_forecast_archive WHERE dataset = %s",
                (ds,),
            )
            if int(cur.fetchone()[0] or 0) == 0:
                return None
            cur.execute(
                f"SELECT record_json FROM event_forecast_archive "
                f"WHERE {where_sql} "
                f"ORDER BY release_timestamp_utc ASC NULLS LAST, release_date ASC",
                params,
            )
            return [r[0] for r in cur.fetchall()]

    return _run_with_retry(_op)


def _format_utc_str(val: Any) -> str:
    if hasattr(val, "astimezone"):
        return val.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M:%S+00:00")
    return str(val or "")


def load_price_candles_df(
    timeframe: str = "1h",
    limit: int | None = None,
) -> pd.DataFrame | None:
    """Ambil OHLCV `price_candles` tersortir kronologis dari PostgreSQL."""
    if not is_db_configured():
        return None
    tf = str(timeframe or "1h").strip()
    safe_limit = int(limit) if limit is not None and int(limit) > 0 else None

    def _op(conn: "psycopg.Connection[Any]") -> pd.DataFrame | None:
        with conn.cursor() as cur:
            if safe_limit is not None:
                cur.execute(
                    """
                    SELECT timestamp_utc, open, high, low, close, volume, source
                    FROM price_candles
                    WHERE symbol = 'XAUUSD' AND timeframe = %s
                    ORDER BY timestamp_utc DESC
                    LIMIT %s
                    """,
                    (tf, safe_limit),
                )
                rows = list(reversed(cur.fetchall()))
            else:
                cur.execute(
                    """
                    SELECT timestamp_utc, open, high, low, close, volume, source
                    FROM price_candles
                    WHERE symbol = 'XAUUSD' AND timeframe = %s
                    ORDER BY timestamp_utc ASC
                    """,
                    (tf,),
                )
                rows = cur.fetchall()
        if not rows:
            return None
        records = []
        for r in rows:
            ts_str = datetime.fromtimestamp(int(r[0]), tz=timezone.utc).strftime(
                "%Y-%m-%d %H:%M:%S+00:00"
            )
            rec: dict[str, Any] = {
                "time": ts_str,
                "open": float(r[1]),
                "high": float(r[2]),
                "low": float(r[3]),
                "close": float(r[4]),
                "volume": float(r[5] or 0.0),
            }
            if tf == "1h":
                rec["spread"] = 0.5
            else:
                rec["is_real"] = 1 if str(r[6] or "") in ("deriv-cfd", "csv-historical") else 0
            records.append(rec)
        return pd.DataFrame(records)

    return _run_with_retry(_op)


def load_macro_monthly_df() -> pd.DataFrame | None:
    """Ambil indikator makro bulanan PIT dari `macro_monthly_indicators`."""
    if not is_db_configured():
        return None

    def _op(conn: "psycopg.Connection[Any]") -> pd.DataFrame | None:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT series_id, obs_month, available_utc, value,
                       mom_pct, yoy_pct, delta_1m, delta_3m, source
                FROM macro_monthly_indicators
                ORDER BY available_utc ASC, series_id ASC
                """
            )
            rows = cur.fetchall()
        if not rows:
            return None
        records = [
            {
                "series_id": r[0],
                "obs_month": r[1],
                "available_utc": _format_utc_str(r[2]),
                "value": r[3],
                "mom_pct": r[4],
                "yoy_pct": r[5],
                "delta_1m": r[6],
                "delta_3m": r[7],
                "source": r[8],
            }
            for r in rows
        ]
        return pd.DataFrame(records)

    return _run_with_retry(_op)


def load_news_articles_records(limit: int | None = None) -> list[dict[str, Any]] | None:
    """Ambil artikel berita tersortir kronologis dari `news_articles`."""
    if not is_db_configured():
        return None
    safe_limit = int(limit) if limit is not None and int(limit) > 0 else None

    def _op(conn: "psycopg.Connection[Any]") -> list[dict[str, Any]] | None:
        with conn.cursor() as cur:
            if safe_limit is not None:
                cur.execute(
                    """
                    SELECT id, url, title, summary, publisher, source_feed,
                           time_published_utc, sentiment_score, sentiment_label,
                           sentiment_lm, topics
                    FROM news_articles
                    ORDER BY time_published_utc DESC
                    LIMIT %s
                    """,
                    (safe_limit,),
                )
                rows = list(reversed(cur.fetchall()))
            else:
                cur.execute(
                    """
                    SELECT id, url, title, summary, publisher, source_feed,
                           time_published_utc, sentiment_score, sentiment_label,
                           sentiment_lm, topics
                    FROM news_articles
                    ORDER BY time_published_utc ASC
                    """
                )
                rows = cur.fetchall()
        if not rows:
            return None
        out: list[dict[str, Any]] = []
        for r in rows:
            topics_val: list[Any] = []
            if isinstance(r[10], str) and r[10].strip():
                try:
                    parsed = json.loads(r[10])
                    if isinstance(parsed, list):
                        topics_val = parsed
                except json.JSONDecodeError:
                    topics_val = []
            out.append(
                {
                    "id": r[0],
                    "url": r[1],
                    "title": r[2],
                    "summary": r[3] or "",
                    "publisher": r[4] or "",
                    "source_feed": r[5] or "",
                    "source_url": r[1],
                    "time_published_utc": _format_utc_str(r[6]),
                    "overall_sentiment_score": r[7] if r[7] is not None else 0.0,
                    "overall_sentiment_label": r[8] or "Neutral",
                    "sentiment_method": "vader",
                    "sentiment_lm": r[9],
                    "topics": topics_val,
                }
            )
        return out

    return _run_with_retry(_op)
