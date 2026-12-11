"""Penyimpanan permanen pasangan Prediksi vs Aktual (Stage 1 Makro & Stage 2 XAU/USD).

Menyimpan seluruh catatan Out-of-Sample Walk-Forward historis plus catatan Live
pra-rilis tanpa pemotongan ke dalam format siap riset:
- ``macro_pred_vs_actual.csv`` & ``macro_pred_vs_actual.jsonl``
- ``xau_pred_vs_actual.csv`` & ``xau_pred_vs_actual.jsonl``
- ``live_forecast_snapshots.jsonl`` (append-only setiap kali forecaster berjalan)

Menjamin prinsip anti-overwrite: prediksi Live yang sudah ter-grade terhadap angka
aktual TIDAK pernah ditimpa oleh run berikutnya.
"""

from __future__ import annotations

import csv
import io
import json
import math
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

DEFAULT_ARCHIVE_DIR = "data/processed/forecast_archive"

MACRO_ARCHIVE_COLUMNS: list[str] = [
    "record_id",
    "source",
    "status",
    "event_code",
    "release_date",
    "release_timestamp_utc",
    "model_name",
    "unit",
    "previous_value",
    "predicted_p10",
    "predicted_p25",
    "predicted_p50",
    "predicted_p75",
    "predicted_p90",
    "fomc_prob_cut",
    "fomc_prob_hold",
    "fomc_prob_hike",
    "fomc_predicted_action",
    "actual_value",
    "actual_class",
    "abs_error",
    "signed_error",
    "baseline_abs_error",
    "within_80_interval",
    "direction_hit",
    "forecast_saved_at_utc",
    "graded_at_utc",
]

XAU_ARCHIVE_COLUMNS: list[str] = [
    "record_id",
    "source",
    "status",
    "event_code",
    "release_date",
    "release_timestamp_utc",
    "model_name",
    "reference_spot_usd",
    "pred_pips_p10",
    "pred_pips_p25",
    "pred_pips_p50",
    "pred_pips_p75",
    "pred_pips_p90",
    "pred_bps_p50",
    "pred_range_pips",
    "pred_range_bps",
    "volatility_regime",
    "beta_pips_per_sigma",
    "actual_pips",
    "actual_range_pips",
    "actual_bps",
    "actual_range_bps",
    "abs_error_pips",
    "signed_error_pips",
    "range_abs_error_pips",
    "within_80_interval",
    "direction_hit",
    "forecast_saved_at_utc",
    "graded_at_utc",
]


def _now_utc_iso(now_utc: datetime | None = None) -> str:
    dt = now_utc or datetime.now(timezone.utc)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    else:
        dt = dt.astimezone(timezone.utc)
    return dt.isoformat()


def _clean_val(val: Any) -> Any:
    if val is None:
        return None
    if isinstance(val, (np.bool_, bool)):
        return bool(val)
    if isinstance(val, (np.integer, int)):
        return int(val)
    if isinstance(val, (np.floating, float)):
        f = float(val)
        return f if math.isfinite(f) else None
    if isinstance(val, str):
        s = val.strip()
        return s if s != "" else None
    try:
        if pd.isna(val):
            return None
    except (TypeError, ValueError):
        pass
    return val


def _to_float(val: Any) -> float | None:
    cleaned = _clean_val(val)
    if cleaned is None or isinstance(cleaned, bool):
        return None
    try:
        f = float(cleaned)
        return f if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


def _sanitize_record(rec: dict[str, Any], columns: list[str]) -> dict[str, Any]:
    return {col: _clean_val(rec.get(col)) for col in columns}


def _read_jsonl_by_id(path: Path, columns: list[str]) -> dict[str, dict[str, Any]]:
    records: dict[str, dict[str, Any]] = {}
    if not path.exists():
        return records
    try:
        with open(path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    raw = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(raw, dict) and raw.get("record_id"):
                    clean = _sanitize_record(raw, columns)
                    records[str(clean["record_id"])] = clean
    except OSError:
        return records
    return records


def _sort_records(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return sorted(
        rows,
        key=lambda r: (
            str(r.get("release_timestamp_utc") or r.get("release_date") or ""),
            str(r.get("source") or ""),
            str(r.get("event_code") or ""),
        ),
    )


def _write_jsonl(path: Path, rows: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        for row in rows:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")


def _write_csv(path: Path, rows: list[dict[str, Any]], columns: list[str]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=columns, extrasaction="ignore")
        writer.writeheader()
        for row in rows:
            writer.writerow({c: ("" if row.get(c) is None else row.get(c)) for c in columns})


def _count_lines(path: Path) -> int:
    if not path.exists():
        return 0
    try:
        with open(path, "r", encoding="utf-8") as f:
            return sum(1 for line in f if line.strip())
    except OSError:
        return 0


def _macro_direction_hit(
    event_code: str,
    actual_val: float,
    previous_val: float | None,
    pred_p50: float | None,
    actual_class: str | None = None,
    fomc_predicted_action: str | None = None,
) -> bool | None:
    if event_code == "fomc" and actual_class and fomc_predicted_action:
        return bool(str(actual_class).strip().lower() == str(fomc_predicted_action).strip().lower())
    if previous_val is None or pred_p50 is None:
        return None
    act_delta = actual_val - previous_val
    if abs(act_delta) <= 1e-9:
        return None
    return bool(np.sign(act_delta) == np.sign(pred_p50 - previous_val))


def _seed_archive_from_db_if_needed(
    archive_dir: str | Path,
    dataset: str,
    columns: list[str],
    existing_by_id: dict[str, dict[str, Any]],
) -> dict[str, dict[str, Any]]:
    if existing_by_id or str(archive_dir) != DEFAULT_ARCHIVE_DIR:
        return existing_by_id
    try:
        from src.db import is_db_configured, load_archive_rows_from_db

        if not is_db_configured():
            return existing_by_id
        db_rows = load_archive_rows_from_db(dataset=dataset)
        if not db_rows:
            return existing_by_id
        merged: dict[str, dict[str, Any]] = {}
        for row in db_rows:
            rec_id = row.get("record_id")
            if rec_id:
                merged[str(rec_id)] = _sanitize_record(row, columns)
        return merged
    except Exception:  # noqa: BLE001
        return existing_by_id


def sync_forecast_archive(
    archive_dir: str | Path,
    panel: pd.DataFrame,
    upcoming_forecasts: list[dict[str, Any]],
    full_macro_oos: list[dict[str, Any]],
    full_xau_oos: list[dict[str, Any]],
    now_utc: datetime | None = None,
    write_files: bool = True,
) -> dict[str, Any]:
    """Sinkronkan seluruh pasangan Prediksi vs Aktual (OOS historis + Live) secara permanen."""
    base_dir = Path(archive_dir)
    if write_files:
        base_dir.mkdir(parents=True, exist_ok=True)
    now_iso = _now_utc_iso(now_utc)

    macro_jsonl_path = base_dir / "macro_pred_vs_actual.jsonl"
    macro_csv_path = base_dir / "macro_pred_vs_actual.csv"
    xau_jsonl_path = base_dir / "xau_pred_vs_actual.jsonl"
    xau_csv_path = base_dir / "xau_pred_vs_actual.csv"
    snapshots_path = base_dir / "live_forecast_snapshots.jsonl"

    macro_by_id = _read_jsonl_by_id(macro_jsonl_path, MACRO_ARCHIVE_COLUMNS) if write_files else {}
    xau_by_id = _read_jsonl_by_id(xau_jsonl_path, XAU_ARCHIVE_COLUMNS) if write_files else {}
    macro_by_id = _seed_archive_from_db_if_needed(archive_dir, "macro", MACRO_ARCHIVE_COLUMNS, macro_by_id)
    xau_by_id = _seed_archive_from_db_if_needed(archive_dir, "xau", XAU_ARCHIVE_COLUMNS, xau_by_id)

    # 1. Upsert seluruh catatan OOS Walk-Forward historis (tanpa pemotongan)
    for rec in full_macro_oos:
        code = str(rec.get("event_code") or "").lower()
        rel_ts = str(rec.get("release_timestamp_utc") or "")
        rdate = str(rec.get("release_date") or rel_ts[:10])
        if not code or not rdate:
            continue
        rec_id = f"oos_walk_forward:{code}:{rdate}"
        act = _to_float(rec.get("actual_value"))
        prev = _to_float(rec.get("previous_value"))
        p50 = _to_float(rec.get("predicted_p50"))
        signed_err = round(act - p50, 4) if (act is not None and p50 is not None) else None
        base_err = (
            round(abs(act), 4)
            if code == "fomc" and act is not None
            else (round(abs(act - prev), 4) if (act is not None and prev is not None) else None)
        )
        row = _sanitize_record(
            {
                **rec,
                "record_id": rec_id,
                "source": "oos_walk_forward",
                "status": "graded",
                "event_code": code,
                "release_date": rdate,
                "signed_error": rec.get("signed_error") if rec.get("signed_error") is not None else signed_err,
                "baseline_abs_error": rec.get("baseline_abs_error") if rec.get("baseline_abs_error") is not None else base_err,
                "forecast_saved_at_utc": rec.get("forecast_saved_at_utc") or now_iso,
                "graded_at_utc": rec.get("graded_at_utc") or now_iso,
            },
            MACRO_ARCHIVE_COLUMNS,
        )
        macro_by_id[rec_id] = row

    for rec in full_xau_oos:
        code = str(rec.get("event_code") or "").lower()
        rel_ts = str(rec.get("release_timestamp_utc") or "")
        rdate = str(rec.get("release_date") or rel_ts[:10])
        if not code or not rdate:
            continue
        rec_id = f"oos_walk_forward:{code}:{rdate}"
        act_p = _to_float(rec.get("actual_pips"))
        pred_p50 = _to_float(rec.get("pred_p50"))
        act_r = _to_float(rec.get("actual_range_pips"))
        pred_r = _to_float(rec.get("pred_range_pips"))
        row = _sanitize_record(
            {
                "record_id": rec_id,
                "source": "oos_walk_forward",
                "status": "graded",
                "event_code": code,
                "release_date": rdate,
                "release_timestamp_utc": rel_ts,
                "model_name": rec.get("model_name"),
                "reference_spot_usd": rec.get("reference_spot_usd"),
                "pred_pips_p10": rec.get("pred_p10"),
                "pred_pips_p25": rec.get("pred_p25"),
                "pred_pips_p50": pred_p50,
                "pred_pips_p75": rec.get("pred_p75"),
                "pred_pips_p90": rec.get("pred_p90"),
                "pred_bps_p50": rec.get("pred_bps_p50"),
                "pred_range_pips": pred_r,
                "pred_range_bps": rec.get("pred_range_bps"),
                "volatility_regime": rec.get("volatility_regime"),
                "beta_pips_per_sigma": rec.get("beta_pips_per_sigma"),
                "actual_pips": act_p,
                "actual_range_pips": act_r,
                "actual_bps": rec.get("actual_bps"),
                "actual_range_bps": rec.get("actual_range_bps"),
                "abs_error_pips": rec.get("abs_error_pips"),
                "signed_error_pips": (
                    rec.get("signed_error_pips")
                    if rec.get("signed_error_pips") is not None
                    else (round(act_p - pred_p50, 1) if (act_p is not None and pred_p50 is not None) else None)
                ),
                "range_abs_error_pips": (
                    rec.get("range_abs_error_pips")
                    if rec.get("range_abs_error_pips") is not None
                    else (round(abs(act_r - pred_r), 1) if (act_r is not None and pred_r is not None) else None)
                ),
                "within_80_interval": rec.get("within_80_interval"),
                "direction_hit": rec.get("direction_hit"),
                "forecast_saved_at_utc": rec.get("forecast_saved_at_utc") or now_iso,
                "graded_at_utc": rec.get("graded_at_utc") or now_iso,
            },
            XAU_ARCHIVE_COLUMNS,
        )
        xau_by_id[rec_id] = row

    # 2. Bangun lookup rilis aktual dari panel untuk auto-grading record Live yang masih pending
    macro_real_lookup: dict[tuple[str, str], dict[str, Any]] = {}
    xau_real_lookup: dict[tuple[str, str], dict[str, Any]] = {}
    if not panel.empty:
        hist_macro = panel[(~panel["is_upcoming"]) & panel["target_value"].notna()]
        for _, row in hist_macro.iterrows():
            key = (str(row["event_code"]).lower(), str(row["release_ts"].date()))
            macro_real_lookup[key] = {
                "actual_value": float(row["target_value"]),
                "previous_value": _to_float(row.get("previous_value")),
                "actual_class": _clean_val(row.get("target_class")),
                "release_timestamp_utc": row["release_ts"].isoformat(),
            }
            act_pips = _to_float(row.get("xau_release_pips"))
            act_rng = _to_float(row.get("xau_release_range_pips"))
            if act_pips is not None and act_rng is not None:
                xau_real_lookup[key] = {
                    "actual_pips": round(act_pips, 1),
                    "actual_range_pips": round(act_rng, 1),
                    "actual_bps": _to_float(row.get("xau_release_bps")),
                    "actual_range_bps": _to_float(row.get("xau_release_range_bps")),
                    "release_timestamp_utc": row["release_ts"].isoformat(),
                }

    # 3. Auto-grade pending Live records TANPA mengubah nilai prediksi pra-rilis
    for rec_id, item in list(macro_by_id.items()):
        if item.get("source") != "live" or item.get("status") == "graded":
            continue
        code = str(item.get("event_code") or "").lower()
        rdate = str(item.get("release_date") or "")
        match = macro_real_lookup.get((code, rdate))
        if not match:
            continue
        act = match["actual_value"]
        prev = _to_float(item.get("previous_value"))
        if prev is None:
            prev = match["previous_value"]
        p50 = _to_float(item.get("predicted_p50"))
        p10 = _to_float(item.get("predicted_p10"))
        p90 = _to_float(item.get("predicted_p90"))
        act_cls = match["actual_class"]

        item["actual_value"] = round(act, 4)
        item["actual_class"] = act_cls
        item["previous_value"] = round(prev, 4) if prev is not None else None
        item["abs_error"] = round(abs(act - p50), 4) if p50 is not None else None
        item["signed_error"] = round(act - p50, 4) if p50 is not None else None
        item["baseline_abs_error"] = (
            round(abs(act), 4)
            if code == "fomc"
            else (round(abs(act - prev), 4) if prev is not None else None)
        )
        if code == "fomc" and act_cls and item.get("fomc_predicted_action"):
            item["within_80_interval"] = bool(
                (p10 is not None and p90 is not None and p10 <= act <= p90)
                or str(act_cls).lower() == str(item.get("fomc_predicted_action")).lower()
            )
        elif p10 is not None and p90 is not None:
            item["within_80_interval"] = bool(p10 <= act <= p90)
        item["direction_hit"] = _macro_direction_hit(
            code,
            act,
            prev,
            p50,
            actual_class=str(act_cls) if act_cls is not None else None,
            fomc_predicted_action=item.get("fomc_predicted_action"),
        )
        item["status"] = "graded"
        item["graded_at_utc"] = now_iso
        macro_by_id[rec_id] = _sanitize_record(item, MACRO_ARCHIVE_COLUMNS)

    for rec_id, item in list(xau_by_id.items()):
        if item.get("source") != "live" or item.get("status") == "graded":
            continue
        code = str(item.get("event_code") or "").lower()
        rdate = str(item.get("release_date") or "")
        match = xau_real_lookup.get((code, rdate))
        if not match:
            continue
        act_p = match["actual_pips"]
        act_r = match["actual_range_pips"]
        pred_p50 = _to_float(item.get("pred_pips_p50"))
        pred_p10 = _to_float(item.get("pred_pips_p10"))
        pred_p90 = _to_float(item.get("pred_pips_p90"))
        pred_r = _to_float(item.get("pred_range_pips"))

        item["actual_pips"] = act_p
        item["actual_range_pips"] = act_r
        item["actual_bps"] = round(match["actual_bps"], 2) if match.get("actual_bps") is not None else None
        item["actual_range_bps"] = (
            round(match["actual_range_bps"], 2) if match.get("actual_range_bps") is not None else None
        )
        item["abs_error_pips"] = round(abs(act_p - pred_p50), 1) if pred_p50 is not None else None
        item["signed_error_pips"] = round(act_p - pred_p50, 1) if pred_p50 is not None else None
        item["range_abs_error_pips"] = round(abs(act_r - pred_r), 1) if pred_r is not None else None
        item["within_80_interval"] = (
            bool(pred_p10 <= act_p <= pred_p90)
            if (pred_p10 is not None and pred_p90 is not None)
            else None
        )
        item["direction_hit"] = (
            bool(np.sign(act_p) == np.sign(pred_p50))
            if (abs(act_p) > 1e-6 and pred_p50 is not None and abs(pred_p50) > 1e-6)
            else None
        )
        item["status"] = "graded"
        item["graded_at_utc"] = now_iso
        xau_by_id[rec_id] = _sanitize_record(item, XAU_ARCHIVE_COLUMNS)

    # 4. Rekam prediksi live mendatang (lewati jika sudah graded; append snapshot log)
    snapshots_to_append: list[dict[str, Any]] = []
    for fc in upcoming_forecasts:
        code = str(fc.get("event_code") or "").lower()
        rel_ts = str(fc.get("release_timestamp_utc") or "")
        rdate = rel_ts[:10]
        if not code or not rdate:
            continue

        rec_id = f"live:{code}:{rdate}"
        ev_meta = fc.get("oos_evaluation") or {}
        probs = fc.get("fomc_probabilities") or {}
        xau = fc.get("xau_impact") or {}

        existing_macro = macro_by_id.get(rec_id)
        if not existing_macro or existing_macro.get("status") != "graded":
            saved_at = (
                existing_macro.get("forecast_saved_at_utc")
                if existing_macro and existing_macro.get("forecast_saved_at_utc")
                else now_iso
            )
            macro_by_id[rec_id] = _sanitize_record(
                {
                    "record_id": rec_id,
                    "source": "live",
                    "status": "pending",
                    "event_code": code,
                    "release_date": rdate,
                    "release_timestamp_utc": rel_ts,
                    "model_name": ev_meta.get("selected_model") or "PyTorch_GRU",
                    "unit": fc.get("unit"),
                    "previous_value": fc.get("previous_value"),
                    "predicted_p10": fc.get("predicted_p10"),
                    "predicted_p25": fc.get("predicted_p25"),
                    "predicted_p50": fc.get("predicted_p50"),
                    "predicted_p75": fc.get("predicted_p75"),
                    "predicted_p90": fc.get("predicted_p90"),
                    "fomc_prob_cut": probs.get("cut"),
                    "fomc_prob_hold": probs.get("hold"),
                    "fomc_prob_hike": probs.get("hike"),
                    "fomc_predicted_action": fc.get("fomc_predicted_action"),
                    "forecast_saved_at_utc": saved_at,
                },
                MACRO_ARCHIVE_COLUMNS,
            )

        existing_xau = xau_by_id.get(rec_id)
        if (not existing_xau or existing_xau.get("status") != "graded") and xau:
            saved_at_x = (
                existing_xau.get("forecast_saved_at_utc")
                if existing_xau and existing_xau.get("forecast_saved_at_utc")
                else now_iso
            )
            xau_by_id[rec_id] = _sanitize_record(
                {
                    "record_id": rec_id,
                    "source": "live",
                    "status": "pending",
                    "event_code": code,
                    "release_date": rdate,
                    "release_timestamp_utc": rel_ts,
                    "model_name": xau.get("dl_model_name") or "PyTorch_LSTM",
                    "reference_spot_usd": xau.get("reference_spot_usd"),
                    "pred_pips_p10": xau.get("predicted_pips_p10"),
                    "pred_pips_p25": xau.get("predicted_pips_p25"),
                    "pred_pips_p50": xau.get("predicted_pips_p50"),
                    "pred_pips_p75": xau.get("predicted_pips_p75"),
                    "pred_pips_p90": xau.get("predicted_pips_p90"),
                    "pred_bps_p50": xau.get("predicted_bps_p50"),
                    "pred_range_pips": xau.get("predicted_release_range_pips"),
                    "pred_range_bps": xau.get("predicted_range_bps"),
                    "volatility_regime": xau.get("volatility_regime"),
                    "beta_pips_per_sigma": xau.get("beta_pips_per_sigma"),
                    "forecast_saved_at_utc": saved_at_x,
                },
                XAU_ARCHIVE_COLUMNS,
            )

        snapshots_to_append.append(
            {
                "snapshot_at_utc": now_iso,
                "event_code": code,
                "release_date": rdate,
                "release_timestamp_utc": rel_ts,
                "previous_value": _clean_val(fc.get("previous_value")),
                "macro_model": ev_meta.get("selected_model"),
                "macro_p10": _clean_val(fc.get("predicted_p10")),
                "macro_p25": _clean_val(fc.get("predicted_p25")),
                "macro_p50": _clean_val(fc.get("predicted_p50")),
                "macro_p75": _clean_val(fc.get("predicted_p75")),
                "macro_p90": _clean_val(fc.get("predicted_p90")),
                "fomc_predicted_action": _clean_val(fc.get("fomc_predicted_action")),
                "fomc_probabilities": {k: _clean_val(v) for k, v in probs.items()} if probs else None,
                "xau_model": xau.get("dl_model_name"),
                "reference_spot_usd": _clean_val(xau.get("reference_spot_usd")),
                "xau_pips_p10": _clean_val(xau.get("predicted_pips_p10")),
                "xau_pips_p50": _clean_val(xau.get("predicted_pips_p50")),
                "xau_pips_p90": _clean_val(xau.get("predicted_pips_p90")),
                "xau_bps_p50": _clean_val(xau.get("predicted_bps_p50")),
                "xau_range_pips": _clean_val(xau.get("predicted_release_range_pips")),
                "xau_range_bps": _clean_val(xau.get("predicted_range_bps")),
                "volatility_regime": _clean_val(xau.get("volatility_regime")),
                "beta_pips_per_sigma": _clean_val(xau.get("beta_pips_per_sigma")),
            }
        )

    if write_files and snapshots_to_append:
        with open(snapshots_path, "a", encoding="utf-8") as f:
            for snap in snapshots_to_append:
                f.write(json.dumps(snap, ensure_ascii=False) + "\n")

    macro_rows = _sort_records(list(macro_by_id.values()))
    xau_rows = _sort_records(list(xau_by_id.values()))
    if write_files:
        _write_jsonl(macro_jsonl_path, macro_rows)
        _write_csv(macro_csv_path, macro_rows, MACRO_ARCHIVE_COLUMNS)
        _write_jsonl(xau_jsonl_path, xau_rows)
        _write_csv(xau_csv_path, xau_rows, XAU_ARCHIVE_COLUMNS)

    try:
        from src.db import is_db_configured, sync_forecast_archive_to_db

        if is_db_configured() and str(archive_dir) == DEFAULT_ARCHIVE_DIR:
            sync_forecast_archive_to_db(macro_rows, xau_rows)
    except Exception as exc:  # noqa: BLE001
        print(f"[DB] Peringatan: gagal sinkron forecast_archive ke PostgreSQL: {exc}")

    return {
        "archive_dir": str(base_dir),
        "macro_csv": str(macro_csv_path),
        "xau_csv": str(xau_csv_path),
        "snapshots_jsonl": str(snapshots_path),
        "macro_total_rows": len(macro_rows),
        "macro_graded_rows": sum(1 for r in macro_rows if r.get("status") == "graded"),
        "macro_live_graded_rows": sum(
            1 for r in macro_rows if r.get("source") == "live" and r.get("status") == "graded"
        ),
        "macro_live_pending_rows": sum(
            1 for r in macro_rows if r.get("source") == "live" and r.get("status") == "pending"
        ),
        "xau_total_rows": len(xau_rows),
        "xau_graded_rows": sum(1 for r in xau_rows if r.get("status") == "graded"),
        "xau_live_graded_rows": sum(
            1 for r in xau_rows if r.get("source") == "live" and r.get("status") == "graded"
        ),
        "xau_live_pending_rows": sum(
            1 for r in xau_rows if r.get("source") == "live" and r.get("status") == "pending"
        ),
        "snapshots_total_rows": _count_lines(snapshots_path),
        "updated_at_utc": now_iso,
    }


def _filter_archive_rows(
    archive_dir: str | Path,
    dataset: str = "macro",
    source: str = "all",
    event_code: str = "all",
) -> tuple[list[dict[str, Any]], list[str]]:
    ds = dataset.strip().lower()
    if ds == "xau":
        columns = XAU_ARCHIVE_COLUMNS
        jsonl_path = Path(archive_dir) / "xau_pred_vs_actual.jsonl"
    else:
        ds = "macro"
        columns = MACRO_ARCHIVE_COLUMNS
        jsonl_path = Path(archive_dir) / "macro_pred_vs_actual.jsonl"

    if str(archive_dir) == DEFAULT_ARCHIVE_DIR:
        try:
            from src.db import is_db_configured, load_archive_rows_from_db

            if is_db_configured():
                db_rows = load_archive_rows_from_db(
                    dataset=ds, source=source, event_code=event_code
                )
                if db_rows is not None:
                    return db_rows, columns
        except Exception as exc:  # noqa: BLE001
            print(f"[DB] Fallback ke JSONL untuk load archive ({ds}): {exc}")

    rows = list(_read_jsonl_by_id(jsonl_path, columns).values())
    rows = _sort_records(rows)

    src = source.strip().lower()
    if src in ("live", "oos_walk_forward"):
        rows = [r for r in rows if str(r.get("source") or "").lower() == src]

    ev = event_code.strip().lower()
    if ev == "core_pce":
        ev = "pce"
    if ev in ("nfp", "cpi", "pce", "fomc"):
        rows = [r for r in rows if str(r.get("event_code") or "").lower() == ev]

    return rows, columns


def export_archive_csv(
    archive_dir: str | Path = DEFAULT_ARCHIVE_DIR,
    dataset: str = "macro",
    source: str = "all",
    event_code: str = "all",
) -> str:
    """Bangun teks CSV hasil filter dari arsip permanen untuk diunduh langsung."""
    rows, columns = _filter_archive_rows(
        archive_dir=archive_dir,
        dataset=dataset,
        source=source,
        event_code=event_code,
    )
    buf = io.StringIO()
    writer = csv.DictWriter(buf, fieldnames=columns, extrasaction="ignore")
    writer.writeheader()
    for row in rows:
        writer.writerow({c: ("" if row.get(c) is None else row.get(c)) for c in columns})
    return buf.getvalue()


def load_forecast_archive(
    archive_dir: str | Path = DEFAULT_ARCHIVE_DIR,
    dataset: str = "macro",
    source: str = "all",
    event_code: str = "all",
    limit: int = 500,
) -> dict[str, Any]:
    """Muat ringkasan dan baris arsip Prediksi vs Aktual dengan filter opsional."""
    ds = "xau" if dataset.strip().lower() == "xau" else "macro"
    rows, columns = _filter_archive_rows(
        archive_dir=archive_dir,
        dataset=ds,
        source=source,
        event_code=event_code,
    )

    graded = [r for r in rows if r.get("status") == "graded"]
    pending = [r for r in rows if r.get("status") != "graded"]
    cov_vals = [bool(r["within_80_interval"]) for r in graded if r.get("within_80_interval") is not None]
    dir_vals = [bool(r["direction_hit"]) for r in graded if r.get("direction_hit") is not None]
    err_key = "abs_error_pips" if ds == "xau" else "abs_error"
    err_vals = [_to_float(r.get(err_key)) for r in graded]
    valid_errs = [e for e in err_vals if e is not None]

    eff_limit = max(1, min(int(limit), 5000))
    sliced = rows[-eff_limit:]

    return {
        "status": "ok",
        "dataset": ds,
        "source_filter": source,
        "event_filter": event_code,
        "columns": columns,
        "total_rows": len(rows),
        "returned_rows": len(sliced),
        "summary": {
            "graded_count": len(graded),
            "pending_count": len(pending),
            "within_80_coverage_pct": round(sum(cov_vals) / len(cov_vals) * 100.0, 1) if cov_vals else None,
            "direction_hit_rate_pct": round(sum(dir_vals) / len(dir_vals) * 100.0, 1) if dir_vals else None,
            "mae": round(float(np.mean(valid_errs)), 4 if ds == "macro" else 1) if valid_errs else None,
        },
        "snapshots_total_rows": _count_lines(Path(archive_dir) / "live_forecast_snapshots.jsonl"),
        "rows": sliced,
    }


def build_scoreboard_from_archive(
    scoreboard_path: str | Path,
    panel: pd.DataFrame,
    previous_upcoming: list[dict[str, Any]],
    oos_recent_records: list[dict[str, Any]] | None = None,
    now_utc: datetime | None = None,
) -> dict[str, Any]:
    """Sentralisasi live grading & scoreboard JSON (dipakai oleh train & fast inference)."""
    sb_path = Path(scoreboard_path)
    existing: dict[str, Any] = {"pending": {}, "live_graded": [], "recent_oos_records": []}
    if sb_path.exists():
        try:
            with open(sb_path, "r", encoding="utf-8") as f:
                loaded = json.load(f)
                if isinstance(loaded, dict):
                    existing["pending"] = loaded.get("pending") or {}
                    existing["live_graded"] = loaded.get("live_graded") or []
                    existing["recent_oos_records"] = loaded.get("recent_oos_records") or []
        except (OSError, json.JSONDecodeError):
            pass

    pending = dict(existing["pending"])
    live_graded = list(existing["live_graded"])
    now_iso = _now_utc_iso(now_utc)

    real_lookup: dict[tuple[str, str], dict[str, Any]] = {}
    if not panel.empty:
        for _, row in panel[~panel["is_upcoming"] & panel["target_value"].notna()].iterrows():
            real_lookup[(str(row["event_code"]), str(row["release_ts"].date()))] = {
                "actual_value": float(row["target_value"]),
                "previous_value": float(_to_float(row.get("previous_value")) or 0.0),
                "actual_class": row.get("target_class"),
                "release_timestamp_utc": row["release_ts"].isoformat(),
            }

    graded_keys = {(str(r.get("event_code")), str(r.get("release_date"))) for r in live_graded}
    still_pending: dict[str, dict[str, Any]] = {}
    for pkey, pitem in pending.items():
        code, rdate = str(pitem.get("event_code")), str(pitem.get("release_date"))
        match = real_lookup.get((code, rdate))
        if match and (code, rdate) not in graded_keys:
            p50 = float(_to_float(pitem.get("predicted_p50")) or 0.0)
            p10 = float(_to_float(pitem.get("predicted_p10")) if pitem.get("predicted_p10") is not None else p50)
            p90 = float(_to_float(pitem.get("predicted_p90")) if pitem.get("predicted_p90") is not None else p50)
            act, prev = match["actual_value"], match["previous_value"]
            live_graded.append(
                {
                    "event_code": code,
                    "release_date": rdate,
                    "release_timestamp_utc": match["release_timestamp_utc"],
                    "actual_value": round(act, 4),
                    "previous_value": round(prev, 4),
                    "predicted_p50": round(p50, 4),
                    "predicted_p10": round(p10, 4),
                    "predicted_p90": round(p90, 4),
                    "abs_error": round(abs(act - p50), 4),
                    "within_80_interval": bool(p10 <= act <= p90),
                    "direction_hit": _macro_direction_hit(
                        code,
                        act,
                        prev,
                        p50,
                        actual_class=str(match.get("actual_class")) if match.get("actual_class") else None,
                        fomc_predicted_action=pitem.get("fomc_predicted_action"),
                    ),
                    "graded_at_utc": now_iso,
                    "source": "live",
                }
            )
            graded_keys.add((code, rdate))
        elif (code, rdate) not in graded_keys:
            still_pending[pkey] = pitem

    for up in previous_upcoming:
        rdate = str(up["release_timestamp_utc"])[:10]
        xau_up = up.get("xau_impact") or {}
        still_pending[f"{up['event_code']}:{rdate}"] = {
            "event_code": up["event_code"],
            "release_date": rdate,
            "release_timestamp_utc": up["release_timestamp_utc"],
            "previous_value": up.get("previous_value"),
            "predicted_p50": up.get("predicted_p50"),
            "predicted_p10": up.get("predicted_p10"),
            "predicted_p25": up.get("predicted_p25"),
            "predicted_p75": up.get("predicted_p75"),
            "predicted_p90": up.get("predicted_p90"),
            "fomc_predicted_action": up.get("fomc_predicted_action"),
            "xau_pred_pips_p50": xau_up.get("predicted_pips_p50"),
            "xau_pred_pips_p10": xau_up.get("predicted_pips_p10"),
            "xau_pred_pips_p90": xau_up.get("predicted_pips_p90"),
            "xau_pred_range_pips": xau_up.get("predicted_release_range_pips"),
            "reference_spot_usd": xau_up.get("reference_spot_usd"),
            "saved_at_utc": now_iso,
        }

    live_graded = sorted(live_graded, key=lambda r: str(r.get("release_timestamp_utc", "")))[-40:]
    effective_recent = (
        list(oos_recent_records)[-20:]
        if oos_recent_records
        else list(existing.get("recent_oos_records") or [])[-20:]
    )
    payload = {
        "updated_at_utc": now_iso,
        "pending": still_pending,
        "live_graded": live_graded,
        "recent_oos_records": effective_recent,
    }
    sb_path.parent.mkdir(parents=True, exist_ok=True)
    with open(sb_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2)
    return {
        "live_graded_count": len(live_graded),
        "live_records": live_graded[-8:],
        "recent_oos_records": effective_recent[-12:],
    }
