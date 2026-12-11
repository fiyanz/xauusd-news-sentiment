"""Economic calendar acquisition with Multi-Source Official Schedules & Real Macro Actuals.

Sumber jadwal resmi & konsensus (keyless + cache disk `data/cache/`):
- Jadwal resmi FOMC 2021-2027   -> ``federalreserve.gov/monetarypolicy/fomccalendars.htm``
- Jadwal resmi Core PCE & GDP   -> ``bea.gov/news/schedule``
- Jadwal & konsensus minggu ini -> ``nfs.faireconomy.media/ff_calendar_thisweek.json``

Sumber angka aktual makro historis (keyless):
- CPI m/m             -> BLS API v2 ``CUSR0000SA0`` (fallback FRED ``CPIAUCSL``)
- Core CPI m/m        -> BLS API v2 ``CUSR0000SA0L1E`` / FRED ``CPILFESL``
- Non-Farm Payrolls   -> BLS API v2 ``CES0000000001`` (thousands -> M/K)
- Core PCE m/m        -> FRED public CSV ``PCEPILFE`` (% m/m)
- FOMC Rate Decision  -> FRED public CSV ``DFEDTARU`` / ``DFEDTARL``
- PPI Final Demand    -> FRED public CSV ``PPIFIS`` (% m/m)
- Unemployment Rate   -> FRED public CSV ``UNRATE`` (%)
- Avg Hourly Earnings -> FRED public CSV ``CES0500000003`` (% m/m)
- Retail Sales m/m    -> FRED public CSV ``RSAFS`` (% m/m)
- Real GDP q/q Ann.   -> FRED public CSV ``A191RL1Q225SBEA`` (%)

Kontrak Provenance:
- Baris real historis: ``is_simulated=False``, ``source`` menyebut seri BLS/FRED.
- Baris jadwal resmi mendatang (tanpa actual): ``is_simulated=False``,
  ``actual=None``, ``surprise_val=None``, ``z_score=None`` (``forecast`` diisi bila
  konsensus nyata tersedia dari FairEconomy).
- Baris placeholder tak terisi: ``is_simulated=True``, ``source="simulated"``,
  seluruh kolom numerik wajib ``None``.
"""

from __future__ import annotations

import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

# Prevent directory from shadowing standard library modules
_script_dir = str(Path(__file__).resolve().parent)
if sys.path and sys.path[0] == _script_dir:
    sys.path.pop(0)

import pandas as pd
import requests
import yaml

from src.acquire.data_sources import (
    DEFAULT_TIMEOUT,
    USER_AGENT,
    _bls_to_frame,
    _fred_to_frame,
    _read_bls_cache,
    _read_fred_cache,
    _read_json_cache,
    bls_cache_name,
    fetch_bls_series,
    fetch_fred_series,
    utc_now,
    write_cache,
)

NY_TZ = ZoneInfo("America/New_York")

MONTH_NAME_TO_NUM: dict[str, int] = {
    "january": 1,
    "jan": 1,
    "february": 2,
    "feb": 2,
    "march": 3,
    "mar": 3,
    "april": 4,
    "apr": 4,
    "may": 5,
    "june": 6,
    "jun": 6,
    "july": 7,
    "jul": 7,
    "august": 8,
    "aug": 8,
    "september": 9,
    "sep": 9,
    "sept": 9,
    "october": 10,
    "oct": 10,
    "november": 11,
    "nov": 11,
    "december": 12,
    "dec": 12,
}

SERIES_REGISTRY: dict[str, dict] = {
    "CUSR0000SA0": {
        "source": "bls_api_v2",
        "label": "US CPI All Items (SA, index)",
        "transform": "mom_pct",
    },
    "CUSR0000SA0L1E": {
        "source": "bls_api_v2",
        "label": "US Core CPI (SA, index)",
        "transform": "mom_pct",
    },
    "CES0000000001": {
        "source": "bls_api_v2",
        "label": "US Nonfarm Payrolls (thousands)",
        "transform": "level",
        "scale": 1000.0,
    },
    "PCEPILFE": {
        "source": "fred_csv",
        "label": "US Core PCE Price Index (index)",
        "transform": "mom_pct",
    },
    "DFEDTARU": {
        "source": "fred_csv",
        "label": "FOMC Target Range Upper Bound",
        "transform": "level",
    },
    "PPIFIS": {
        "source": "fred_csv",
        "label": "US PPI Final Demand (% m/m)",
        "transform": "mom_pct",
    },
    "CPILFESL": {
        "source": "fred_csv",
        "label": "US Core CPI All Urban Consumers (index)",
        "transform": "mom_pct",
    },
    "UNRATE": {
        "source": "fred_csv",
        "label": "US Unemployment Rate (%)",
        "transform": "level",
    },
    "CES0500000003": {
        "source": "fred_csv",
        "label": "US Average Hourly Earnings (All Private)",
        "transform": "mom_pct",
    },
    "RSAFS": {
        "source": "fred_csv",
        "label": "US Advance Retail Sales (% m/m)",
        "transform": "mom_pct",
    },
    "A191RL1Q225SBEA": {
        "source": "fred_csv",
        "label": "US Real GDP q/q Annualized (%)",
        "transform": "level",
    },
}

EVENT_SERIES: dict[str, str] = {
    "Non-Farm Employment Change (NFP)": "CES0000000001",
    "CPI m/m & y/y": "CUSR0000SA0",
    "Core CPI m/m": "CPILFESL",
    "Core PCE Price Index": "PCEPILFE",
    "PPI Final Demand m/m": "PPIFIS",
    "US Unemployment Rate": "UNRATE",
    "Average Hourly Earnings m/m": "CES0500000003",
    "US Retail Sales m/m": "RSAFS",
    "US Real GDP q/q (Annualized)": "A191RL1Q225SBEA",
}

EVENT_PARAMS: dict[str, dict] = {
    "Non-Farm Employment Change (NFP)": {"unit": "M", "std_dev": 0.055},
    "CPI m/m & y/y": {"unit": "%", "std_dev": 0.15},
    "CPI y/y": {"unit": "%", "std_dev": 0.20},
    "Core CPI m/m": {"unit": "%", "std_dev": 0.10},
    "Core CPI y/y": {"unit": "%", "std_dev": 0.15},
    "Core PCE Price Index": {"unit": "%", "std_dev": 0.12},
    "FOMC Statement & Rate Decision": {"unit": "%", "std_dev": 0.25},
    "PPI Final Demand m/m": {"unit": "%", "std_dev": 0.25},
    "US Unemployment Rate": {"unit": "%", "std_dev": 0.20},
    "Average Hourly Earnings m/m": {"unit": "%", "std_dev": 0.15},
    "US Retail Sales m/m": {"unit": "%", "std_dev": 0.50},
    "US Real GDP q/q (Annualized)": {"unit": "%", "std_dev": 1.00},
}

FOMC_EVENT_NAME = "FOMC Statement & Rate Decision"
FOMC_SERIES = ("DFEDTARU", "DFEDTARL")

FAIRECONOMY_TITLE_MAP: dict[str, str] = {
    "federal funds rate": FOMC_EVENT_NAME,
    "cpi m/m": "CPI m/m & y/y",
    "core cpi m/m": "Core CPI m/m",
    "core pce price index m/m": "Core PCE Price Index",
    "non-farm employment change": "Non-Farm Employment Change (NFP)",
    "ppi m/m": "PPI Final Demand m/m",
    "unemployment rate": "US Unemployment Rate",
    "average hourly earnings m/m": "Average Hourly Earnings m/m",
    "retail sales m/m": "US Retail Sales m/m",
    "core retail sales m/m": "Core Retail Sales m/m",
}

ADDITIONAL_HIGH_EVENTS: tuple[dict, ...] = (
    {"event_name": "Core CPI m/m", "series_id": "CPILFESL", "align_to": "CPI m/m & y/y", "freq": "monthly", "day": 15},
    {"event_name": "PPI Final Demand m/m", "series_id": "PPIFIS", "align_to": None, "freq": "monthly", "day": 15},
    {"event_name": "US Unemployment Rate", "series_id": "UNRATE", "align_to": "Non-Farm Employment Change (NFP)", "freq": "monthly", "day": 5},
    {"event_name": "Average Hourly Earnings m/m", "series_id": "CES0500000003", "align_to": "Non-Farm Employment Change (NFP)", "freq": "monthly", "day": 5},
    {"event_name": "US Retail Sales m/m", "series_id": "RSAFS", "align_to": None, "freq": "monthly", "day": 15},
    {"event_name": "US Real GDP q/q (Annualized)", "series_id": "A191RL1Q225SBEA", "align_to": None, "freq": "quarterly", "day": 28},
)


def load_config() -> dict:
    config_path = Path("config.yaml")
    if not config_path.exists():
        config_path = Path("services/sentiment-analysis/config.yaml")
    with open(config_path, "r") as f:
        return yaml.safe_load(f)


# --------------------------------------------------------------------------- #
# Official schedule & live consensus fetchers (cached in data/cache/)
# --------------------------------------------------------------------------- #
def _ny_to_utc_ts(year: int, month: int, day: int, hour: int, minute: int = 0) -> pd.Timestamp:
    dt_ny = datetime(year, month, day, hour, minute, tzinfo=NY_TZ)
    return pd.Timestamp(dt_ny.astimezone(timezone.utc))


def fetch_official_fomc_schedule(cache_max_age_hours: float = 24.0) -> list[dict]:
    """Ambil jadwal resmi FOMC dari federalreserve.gov (hari keputusan 14:00 ET -> UTC)."""
    cache_name = "fomc_official_schedule.json"
    cached = _read_json_cache(cache_name, max_age_hours=cache_max_age_hours)
    if isinstance(cached, list) and cached:
        return cached

    url = "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm"
    try:
        resp = requests.get(url, headers={"User-Agent": USER_AGENT}, timeout=DEFAULT_TIMEOUT)
        resp.raise_for_status()
        html = resp.text
        panels = re.split(r'<div class="panel panel-default">', html)[1:]
        items: list[dict] = []
        seen_ts: set[str] = set()

        for panel in panels:
            ym = re.search(r"(20\d\d)\s+FOMC\s+Meetings", panel)
            if not ym:
                continue
            year = int(ym.group(1))
            rows = re.findall(
                r'fomc-meeting__month[^>]*><strong>([^<]+)</strong>.*?fomc-meeting__date[^>]*>([^<]+)<',
                panel,
                re.S,
            )
            for month_raw, day_raw in rows:
                if "cancelled" in day_raw.lower():
                    continue
                month_parts = [p.strip().lower() for p in month_raw.replace("-", "/").split("/") if p.strip()]
                day_nums = re.findall(r"\d+", day_raw)
                if not month_parts or not day_nums:
                    continue
                end_month = MONTH_NAME_TO_NUM.get(month_parts[-1])
                end_day = int(day_nums[-1])
                if not end_month:
                    continue
                # Rapat 2 hari berakhir pada hari terakhir pukul 14:00 America/New_York
                try:
                    ts_utc = _ny_to_utc_ts(year, end_month, end_day, 14, 0)
                except ValueError:
                    continue
                ts_str = ts_utc.strftime("%Y-%m-%d %H:%M:%S+00:00")
                if ts_str in seen_ts:
                    continue
                seen_ts.add(ts_str)
                items.append(
                    {
                        "timestamp_utc": ts_str,
                        "event_name": FOMC_EVENT_NAME,
                        "currency": "USD",
                        "impact": "HIGH",
                        "has_sep": "*" in day_raw,
                        "source": "federalreserve.gov:fomc_calendar",
                    }
                )

        if items:
            items.sort(key=lambda r: r["timestamp_utc"])
            write_cache(cache_name, items)
            return items
    except Exception as exc:
        print(f"[Calendar] Warning: federalreserve.gov fetch failed: {exc}")

    stale = _read_json_cache(cache_name, max_age_hours=None)
    return stale if isinstance(stale, list) else []


def fetch_official_bea_schedule(cache_max_age_hours: float = 24.0) -> list[dict]:
    """Ambil tanggal rilis resmi BEA (Personal Income & Outlays / Core PCE & GDP) di 08:30 ET."""
    cache_name = "bea_official_schedule.json"
    cached = _read_json_cache(cache_name, max_age_hours=cache_max_age_hours)
    if isinstance(cached, list) and cached:
        return cached

    url = "https://www.bea.gov/news/schedule"
    now_utc = pd.Timestamp.now(tz="UTC")
    try:
        resp = requests.get(url, headers={"User-Agent": USER_AGENT}, timeout=DEFAULT_TIMEOUT)
        resp.raise_for_status()
        rows_html = re.findall(
            r"<tr[^>]*>.*?<td[^>]*>(.*?)</td>.*?<td[^>]*>(.*?)</td>.*?<td[^>]*>(.*?)</td>.*?</tr>",
            resp.text,
            re.S,
        )
        items: list[dict] = []
        seen_keys: set[tuple[str, str]] = set()
        for c0, _c1, c2 in rows_html:
            date_txt = re.sub(r"<[^>]+>", " ", c0).strip()
            subj_txt = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", c2)).strip()
            subj_low = subj_txt.lower()
            if "personal income and outlays" in subj_low:
                ev_name = "Core PCE Price Index"
            elif "gross domestic product" in subj_low:
                ev_name = "US Real GDP q/q (Annualized)"
            else:
                continue

            m_date = re.search(
                r"(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})(?:,\s*(20\d\d))?",
                date_txt,
                re.I,
            )
            if not m_date:
                continue
            month_num = MONTH_NAME_TO_NUM.get(m_date.group(1).lower())
            day_num = int(m_date.group(2))
            if not month_num:
                continue
            if m_date.group(3):
                year_num = int(m_date.group(3))
            else:
                year_match = re.search(r"\b(20\d\d)\b", subj_txt)
                ref_yr = int(year_match.group(1)) if year_match else int(now_utc.year)
                # Rilis Desember laporan November bertahun sama; laporan Desember terbit Jan tahun depan
                year_num = ref_yr + 1 if (month_num == 1 and "december" in subj_low) else ref_yr
                if year_num < now_utc.year:
                    year_num = now_utc.year if month_num >= now_utc.month else now_utc.year + 1

            ts_utc = _ny_to_utc_ts(year_num, month_num, day_num, 8, 30)
            ts_str = ts_utc.strftime("%Y-%m-%d %H:%M:%S+00:00")
            key = (ev_name, ts_str)
            if key in seen_keys:
                continue
            seen_keys.add(key)
            items.append(
                {
                    "timestamp_utc": ts_str,
                    "event_name": ev_name,
                    "currency": "USD",
                    "impact": "HIGH",
                    "source": "bea.gov:news_schedule",
                }
            )

        if items:
            items.sort(key=lambda r: r["timestamp_utc"])
            write_cache(cache_name, items)
            return items
    except Exception as exc:
        print(f"[Calendar] Warning: bea.gov schedule fetch failed: {exc}")

    stale = _read_json_cache(cache_name, max_age_hours=None)
    return stale if isinstance(stale, list) else []


def _parse_calendar_number(raw: object) -> float | None:
    if raw is None:
        return None
    s = str(raw).strip().replace(",", "")
    if not s or s.lower() in ("nan", "none", "-", "n/a"):
        return None
    mult = 1.0
    if s.endswith("%"):
        s = s[:-1]
    elif s.endswith("K") or s.endswith("k"):
        s = s[:-1]
    elif s.endswith("M") or s.endswith("m"):
        s = s[:-1]
    elif s.endswith("B") or s.endswith("b"):
        s = s[:-1]
        mult = 1000.0
    try:
        val = float(s) * mult
        return val if pd.notna(val) else None
    except ValueError:
        return None


def fetch_faireconomy_calendar(cache_max_age_hours: float = 2.0) -> list[dict]:
    """Ambil jadwal + konsensus pasar USD minggu ini dari FairEconomy (mirror ForexFactory)."""
    cache_name = "ff_calendar_thisweek.json"
    cached = _read_json_cache(cache_name, max_age_hours=cache_max_age_hours)
    if isinstance(cached, list) and cached:
        return cached

    url = "https://nfs.faireconomy.media/ff_calendar_thisweek.json"
    try:
        resp = requests.get(url, headers={"User-Agent": USER_AGENT}, timeout=DEFAULT_TIMEOUT)
        resp.raise_for_status()
        payload = resp.json()
        if not isinstance(payload, list):
            raise ValueError("Unexpected FairEconomy payload shape")

        items: list[dict] = []
        for entry in payload:
            if not isinstance(entry, dict):
                continue
            if str(entry.get("country", "")).upper() != "USD":
                continue
            imp_raw = str(entry.get("impact", "")).strip().upper()
            if imp_raw not in ("HIGH", "MEDIUM"):
                continue
            title = str(entry.get("title", "")).strip()
            date_str = str(entry.get("date", "")).strip()
            if not title or not date_str:
                continue
            ts = pd.to_datetime(date_str, utc=True, errors="coerce")
            if pd.isna(ts):
                continue

            canonical_name = FAIRECONOMY_TITLE_MAP.get(title.lower(), title)
            items.append(
                {
                    "timestamp_utc": ts.strftime("%Y-%m-%d %H:%M:%S+00:00"),
                    "event_name": canonical_name,
                    "original_title": title,
                    "currency": "USD",
                    "impact": imp_raw,
                    "forecast": _parse_calendar_number(entry.get("forecast")),
                    "previous": _parse_calendar_number(entry.get("previous")),
                    "source": "faireconomy_ff:calendar",
                }
            )

        write_cache(cache_name, items)
        return items
    except Exception as exc:
        print(f"[Calendar] Warning: FairEconomy calendar fetch failed: {exc}")

    stale = _read_json_cache(cache_name, max_age_hours=None)
    return stale if isinstance(stale, list) else []


# --------------------------------------------------------------------------- #
# Series helpers (BLS / FRED) & FOMC lookup
# --------------------------------------------------------------------------- #
BLS_CACHE_MAX_AGE_HOURS = 12.0
FRED_CACHE_MAX_AGE_HOURS = 12.0


def _load_bls_monthly(
    series_id: str, start_year: int, end_year: int, cache_max_age_hours: float | None = BLS_CACHE_MAX_AGE_HOURS
) -> tuple[dict, str]:
    df, status = fetch_bls_series(series_id, start_year, end_year, cache_max_age_hours=cache_max_age_hours)
    if df.empty:
        stale = _read_bls_cache(bls_cache_name(series_id, start_year, end_year))
        if stale:
            frame = _bls_to_frame(stale, series_id)
            return (
                {(int(r.year), int(r.month)): float(r.value) for _, r in frame.iterrows()},
                "ok (cache stale)",
            )
        return {}, status
    return {(int(r.year), int(r.month)): float(r.value) for _, r in df.iterrows()}, "ok"


def _load_fred_monthly(
    series_id: str, cache_max_age_hours: float | None = FRED_CACHE_MAX_AGE_HOURS
) -> tuple[dict, str]:
    df, status = fetch_fred_series(series_id, cache_max_age_hours=cache_max_age_hours)
    if df.empty:
        stale = _read_fred_cache(f"fred_{series_id}.csv")
        if stale:
            frame = _fred_to_frame(stale, series_id)
            return (
                {
                    (d.year, d.month): float(v)
                    for d, v in zip(frame["observation_date"], frame["value"])
                    if pd.notna(v)
                },
                "ok (cache stale)",
            )
        return {}, status
    return {
        (d.year, d.month): float(v)
        for d, v in zip(df["observation_date"], df["value"])
        if pd.notna(v)
    }, "ok"


def _load_fred_daily(
    series_id: str, cache_max_age_hours: float | None = FRED_CACHE_MAX_AGE_HOURS
) -> tuple[dict, str]:
    df, status = fetch_fred_series(series_id, cache_max_age_hours=cache_max_age_hours)
    if df.empty:
        stale = _read_fred_cache(f"fred_{series_id}.csv")
        if stale:
            frame = _fred_to_frame(stale, series_id)
            return (
                {
                    d.normalize(): float(v)
                    for d, v in zip(frame["observation_date"], frame["value"])
                    if pd.notna(v)
                },
                "ok (cache stale)",
            )
        return {}, status
    return {
        d.normalize(): float(v)
        for d, v in zip(df["observation_date"], df["value"])
        if pd.notna(v)
    }, "ok"


def _mom_pct(values: dict, year: int, month: int) -> float | None:
    cur = values.get((year, month))
    prev = values.get((year, month - 1)) if month > 1 else values.get((year - 1, 12))
    if cur is None or prev is None or prev == 0:
        return None
    return (cur / prev - 1.0) * 100.0


def _yoy_pct(values: dict, year: int, month: int) -> float | None:
    cur = values.get((year, month))
    prev = values.get((year - 1, month))
    if cur is None or prev is None or prev == 0:
        return None
    return (cur / prev - 1.0) * 100.0


def _fomc_value_for_meeting(
    values: dict,
    meeting_ts: pd.Timestamp,
    now_utc: pd.Timestamp,
) -> float | None:
    """Baca suku bunga target FOMC terbaru tepat setelah rapat selesai (T+1 hari efektif FRED)."""
    if meeting_ts > now_utc or not values:
        return None
    # FRED mencatat tingkat target baru mulai tanggal efektif T+1 setelah keputusan jam 14:00 ET.
    cutoff = pd.Timestamp(meeting_ts.tz_localize(None) if meeting_ts.tzinfo else meeting_ts).normalize() + pd.Timedelta(days=1)
    # Jangan pernah mengambil observasi sebelum cutoff (< T+1), karena itu rate pra-rapat.
    post_keys = [k for k in values if cutoff <= k <= cutoff + pd.Timedelta(days=7)]
    if not post_keys:
        return None
    return values[min(post_keys)]


def _shift_ym(year: int, month: int, delta_months: int) -> tuple[int, int]:
    total = year * 12 + (month - 1) + delta_months
    return divmod(total, 12)[0], divmod(total, 12)[1] + 1


# --------------------------------------------------------------------------- #
# Enrichment & reconciliation
# --------------------------------------------------------------------------- #
def _reconcile_schedule_rows(
    df: pd.DataFrame,
    official_fomc: list[dict],
    official_bea: list[dict],
    faireconomy_rows: list[dict],
    now_utc: pd.Timestamp,
) -> pd.DataFrame:
    work = df.copy()
    for extra_col in ("_official_source", "_consensus_forecast", "_consensus_previous"):
        if extra_col not in work.columns:
            work[extra_col] = None

    # 1. Rekonsiliasi jadwal FOMC tahun 2021-2027 menggunakan kalender resmi federalreserve.gov
    if official_fomc:
        fomc_years = {pd.Timestamp(r["timestamp_utc"]).year for r in official_fomc}
        is_legacy_fomc = (work["name"] == FOMC_EVENT_NAME) & (work["timestamp"].dt.year.isin(fomc_years))
        work = work[~is_legacy_fomc].copy()
        add_fomc = pd.DataFrame(
            [
                {
                    "timestamp": pd.Timestamp(r["timestamp_utc"]),
                    "currency": r.get("currency", "USD"),
                    "name": FOMC_EVENT_NAME,
                    "impact": "HIGH",
                    "_official_source": r["source"],
                    "_consensus_forecast": None,
                    "_consensus_previous": None,
                }
                for r in official_fomc
            ]
        )
        work = pd.concat([work, add_fomc], ignore_index=True)

    # 2. Rekonsiliasi jadwal mendatang Core PCE & GDP dari BEA
    for r in official_bea:
        ts_bea = pd.Timestamp(r["timestamp_utc"])
        if ts_bea <= now_utc:
            continue
        ev_name = r["event_name"]
        # Hapus placeholder future di bulan yang sama (mis. 2026-12-28 diganti 2026-12-23)
        same_month_future = (
            (work["name"] == ev_name)
            & (work["timestamp"] > now_utc)
            & (work["timestamp"].dt.year == ts_bea.year)
            & (work["timestamp"].dt.month == ts_bea.month)
        )
        work = work[~same_month_future].copy()
        work = pd.concat(
            [
                work,
                pd.DataFrame(
                    [
                        {
                            "timestamp": ts_bea,
                            "currency": "USD",
                            "name": ev_name,
                            "impact": "HIGH",
                            "_official_source": r["source"],
                            "_consensus_forecast": None,
                            "_consensus_previous": None,
                        }
                    ]
                ),
            ],
            ignore_index=True,
        )

    # 3. Rekonsiliasi event minggu ini & konsensus nyata dari FairEconomy
    for r in faireconomy_rows:
        ts_ff = pd.Timestamp(r["timestamp_utc"])
        ev_name = r["event_name"]
        mask_existing = (
            (work["name"] == ev_name)
            & (work["timestamp"].dt.year == ts_ff.year)
            & (work["timestamp"].dt.month == ts_ff.month)
        )
        if ev_name in ("FOMC Press Conference", "FOMC Economic Projections", "FOMC Statement"):
            mask_existing = mask_existing & (work["timestamp"].dt.day == ts_ff.day)

        if mask_existing.any():
            idx = work.index[mask_existing][0]
            # Perbarui timestamp rilis agar akurat sesuai jadwal minggu ini jika belum punya histori tetap
            if work.at[idx, "timestamp"] > now_utc or ts_ff > now_utc:
                work.at[idx, "timestamp"] = ts_ff
            if not work.at[idx, "_official_source"]:
                work.at[idx, "_official_source"] = r["source"]
            if r.get("forecast") is not None:
                work.at[idx, "_consensus_forecast"] = r["forecast"]
            if r.get("previous") is not None:
                work.at[idx, "_consensus_previous"] = r["previous"]
        else:
            work = pd.concat(
                [
                    work,
                    pd.DataFrame(
                        [
                            {
                                "timestamp": ts_ff,
                                "currency": r.get("currency", "USD"),
                                "name": ev_name,
                                "impact": r.get("impact", "HIGH"),
                                "_official_source": r["source"],
                                "_consensus_forecast": r.get("forecast"),
                                "_consensus_previous": r.get("previous"),
                            }
                        ]
                    ),
                ],
                ignore_index=True,
            )

    return work.sort_values("timestamp").reset_index(drop=True)


def _append_additional_macro_events(
    df: pd.DataFrame,
    fred_series_data: dict[str, dict],
    now_utc: pd.Timestamp,
) -> pd.DataFrame:
    """Tambahkan event makro HIGH-impact historis (PPI, Core CPI, UNRATE, Upah, Retail Sales, GDP)."""
    work = df.copy()
    existing_ym: set[tuple[str, int, int]] = {
        (str(row["name"]), int(row["timestamp"].year), int(row["timestamp"].month))
        for _, row in work.iterrows()
    }

    # Bangun lookup tanggal rilis NFP & CPI per (year, month) agar UNRATE/Wages/Core CPI sejajar
    release_anchor: dict[tuple[str, int, int], pd.Timestamp] = {}
    for _, row in work.iterrows():
        nm = str(row["name"])
        if nm in ("Non-Farm Employment Change (NFP)", "CPI m/m & y/y"):
            release_anchor[(nm, int(row["timestamp"].year), int(row["timestamp"].month))] = row["timestamp"]

    extra_rows: list[dict] = []
    min_year = max(2010, int(work["timestamp"].dt.year.min()) if not work.empty else 2010)
    max_year = int(now_utc.year)

    for spec in ADDITIONAL_HIGH_EVENTS:
        ev_name = spec["event_name"]
        sid = spec["series_id"]
        series_map = fred_series_data.get(sid, {})
        if not series_map:
            continue

        for (obs_y, obs_m) in sorted(series_map.keys()):
            if spec["freq"] == "quarterly":
                # Q1 (Jan)->rilis Apr, Q2 (Apr)->Jul, Q3 (Jul)->Okt, Q4 (Okt)->Jan tahun berikutnya
                rel_y, rel_m = _shift_ym(obs_y, obs_m, 3)
            else:
                rel_y, rel_m = _shift_ym(obs_y, obs_m, 1)

            if rel_y < min_year or rel_y > max_year:
                continue
            if (ev_name, rel_y, rel_m) in existing_ym:
                continue

            anchor_ts = (
                release_anchor.get((spec["align_to"], rel_y, rel_m))
                if spec["align_to"]
                else None
            )
            if anchor_ts is not None:
                rel_ts = anchor_ts
            else:
                rel_ts = _ny_to_utc_ts(rel_y, rel_m, int(spec["day"]), 8, 30)
                while rel_ts.weekday() >= 5:
                    rel_ts += pd.Timedelta(days=1)

            if rel_ts > now_utc:
                continue

            existing_ym.add((ev_name, rel_y, rel_m))
            extra_rows.append(
                {
                    "timestamp": rel_ts,
                    "currency": "USD",
                    "name": ev_name,
                    "impact": "HIGH",
                    "_official_source": None,
                    "_consensus_forecast": None,
                    "_consensus_previous": None,
                }
            )

    if extra_rows:
        work = pd.concat([work, pd.DataFrame(extra_rows)], ignore_index=True)
    return work.sort_values("timestamp").reset_index(drop=True)


def _load_base_calendar_frame(raw_path: str | None) -> pd.DataFrame:
    """Muat jadwal awal kalender dari CSV lokal atau fallback ke Cloud DB jika stateless."""
    if raw_path and os.path.exists(raw_path):
        print(f"[Calendar] Loading calendar from {raw_path}...")
        df = pd.read_csv(raw_path)
    else:
        db_df = None
        try:
            from src.db import is_db_configured, load_economic_calendar_df

            if is_db_configured():
                db_df = load_economic_calendar_df()
        except Exception as exc:  # noqa: BLE001
            print(f"[Calendar] Peringatan load_economic_calendar_df: {exc}")
        if db_df is not None and not db_df.empty:
            print(f"[Calendar] Loading base calendar from Cloud DB ({len(db_df)} rows)...")
            df = db_df.copy()
        elif not raw_path:
            raise ValueError(
                "raw_path kosong & Cloud DB tidak punya kalender: set 'data.calendar_file_raw' atau seed DB terlebih dahulu."
            )
        else:
            raise FileNotFoundError(f"Calendar source CSV not found: {raw_path}")

    for src, dst in (("timestamp_utc", "timestamp"), ("event_name", "name")):
        if src in df.columns and dst not in df.columns:
            df = df.rename(columns={src: dst})
    if "timestamp" not in df.columns or "name" not in df.columns:
        raise ValueError(
            f"Kolom wajib tidak ada di {raw_path or 'database'}: perlu 'timestamp'/'timestamp_utc' "
            "dan 'name'/'event_name'."
        )
    df["timestamp"] = pd.to_datetime(df["timestamp"], utc=True)
    rename_preserve = {
        "actual": "_base_actual",
        "previous": "_base_previous",
        "source": "_base_source",
        "is_simulated": "_base_is_simulated",
    }
    for src, dst in rename_preserve.items():
        if src in df.columns and dst not in df.columns:
            df[dst] = df[src]
    base_cols = ["timestamp", "currency", "name", "impact"]
    for opt_col in (
        "forecast",
        "forecast_source",
        "_base_actual",
        "_base_previous",
        "_base_source",
        "_base_is_simulated",
    ):
        if opt_col in df.columns:
            base_cols.append(opt_col)
    return df[base_cols].sort_values("timestamp").reset_index(drop=True)


def enrich_economic_calendar(
    raw_path: str | None = None,
    output_path: str | None = "data/raw/calendar/economic_calendar_enriched.csv",
    start_year: int | None = None,
    end_year: int | None = None,
    seed: int | None = None,  # unused; dipertahankan untuk kompatibilitas tanda tangan lama
    force_refresh: bool = False,
) -> pd.DataFrame:
    """Perkaya kalender ekonomi memakai jadwal resmi Fed/BEA/FairEconomy + aktual nyata BLS/FRED."""
    df = _load_base_calendar_frame(raw_path)
    if output_path:
        os.makedirs(os.path.dirname(output_path) or ".", exist_ok=True)

    now_utc = pd.Timestamp.now(tz="UTC")
    sched_ttl = 0.0 if force_refresh else 12.0
    ff_ttl = 0.0 if force_refresh else 1.0
    official_fomc = fetch_official_fomc_schedule(cache_max_age_hours=sched_ttl)
    official_bea = fetch_official_bea_schedule(cache_max_age_hours=sched_ttl)
    faireconomy_rows = fetch_faireconomy_calendar(cache_max_age_hours=ff_ttl)

    df = _reconcile_schedule_rows(df, official_fomc, official_bea, faireconomy_rows, now_utc=now_utc)

    min_year = int(df["timestamp"].dt.year.min())
    max_year = max(int(df["timestamp"].dt.year.max()), int(now_utc.year))
    start_year = start_year or min_year
    end_year = end_year or max_year
    bls_start = start_year - 1

    bls_ttl = 0.0 if force_refresh else BLS_CACHE_MAX_AGE_HOURS
    fred_ttl = 0.0 if force_refresh else FRED_CACHE_MAX_AGE_HOURS
    statuses: dict[str, str] = {}

    cpi_bls, statuses["CUSR0000SA0"] = _load_bls_monthly("CUSR0000SA0", bls_start, end_year, cache_max_age_hours=bls_ttl)
    core_cpi_bls, statuses["CUSR0000SA0L1E"] = _load_bls_monthly("CUSR0000SA0L1E", bls_start, end_year, cache_max_age_hours=bls_ttl)
    nfp_level, statuses["CES0000000001"] = _load_bls_monthly("CES0000000001", bls_start, end_year, cache_max_age_hours=bls_ttl)

    pce_idx, statuses["PCEPILFE"] = _load_fred_monthly("PCEPILFE", cache_max_age_hours=fred_ttl)
    ppi_idx, statuses["PPIFIS"] = _load_fred_monthly("PPIFIS", cache_max_age_hours=fred_ttl)
    core_cpi_fred, statuses["CPILFESL"] = _load_fred_monthly("CPILFESL", cache_max_age_hours=fred_ttl)
    unrate_lvl, statuses["UNRATE"] = _load_fred_monthly("UNRATE", cache_max_age_hours=fred_ttl)
    wages_idx, statuses["CES0500000003"] = _load_fred_monthly("CES0500000003", cache_max_age_hours=fred_ttl)
    retail_idx, statuses["RSAFS"] = _load_fred_monthly("RSAFS", cache_max_age_hours=fred_ttl)
    gdp_qoq, statuses["A191RL1Q225SBEA"] = _load_fred_monthly("A191RL1Q225SBEA", cache_max_age_hours=fred_ttl)
    taru, statuses["DFEDTARU"] = _load_fred_daily("DFEDTARU", cache_max_age_hours=fred_ttl)
    tarl, statuses["DFEDTARL"] = _load_fred_daily("DFEDTARL", cache_max_age_hours=fred_ttl)

    fred_monthly_map: dict[str, dict] = {
        "PPIFIS": ppi_idx,
        "CPILFESL": core_cpi_fred or core_cpi_bls,
        "UNRATE": unrate_lvl,
        "CES0500000003": wages_idx,
        "RSAFS": retail_idx,
        "A191RL1Q225SBEA": gdp_qoq,
        "PCEPILFE": pce_idx,
    }

    df = _append_additional_macro_events(df, fred_monthly_map, now_utc=now_utc)
    # Dedup persisten per (event_name, timestamp date) menjaga idempotensi lintas-run
    df["_dedup_day"] = df["timestamp"].dt.strftime("%Y-%m-%d")
    df = df.drop_duplicates(subset=["name", "_dedup_day"], keep="last").drop(columns=["_dedup_day"])
    df = df.sort_values("timestamp").reset_index(drop=True)

    print(
        f"[Calendar] FedFOMC={len(official_fomc)} | BEA={len(official_bea)} | FairEconomy={len(faireconomy_rows)} | "
        f"BLS={ {k: statuses[k] for k in ('CUSR0000SA0','CUSR0000SA0L1E','CES0000000001')} }"
    )

    enriched_records: list[dict] = []
    last_fomc_actual: float | None = None

    for _, row in df.iterrows():
        name = str(row["name"]).strip()
        ts = row["timestamp"]
        currency = row.get("currency") or "USD"
        impact = str(row.get("impact") or "MEDIUM").upper()
        year, month = int(ts.year), int(ts.month)

        params = EVENT_PARAMS.get(name, {"unit": "%", "std_dev": 0.5})
        std = float(params["std_dev"])

        official_src = row.get("_official_source") if pd.notna(row.get("_official_source")) else None
        consensus_fc = row.get("_consensus_forecast") if pd.notna(row.get("_consensus_forecast")) else None
        consensus_prev = row.get("_consensus_previous") if pd.notna(row.get("_consensus_previous")) else None
        if consensus_fc is None and pd.notna(row.get("forecast")) and row.get("forecast_source") == "faireconomy_ff":
            consensus_fc = float(row["forecast"])

        actual: float | None = None
        previous: float | None = float(consensus_prev) if consensus_prev is not None else None
        source = "unavailable"
        is_future_event = ts > now_utc

        data_year, data_month = _shift_ym(year, month, -1)
        prev_year, prev_month = _shift_ym(data_year, data_month, -1)

        if is_future_event:
            source = str(official_src) if official_src else "simulated"
        elif name in EVENT_SERIES:
            series_id = EVENT_SERIES[name]
            meta = SERIES_REGISTRY[series_id]
            if series_id == "CUSR0000SA0":
                actual = _mom_pct(cpi_bls, data_year, data_month)
                if actual is not None:
                    previous = _mom_pct(cpi_bls, prev_year, prev_month)
            elif series_id == "CES0000000001":
                val = nfp_level.get((data_year, data_month))
                if val is not None:
                    actual = val / meta["scale"]
                pval = nfp_level.get((prev_year, prev_month))
                if pval is not None:
                    previous = pval / meta["scale"]
            elif series_id == "CPILFESL":
                cmap = core_cpi_fred or core_cpi_bls
                actual = _mom_pct(cmap, data_year, data_month)
                if actual is not None:
                    previous = _mom_pct(cmap, prev_year, prev_month)
                    source = "fred_csv:CPILFESL" if core_cpi_fred else "bls_api_v2:CUSR0000SA0L1E"
            elif series_id == "UNRATE":
                actual = unrate_lvl.get((data_year, data_month))
                if actual is not None:
                    previous = unrate_lvl.get((prev_year, prev_month))
            elif series_id == "A191RL1Q225SBEA":
                qy, qm = _shift_ym(year, month, -3)
                pqy, pqm = _shift_ym(qy, qm, -3)
                actual = gdp_qoq.get((qy, qm))
                if actual is not None:
                    previous = gdp_qoq.get((pqy, pqm))
            else:
                smap = fred_monthly_map.get(series_id, {})
                actual = _mom_pct(smap, data_year, data_month)
                if actual is not None:
                    previous = _mom_pct(smap, prev_year, prev_month)

            if actual is not None:
                if source == "unavailable":
                    source = f"{meta['source']}:{series_id}"
            else:
                source = str(official_src) if official_src else "simulated"

        elif name == "CPI y/y":
            cmap = cpi_bls
            actual = _yoy_pct(cmap, data_year, data_month)
            if actual is not None:
                previous = _yoy_pct(cmap, prev_year, prev_month)
                source = "bls_api_v2:CUSR0000SA0"
            else:
                source = str(official_src) if official_src else "simulated"
        elif name == "Core CPI y/y":
            cmap = core_cpi_fred or core_cpi_bls
            actual = _yoy_pct(cmap, data_year, data_month)
            if actual is not None:
                previous = _yoy_pct(cmap, prev_year, prev_month)
                source = "fred_csv:CPILFESL" if core_cpi_fred else "bls_api_v2:CUSR0000SA0L1E"
            else:
                source = str(official_src) if official_src else "simulated"
        elif name == FOMC_EVENT_NAME or "Federal Funds" in name:
            upper = _fomc_value_for_meeting(taru, ts, now_utc)
            lower = _fomc_value_for_meeting(tarl, ts, now_utc)
            if upper is not None and lower is not None:
                actual = upper
                if last_fomc_actual is not None:
                    previous = last_fomc_actual
                else:
                    prev_ts = ts - pd.Timedelta(days=45)
                    previous = _fomc_value_for_meeting(taru, prev_ts, now_utc)
                last_fomc_actual = actual
                source = "fred_csv:DFEDTARU"
            else:
                if last_fomc_actual is not None and previous is None:
                    previous = last_fomc_actual
                source = str(official_src) if official_src else "simulated"
        else:
            # Event tambahan non-seri (mis. FOMC Press Conference, Unemployment Claims FairEconomy)
            source = str(official_src) if official_src else "simulated"

        actual = None if actual is None else round(float(actual), 4)
        previous = None if previous is None else round(float(previous), 4)
        forecast = None if consensus_fc is None else round(float(consensus_fc), 4)
        forecast_source = "faireconomy_ff" if forecast is not None else "unavailable"

        is_official_future = bool(official_src) and actual is None

        # Jaga data historis nyata dari base DB bila sumber eksternal sementara throttle/kosong.
        base_act = row.get("_base_actual")
        base_prev = row.get("_base_previous")
        base_src = row.get("_base_source")
        base_sim = row.get("_base_is_simulated")
        if (
            actual is None
            and not is_future_event
            and not is_official_future
            and pd.notna(base_act)
            and not bool(base_sim)
            and str(base_src or "").strip().lower() not in ("", "simulated", "unavailable")
        ):
            actual = round(float(base_act), 4)
            if previous is None and pd.notna(base_prev):
                previous = round(float(base_prev), 4)
            source = str(base_src)

        if actual is None and not is_official_future:
            # Baris placeholder tanpa rilis resmi maupun actual -> wajib murni null
            is_simulated = True
            forecast = None
            previous = None
            surprise_val = None
            z_score = None
            forecast_source = "unavailable"
            surprise_method = "unavailable"
            source = "simulated"
        elif actual is None and is_official_future:
            # Jadwal resmi mendatang (Federal Reserve / BEA / FairEconomy)
            is_simulated = False
            surprise_val = None
            z_score = None
            surprise_method = "unavailable"
        else:
            is_simulated = False
            if forecast is not None:
                surprise_val = round(actual - forecast, 4)
                z_score = round(surprise_val / std, 4) if std > 0 else None
                surprise_method = "actual_minus_forecast"
            elif previous is not None:
                surprise_val = round(actual - previous, 4)
                z_score = round(surprise_val / std, 4) if std > 0 else None
                surprise_method = "actual_minus_previous"
            else:
                surprise_val = None
                z_score = None
                surprise_method = "unavailable"

        enriched_records.append(
            {
                "timestamp_utc": ts.strftime("%Y-%m-%d %H:%M:%S+00:00"),
                "currency": currency,
                "event_name": name,
                "impact": impact,
                "actual": actual,
                "forecast": forecast,
                "previous": previous,
                "surprise_val": surprise_val,
                "z_score": z_score,
                "historical_std_dev": std,
                "source": source,
                "forecast_source": forecast_source,
                "surprise_method": surprise_method,
                "is_simulated": is_simulated,
            }
        )

    df_enriched = pd.DataFrame(enriched_records)
    if output_path:
        df_enriched.to_csv(output_path, index=False)
    try:
        from src.db import upsert_economic_calendar_df

        db_cal = upsert_economic_calendar_df(df_enriched)
        if db_cal.get("releases", 0) > 0:
            print(
                f"[DB] Upserted calendar ke PostgreSQL: {db_cal['releases']} releases, "
                f"{db_cal['revisions']} revisions."
            )
    except Exception as exc:  # noqa: BLE001
        print(f"[DB] Peringatan: gagal sinkron kalender ke PostgreSQL: {exc}")

    n_real = int((~df_enriched["is_simulated"]).sum())
    print(
        f"[Calendar] Enriched calendar saved: {output_path} "
        f"({len(df_enriched)} events, {n_real} real/scheduled, {len(df_enriched) - n_real} simulated)."
    )
    return df_enriched


def has_pending_released_event(
    calendar_csv: str = "data/raw/calendar/economic_calendar_enriched.csv",
    lookback_days: int = 14,
) -> bool:
    """True bila ada event HIGH-impact yang jadwal rilisnya sudah lewat namun actual masih kosong."""
    if not os.path.exists(calendar_csv):
        return False
    try:
        df = pd.read_csv(calendar_csv)
    except Exception:
        return False
    if "timestamp_utc" not in df.columns or "actual" not in df.columns:
        return False
    ts = pd.to_datetime(df["timestamp_utc"], utc=True, errors="coerce")
    now = pd.Timestamp.now(tz="UTC")
    cutoff = now - pd.Timedelta(days=lookback_days)
    is_high = df["impact"].astype(str).str.upper() == "HIGH" if "impact" in df.columns else True
    pending = df[is_high & (ts <= now) & (ts >= cutoff) & df["actual"].isna()]
    return len(pending) > 0


def write_calendar_provenance(
    calendar_csv: str = "data/raw/calendar/economic_calendar_enriched.csv",
    output_path: str = "data/processed/provenance.json",
) -> dict:
    """Write the calendar entry of the provenance manifest (merged by sync)."""
    df = pd.read_csv(calendar_csv)
    has_fc = bool(df["forecast"].notna().any()) if "forecast" in df.columns else False
    manifest = {
        "artifact": calendar_csv,
        "source": "federalreserve.gov + bea.gov + faireconomy_ff + bls_api_v2 + fred_csv (keyless)",
        "generated_at": utc_now(),
        "as_of": utc_now(),
        "is_simulated": bool(df["is_simulated"].all()) if "is_simulated" in df.columns else False,
        "rows": int(len(df)),
        "rows_real": int((~df["is_simulated"]).sum()) if "is_simulated" in df.columns else 0,
        "forecast_available": has_fc,
        "forecast_source": "faireconomy_ff" if has_fc else "unavailable",
        "surprise_method": "actual_minus_forecast_or_previous",
        "details": {
            "series": {
                sid: {"source": meta["source"], "label": meta["label"]}
                for sid, meta in SERIES_REGISTRY.items()
            }
        },
    }
    return manifest


if __name__ == "__main__":
    cfg = load_config()
    raw = cfg["data"]["calendar_file_raw"]
    out = cfg["data"]["calendar_file_complete"]
    enrich_economic_calendar(raw, out)
