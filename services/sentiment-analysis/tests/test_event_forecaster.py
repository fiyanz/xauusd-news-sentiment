"""Tests for Point-in-Time Event Panel, Event Forecaster, Direct XAU/USD Impact & FastAPI endpoints."""

from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd
import torch
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src.models.dl_architectures import MacroSequenceNet, XauEventResponseNet  # noqa: E402
from src.models.dl_event_forecaster import (  # noqa: E402
    XAU_CTX_COLS,
    _aggregate_seed_histories,
    _compute_fomc_class_weights,
    infer_events_from_checkpoints,
)
from src.models.event_forecaster import train_and_forecast_events  # noqa: E402
from src.models.forecast_archive import export_archive_csv, load_forecast_archive, sync_forecast_archive  # noqa: E402
from src.process.event_panel import (  # noqa: E402
    DAILY_MKT_MACRO_COLS,
    DL_STAGE1_CTX_COLS,
    STAGE1_FEATURE_COLS,
    build_daily_market_macro_frame,
    build_event_panel,
    build_macro_sequences,
    build_xau_market_sequences,
    compute_fedwatch_probs_from_delta_bps,
    _ts_to_ns,
)
from src.serve import app  # noqa: E402


def test_event_panel_zero_future_leakage(tmp_path: Path) -> None:
    """Mengubah data makro/kalender/harga di T >= T_target tidak boleh mengubah fitur T_target."""
    dates = pd.date_range("2022-01-01", periods=500, freq="D", tz="UTC")
    macro = pd.DataFrame(
        {
            "date": dates.strftime("%Y-%m-%d 00:00:00+00:00"),
            "us10y_close": np.linspace(2.0, 4.5, len(dates)),
            "dxy_close": np.linspace(95.0, 105.0, len(dates)),
            "oil_close": np.linspace(70.0, 85.0, len(dates)),
        }
    )
    macro_path = tmp_path / "macro.csv"
    macro.to_csv(macro_path, index=False)

    # Kalender riil bulanan untuk NFP & CPI (14 bulan)
    cal_rows = []
    for m in range(14):
        ts_nfp = pd.Timestamp("2022-02-04 13:30:00+00:00") + pd.DateOffset(months=m)
        ts_cpi = pd.Timestamp("2022-02-13 13:30:00+00:00") + pd.DateOffset(months=m)
        cal_rows.append(
            {
                "timestamp_utc": ts_nfp.isoformat(),
                "event_name": "Non-Farm Employment Change (NFP)",
                "impact": "HIGH",
                "actual": 150.0 + m * 0.2,
                "previous": 150.0 + (m - 1) * 0.2,
            }
        )
        cal_rows.append(
            {
                "timestamp_utc": ts_cpi.isoformat(),
                "event_name": "CPI m/m & y/y",
                "impact": "HIGH",
                "actual": 0.25 + 0.01 * (m % 4),
                "previous": 0.25,
            }
        )
    cal_path = tmp_path / "cal.csv"
    pd.DataFrame(cal_rows).to_csv(cal_path, index=False)

    # Harga H1
    h1_times = pd.date_range("2022-01-01", "2023-05-01", freq="h", tz="UTC")
    price_df = pd.DataFrame(
        {
            "time": h1_times.isoformat() if hasattr(h1_times, "isoformat") else h1_times.astype(str),
            "open": 1900.0,
            "high": 1908.0,
            "low": 1894.0,
            "close": 1902.0,
        }
    )
    price_path = tmp_path / "price.csv"
    price_df.to_csv(price_path, index=False)

    now_ref = datetime(2023, 3, 1, tzinfo=timezone.utc)
    panel_clean = build_event_panel(
        calendar_path=cal_path,
        macro_path=macro_path,
        price_path=price_path,
        news_path=tmp_path / "missing_news.jsonl",
        now_utc=now_ref,
    )

    # Mutasi ekstrem di masa depan >= 2023-01-01 pada macro & calendar
    macro_mut = macro.copy()
    mask_future_macro = pd.to_datetime(macro_mut["date"], utc=True) >= pd.Timestamp("2023-01-13", tz="UTC")
    macro_mut.loc[mask_future_macro, ["us10y_close", "dxy_close", "oil_close"]] = 999.0
    macro_mut.to_csv(macro_path, index=False)

    cal_df = pd.read_csv(cal_path)
    mask_future_cal = pd.to_datetime(cal_df["timestamp_utc"], utc=True) >= pd.Timestamp("2023-01-14", tz="UTC")
    cal_df.loc[mask_future_cal, "actual"] = 88.8
    cal_df.to_csv(cal_path, index=False)

    price_mut = price_df.copy()
    mask_future_price = pd.to_datetime(price_mut["time"], utc=True) >= pd.Timestamp("2023-01-13", tz="UTC")
    price_mut.loc[mask_future_price, ["open", "high", "low", "close"]] = [3500.0, 3550.0, 3450.0, 3500.0]
    price_mut.to_csv(price_path, index=False)

    panel_mut = build_event_panel(
        calendar_path=cal_path,
        macro_path=macro_path,
        price_path=price_path,
        news_path=tmp_path / "missing_news.jsonl",
        now_utc=now_ref,
    )

    # Ambil baris CPI 2023-01-13 pada kedua panel: fitur harus 100% identik
    target_ts = pd.Timestamp("2023-01-13 13:30:00+00:00")
    row_a = panel_clean[(panel_clean["event_code"] == "cpi") & (panel_clean["release_ts"] == target_ts)].iloc[0]
    row_b = panel_mut[(panel_mut["event_code"] == "cpi") & (panel_mut["release_ts"] == target_ts)].iloc[0]

    for col in STAGE1_FEATURE_COLS["cpi"] + ["xau_pre_spot", "xau_atr14_pct"]:
        va, vb = row_a[col], row_b[col]
        if pd.isna(va) and pd.isna(vb):
            continue
        assert float(va) == float(vb), f"Kebocoran masa depan terdeteksi di fitur {col}: {va} != {vb}"


def test_nfp_delta_unit_and_fomc_prev_rate_fix() -> None:
    """Pastikan NFP target dalam ribuan (ΔNFP_k) dan FOMC previous mengikuti selisih antar-meeting."""
    panel = build_event_panel(
        calendar_path="data/raw/calendar/economic_calendar_enriched.csv",
        macro_path="data/raw/macro/macro_context.csv",
        price_path="data/raw/price/xauusd_h1_complete.csv",
        news_path="data/processed/news_corpus.jsonl",
    )
    nfp = panel[(panel["event_code"] == "nfp") & (~panel["is_upcoming"]) & panel["target_value"].notna()]
    assert not nfp.empty
    # NFP Δ bulanan ribuan, bukan ~159 (juta) atau ribuan ekstrem kecuali 2020
    assert abs(float(nfp["target_value"].iloc[-1]) - (-6.0)) < 0.1
    assert nfp["unit"].iloc[-1] == "K jobs"

    fomc = panel[(panel["event_code"] == "fomc") & (~panel["is_upcoming"]) & panel["target_value"].notna()]
    assert not fomc.empty
    # Rilis FOMC resmi 16 Sep 2026 (federalreserve.gov): naik dari 3.75 ke 4.00 (+25 bps)
    sep26 = fomc[fomc["release_ts"].dt.strftime("%Y-%m-%d") == "2026-09-16"].iloc[0]
    assert float(sep26["prev_rate"]) == 3.75
    assert float(sep26["target_value"]) == 25.0
    assert sep26["target_class"] == "hike"


def test_generated_event_forecasts_contract_and_endpoints() -> None:
    """Verifikasi kontrak JSON forecast, urutan kuantil, FOMC probabilitas, dan HTTP endpoints."""
    forecasts_file = Path("data/processed/upcoming_event_forecasts.json")
    if not forecasts_file.exists():
        train_and_forecast_events()

    payload = json.loads(forecasts_file.read_text(encoding="utf-8"))
    assert payload["status"] == "ok"
    assert len(payload["forecasts"]) == 4

    for fc in payload["forecasts"]:
        assert fc.get("model_engine") == "pytorch_deep_learning"
        assert str(fc["oos_evaluation"]["selected_model"]).startswith("PyTorch_")
        assert fc["predicted_p10"] <= fc["predicted_p25"] <= fc["predicted_p50"] <= fc["predicted_p75"] <= fc["predicted_p90"]
        if fc["event_code"] == "fomc":
            assert str(fc["release_timestamp_utc"]).startswith("2026-12-09")
            probs = fc["fomc_probabilities"]
            assert abs(sum(probs.values()) - 1.0) < 1e-3
            fw = fc.get("fedwatch_market_implied")
            assert fw is not None
            assert isinstance(fw["implied_rate_pct"], float)
            assert abs(sum(fw["probabilities"].values()) - 1.0) < 1e-3
        elif fc["event_code"] == "cpi":
            assert str(fc["release_timestamp_utc"]).startswith("2026-12-10")
        assert isinstance(fc.get("macro_context_snapshot"), dict)
        assert fc["macro_context_snapshot"].get("ppi_yoy_pct") is not None
        assert fc["macro_context_snapshot"].get("unrate_pct") is not None
        xau = fc["xau_impact"]
        assert xau["prediction_mode"] == "continuous_quantile_regression"
        assert float(xau["reference_spot_usd"]) > 1000.0
        assert float(xau["predicted_release_range_pips"]) > 100.0
        assert xau["predicted_pips_p10"] <= xau["predicted_pips_p25"] <= xau["predicted_pips_p50"] <= xau["predicted_pips_p75"] <= xau["predicted_pips_p90"]
        assert xau["volatility_regime"] in {"TINGGI", "NORMAL", "RENDAH"}
        assert xau["xau_oos_evaluation"]["n_oos"] >= 100
        assert len(xau["xau_oos_evaluation"].get("training_history", {}).get("epochs", [])) >= 10
        assert len(xau["xau_oos_evaluation"].get("fold_history", [])) >= 2
        assert len(xau["scenarios"]) == 3
        assert fc["oos_evaluation"]["n_oos"] >= 30
        assert len(fc["oos_evaluation"].get("training_history", {}).get("epochs", [])) >= 10
        assert len(fc["oos_evaluation"].get("fold_history", [])) >= 2

    client = TestClient(app)
    r_all = client.get("/events/forecasts")
    assert r_all.status_code == 200
    assert r_all.json()["status"] == "ok"
    assert r_all.json()["model_engine"] == "pytorch_deep_learning"

    r_cpi = client.get("/events/forecasts/cpi")
    assert r_cpi.status_code == 200
    assert r_cpi.json()["forecast"]["event_code"] == "cpi"

    r_eval = client.get("/events/evaluation")
    assert r_eval.status_code == 200
    assert set(r_eval.json()["events"].keys()) == {"nfp", "cpi", "pce", "fomc"}
    assert "xau_response_model" in r_eval.json()

    r_arch_json = client.get("/events/archive?dataset=macro&format=json&limit=1000")
    assert r_arch_json.status_code == 200
    arch_data = r_arch_json.json()
    assert arch_data["status"] == "ok"
    assert arch_data["total_rows"] >= 300
    assert arch_data["summary"]["graded_count"] >= 300
    assert arch_data["summary"]["pending_count"] >= 4

    r_arch_csv = client.get("/events/archive?dataset=xau&format=csv")
    assert r_arch_csv.status_code == 200
    assert "text/csv" in r_arch_csv.headers["content-type"]
    csv_lines = [ln for ln in r_arch_csv.text.splitlines() if ln.strip()]
    assert len(csv_lines) >= 300
    assert "actual_pips" in csv_lines[0] and "pred_pips_p50" in csv_lines[0]


def test_dl_sequences_zero_future_leakage_and_architectures() -> None:
    """Pastikan tensor sequence 15-hari XAU strictly < release_date dan ke-3 backbone PyTorch berjalan."""
    panel = build_event_panel()
    daily_mkt = build_daily_market_macro_frame()
    xau_seq = build_xau_market_sequences(panel, daily_mkt, seq_len=15)
    rel_mid = _ts_to_ns(panel["release_ts"].dt.normalize())
    valid = xau_seq["max_seq_dates_ns"] > 0
    assert valid.any()
    assert bool((xau_seq["max_seq_dates_ns"][valid] < rel_mid[valid]).all())

    cpi_seq = build_macro_sequences(panel, "cpi", seq_len=12)
    assert cpi_seq["X_seq"].shape[1:] == (12, 8)

    for bb in ("lstm", "gru", "transformer"):
        m1 = MacroSequenceNet(bb, seq_dim=8, ctx_dim=cpi_seq["X_ctx"].shape[1], out_dim=5, is_quantile=True)
        out1 = m1(torch.randn(4, 12, 8), torch.randn(4, cpi_seq["X_ctx"].shape[1]), torch.zeros(4))
        assert out1.shape == (4, 5)
        assert torch.isfinite(out1).all()

        m2 = XauEventResponseNet(bb, mkt_seq_dim=len(DAILY_MKT_MACRO_COLS), ctx_dim=len(XAU_CTX_COLS), n_events=4)
        ctx_t = torch.randn(4, len(XAU_CTX_COLS))
        ctx_t[:, 0] = torch.tensor([-1.5, 0.5, 1.2, -0.8])
        dq, lrng = m2(torch.randn(4, 15, len(DAILY_MKT_MACRO_COLS)), ctx_t, torch.tensor([0, 1, 2, 3]))
        assert dq.shape == (4, 5) and lrng.shape == (4,)
        assert torch.isfinite(dq).all() and torch.isfinite(lrng).all()
        dq.sum().backward()
        assert m2.event_surprise_beta.weight.grad is not None
        assert float(m2.event_surprise_beta.weight.grad.abs().sum().item()) > 0.0


def test_forecast_archive_persistence_and_live_auto_grading(tmp_path: Path) -> None:
    """Pastikan arsip CSV/JSONL menyimpan OOS + Live tanpa terpotong & auto-grade anti-overwrite."""
    arch_dir = tmp_path / "forecast_archive"
    empty_panel = pd.DataFrame(
        {
            "event_code": pd.Series([], dtype="object"),
            "release_ts": pd.Series([], dtype="datetime64[ns, UTC]"),
            "is_upcoming": pd.Series([], dtype="bool"),
            "target_value": pd.Series([], dtype="float64"),
            "previous_value": pd.Series([], dtype="float64"),
            "target_class": pd.Series([], dtype="object"),
            "xau_release_pips": pd.Series([], dtype="float64"),
            "xau_release_range_pips": pd.Series([], dtype="float64"),
            "xau_release_bps": pd.Series([], dtype="float64"),
            "xau_release_range_bps": pd.Series([], dtype="float64"),
        }
    )
    upcoming_run1 = [
        {
            "event_code": "cpi",
            "release_timestamp_utc": "2026-12-15T13:30:00+00:00",
            "unit": "% m/m",
            "previous_value": 0.35,
            "predicted_p10": 0.06,
            "predicted_p25": 0.15,
            "predicted_p50": 0.23,
            "predicted_p75": 0.34,
            "predicted_p90": 0.48,
            "oos_evaluation": {"selected_model": "PyTorch_GRU"},
            "xau_impact": {
                "dl_model_name": "PyTorch_LSTM",
                "reference_spot_usd": 3790.0,
                "predicted_pips_p10": -220.0,
                "predicted_pips_p25": -90.0,
                "predicted_pips_p50": 15.0,
                "predicted_pips_p75": 110.0,
                "predicted_pips_p90": 230.0,
                "predicted_bps_p50": 3.96,
                "predicted_release_range_pips": 205.0,
                "predicted_range_bps": 54.1,
                "volatility_regime": "TINGGI",
                "beta_pips_per_sigma": -6.5,
            },
        }
    ]
    full_macro_oos = [
        {
            "event_code": "cpi",
            "release_timestamp_utc": "2026-11-13T13:30:00+00:00",
            "unit": "% m/m",
            "previous_value": 0.648,
            "predicted_p10": 0.32,
            "predicted_p25": 0.40,
            "predicted_p50": 0.50,
            "predicted_p75": 0.60,
            "predicted_p90": 0.78,
            "actual_value": 0.35,
            "abs_error": 0.15,
            "within_80_interval": True,
            "direction_hit": True,
            "model_name": "PyTorch_GRU",
        }
    ]
    full_xau_oos = [
        {
            "event_code": "cpi",
            "release_timestamp_utc": "2026-11-13T13:30:00+00:00",
            "reference_spot_usd": 3885.0,
            "pred_p10": -231.0,
            "pred_p25": -95.0,
            "pred_p50": 3.6,
            "pred_p75": 98.0,
            "pred_p90": 225.0,
            "pred_bps_p50": 0.9,
            "pred_range_pips": 216.7,
            "pred_range_bps": 55.8,
            "actual_pips": 45.0,
            "actual_range_pips": 240.0,
            "actual_bps": 11.6,
            "actual_range_bps": 61.8,
            "abs_error_pips": 41.4,
            "within_80_interval": True,
            "direction_hit": True,
            "model_name": "PyTorch_LSTM",
        }
    ]

    res1 = sync_forecast_archive(
        archive_dir=arch_dir,
        panel=empty_panel,
        upcoming_forecasts=upcoming_run1,
        full_macro_oos=full_macro_oos,
        full_xau_oos=full_xau_oos,
        now_utc=datetime(2026, 12, 7, 5, 0, tzinfo=timezone.utc),
    )
    assert res1["macro_total_rows"] == 2
    assert res1["macro_live_pending_rows"] == 1
    assert res1["xau_total_rows"] == 2
    assert res1["xau_live_pending_rows"] == 1
    assert res1["snapshots_total_rows"] == 1

    # Run 2: rilis CPI 2026-12-15 keluar dengan aktual + reaksi XAU
    real_panel = pd.DataFrame(
        [
            {
                "event_code": "cpi",
                "release_ts": pd.Timestamp("2026-12-15T13:30:00+00:00"),
                "is_upcoming": False,
                "target_value": 0.21,
                "previous_value": 0.35,
                "target_class": None,
                "xau_release_pips": 85.0,
                "xau_release_range_pips": 220.0,
                "xau_release_bps": 22.4,
                "xau_release_range_bps": 58.0,
            }
        ]
    )
    res2 = sync_forecast_archive(
        archive_dir=arch_dir,
        panel=real_panel,
        upcoming_forecasts=[],
        full_macro_oos=full_macro_oos,
        full_xau_oos=full_xau_oos,
        now_utc=datetime(2026, 12, 15, 14, 0, tzinfo=timezone.utc),
    )
    assert res2["macro_live_graded_rows"] == 1
    assert res2["macro_live_pending_rows"] == 0
    assert res2["xau_live_graded_rows"] == 1
    assert res2["xau_live_pending_rows"] == 0

    # Run 3: coba kirim angka prediksi palsu untuk tanggal yang sama -> TIDAK BOLEH menimpa yg sudah graded!
    mutated_upcoming = [{**upcoming_run1[0], "predicted_p50": 9.99}]
    sync_forecast_archive(
        archive_dir=arch_dir,
        panel=real_panel,
        upcoming_forecasts=mutated_upcoming,
        full_macro_oos=full_macro_oos,
        full_xau_oos=full_xau_oos,
        now_utc=datetime(2026, 12, 16, 1, 0, tzinfo=timezone.utc),
    )

    live_macro = load_forecast_archive(arch_dir, dataset="macro", source="live", event_code="cpi")
    assert live_macro["total_rows"] == 1
    row_m = live_macro["rows"][0]
    assert row_m["status"] == "graded"
    assert float(row_m["predicted_p50"]) == 0.23  # Anti-overwrite!
    assert float(row_m["actual_value"]) == 0.21
    assert abs(float(row_m["abs_error"]) - 0.02) < 1e-6
    assert row_m["within_80_interval"] is True
    assert row_m["direction_hit"] is True

    live_xau = load_forecast_archive(arch_dir, dataset="xau", source="live", event_code="cpi")
    assert live_xau["total_rows"] == 1
    row_x = live_xau["rows"][0]
    assert row_x["status"] == "graded"
    assert float(row_x["pred_pips_p50"]) == 15.0
    assert float(row_x["actual_pips"]) == 85.0
    assert float(row_x["abs_error_pips"]) == 70.0
    assert float(row_x["range_abs_error_pips"]) == 15.0
    assert row_x["within_80_interval"] is True
    assert row_x["direction_hit"] is True

    csv_text = export_archive_csv(arch_dir, dataset="macro", source="live")
    assert "live:cpi:2026-12-15" in csv_text
    assert (arch_dir / "macro_pred_vs_actual.csv").exists()
    assert (arch_dir / "xau_pred_vs_actual.csv").exists()
    assert (arch_dir / "live_forecast_snapshots.jsonl").exists()


def test_fast_checkpoint_inference_loads_saved_models(tmp_path: Path) -> None:
    """Pastikan infer_events_from_checkpoints memuat checkpoint .pt tanpa retrain dan menghormati kontrak."""
    assert Path("models/dl_macro_forecaster.pt").exists()
    assert Path("models/dl_xau_response.pt").exists()

    forecasts_out = tmp_path / "upcoming_fast.json"
    sb_out = tmp_path / "scoreboard_fast.json"
    arch_dir = tmp_path / "archive_fast"

    payload = infer_events_from_checkpoints(
        forecasts_path=forecasts_out,
        scoreboard_path=sb_out,
        archive_dir=arch_dir,
    )
    assert payload["status"] == "ok"
    assert payload.get("inference_mode") == "checkpoint_fast"
    assert len(payload["forecasts"]) == 4
    for fc in payload["forecasts"]:
        assert fc["predicted_p10"] <= fc["predicted_p50"] <= fc["predicted_p90"]
        assert fc["xau_impact"]["prediction_mode"] == "continuous_quantile_regression"
        assert len(fc["xau_impact"]["scenarios"]) == 3
    assert forecasts_out.exists()
    assert sb_out.exists()


def test_new_macro_features_zero_future_leakage(tmp_path: Path) -> None:
    """Pastikan fitur US2Y, ZQ=F/FedWatch, PPI, UNRATE, Upah, CPI YoY tidak bocor masa depan."""
    c_cut, h_cut, k_cut = compute_fedwatch_probs_from_delta_bps(-12.5)
    assert (c_cut, h_cut, k_cut) == (0.5, 0.5, 0.0)
    c_nan, h_nan, k_nan = compute_fedwatch_probs_from_delta_bps(float("nan"))
    assert np.isnan(c_nan) and np.isnan(h_nan) and np.isnan(k_nan)

    dates = pd.date_range("2022-01-01", periods=500, freq="D", tz="UTC")
    macro = pd.DataFrame(
        {
            "date": dates.strftime("%Y-%m-%d 00:00:00+00:00"),
            "us10y_close": np.linspace(2.0, 4.5, len(dates)),
            "us2y_close": np.linspace(1.5, 4.7, len(dates)),
            "dxy_close": np.linspace(95.0, 105.0, len(dates)),
            "oil_close": np.linspace(70.0, 85.0, len(dates)),
            "zq_close": np.linspace(98.5, 95.2, len(dates)),
        }
    )
    macro_path = tmp_path / "macro.csv"
    macro.to_csv(macro_path, index=False)

    monthly = pd.DataFrame(
        [
            {"series_id": "PPIFIS", "obs_month": "2022-11-01", "available_utc": "2022-12-16 13:30:00+00:00", "value": 140.0, "mom_pct": 0.2, "yoy_pct": 6.2, "delta_1m": 0.3, "delta_3m": 0.8},
            {"series_id": "PPIFIS", "obs_month": "2022-12-01", "available_utc": "2023-02-15 13:30:00+00:00", "value": 999.0, "mom_pct": 99.0, "yoy_pct": 99.0, "delta_1m": 9.0, "delta_3m": 9.0},
            {"series_id": "UNRATE", "obs_month": "2022-11-01", "available_utc": "2022-12-02 13:30:00+00:00", "value": 3.7, "mom_pct": np.nan, "yoy_pct": np.nan, "delta_1m": 0.1, "delta_3m": 0.2},
            {"series_id": "CES0500000003", "obs_month": "2022-11-01", "available_utc": "2022-12-02 13:30:00+00:00", "value": 32.8, "mom_pct": 0.4, "yoy_pct": 4.8, "delta_1m": 0.1, "delta_3m": 0.4},
            {"series_id": "CPIAUCSL", "obs_month": "2022-11-01", "available_utc": "2022-12-15 13:30:00+00:00", "value": 298.0, "mom_pct": 0.2, "yoy_pct": 7.1, "delta_1m": 0.5, "delta_3m": 1.2},
            {"series_id": "CPILFESL", "obs_month": "2022-11-01", "available_utc": "2022-12-15 13:30:00+00:00", "value": 300.0, "mom_pct": 0.3, "yoy_pct": 6.0, "delta_1m": 0.8, "delta_3m": 1.9},
        ]
    )
    monthly_path = tmp_path / "monthly.csv"
    monthly.to_csv(monthly_path, index=False)

    cal_rows = [
        {"timestamp_utc": "2022-11-02T18:00:00+00:00", "event_name": "FOMC Statement & Rate Decision", "impact": "HIGH", "actual": 4.0, "previous": 3.25},
        {"timestamp_utc": "2022-12-14T19:00:00+00:00", "event_name": "FOMC Statement & Rate Decision", "impact": "HIGH", "actual": 4.5, "previous": 4.0},
        {"timestamp_utc": "2023-02-01T19:00:00+00:00", "event_name": "FOMC Statement & Rate Decision", "impact": "HIGH", "actual": 4.75, "previous": 4.5},
    ]
    cal_path = tmp_path / "cal.csv"
    pd.DataFrame(cal_rows).to_csv(cal_path, index=False)

    panel = build_event_panel(
        calendar_path=cal_path,
        macro_path=macro_path,
        price_path=tmp_path / "missing_price.csv",
        news_path=tmp_path / "missing_news.jsonl",
        now_utc=datetime(2023, 2, 10, tzinfo=timezone.utc),
        monthly_macro_path=monthly_path,
    )
    feb_row = panel[panel["release_ts"] == pd.Timestamp("2023-02-01T19:00:00+00:00")].iloc[0]
    # PPIFIS Desember baru tersedia 2023-02-15 -> FOMC 2023-02-01 wajib masih melihat nilai 6.2%, bukan 99.0%
    assert abs(float(feb_row["latest_ppi_yoy"]) - 6.2) < 1e-6
    assert abs(float(feb_row["latest_unrate"]) - 3.7) < 1e-6
    assert abs(float(feb_row["latest_wage_yoy"]) - 4.8) < 1e-6
    assert abs(float(feb_row["latest_cpi_yoy"]) - 7.1) < 1e-6
    assert abs(float(feb_row["latest_core_cpi_yoy"]) - 6.0) < 1e-6
    assert np.isfinite(float(feb_row["fedwatch_prob_hold"]))


def test_stage1_stage2_dual_perspective_alignment_and_determinism(tmp_path: Path) -> None:
    """Pastikan agregasi Stage 1->Stage 2 konsisten matematis, dual-perspective hadir, & deterministik."""
    p1 = infer_events_from_checkpoints(
        forecasts_path=tmp_path / "f1.json",
        scoreboard_path=tmp_path / "s1.json",
        archive_dir=tmp_path / "a1",
    )
    p2 = infer_events_from_checkpoints(
        forecasts_path=tmp_path / "f2.json",
        scoreboard_path=tmp_path / "s2.json",
        archive_dir=tmp_path / "a2",
    )
    assert p1["status"] == "ok" and len(p1["forecasts"]) == 4

    by_code_1 = {fc["event_code"]: fc for fc in p1["forecasts"]}
    by_code_2 = {fc["event_code"]: fc for fc in p2["forecasts"]}

    for code in ("fomc", "cpi", "pce", "nfp"):
        fc1 = by_code_1[code]
        fc2 = by_code_2[code]
        x1 = fc1["xau_impact"]
        x2 = fc2["xau_impact"]

        # Determinisme penuh antar 2 run checkpoint
        assert fc1["predicted_p50"] == fc2["predicted_p50"]
        assert x1["predicted_pips_p50"] == x2["predicted_pips_p50"]
        assert x1["predicted_release_range_pips"] == x2["predicted_release_range_pips"]

        # Total probabilitas 3 skenario = 100% dan tidak statis 25/50/25 pada non-FOMC
        scens = x1["scenarios"]
        probs = [float(s["probability_pct"]) for s in scens]
        assert abs(sum(probs) - 100.0) <= 0.3
        if code != "fomc":
            assert tuple(probs) != (25.0, 50.0, 25.0)

        # Konsistensi matematis Stage 2 = rata-rata berbobot 3 skenario
        weighted_p50 = sum((float(s["probability_pct"]) / 100.0) * float(s["dl_predicted_pips_p50"]) for s in scens)
        weighted_rng = sum((float(s["probability_pct"]) / 100.0) * float(s["dl_predicted_range_pips"]) for s in scens)
        assert abs(float(x1["predicted_pips_p50"]) - weighted_p50) <= 0.5
        assert abs(float(x1["predicted_release_range_pips"]) - weighted_rng) <= 0.5

        # Dual-perspective (Empiris AI + Teori Makro) + skala volatilitas seragam
        assert x1["macro_theory_bias"] in ("BULLISH", "BEARISH", "NEUTRAL")
        assert isinstance(x1["macro_theory_pips_p50"], float)
        assert x1["direction_alignment"] in ("ALIGNED", "DIVERGENT_PRICED_IN")
        assert isinstance(x1["alignment_explanation"], str) and len(x1["alignment_explanation"]) > 20
        assert x1["volatility_scope"] == "cross_event"
        sc_map = {s["scenario"]: s for s in scens}
        assert sc_map["hawkish"]["macro_theory_bias"] == "BEARISH"
        assert sc_map["inline"]["macro_theory_bias"] == "NEUTRAL"
        assert sc_map["dovish"]["macro_theory_bias"] == "BULLISH"
        assert sc_map["hawkish"]["macro_theory_pips_p50"] < 0 < sc_map["dovish"]["macro_theory_pips_p50"]


def test_fomc_stage1_regularization_and_no_spurious_news_count() -> None:
    """Pastikan fitur non-stasioner & overfitting parah pada FOMC Stage 1 sudah diatasi."""
    assert "pre_news_count_7d" not in STAGE1_FEATURE_COLS["fomc"]
    assert "xau_rsi14_norm" not in DL_STAGE1_CTX_COLS["fomc"]

    forecasts_path = Path(__file__).resolve().parents[1] / "data" / "processed" / "upcoming_event_forecasts.json"
    payload = json.loads(forecasts_path.read_text(encoding="utf-8"))
    fomc = [fc for fc in payload.get("forecasts") or [] if fc.get("event_code") == "fomc"][0]
    ev = fomc["oos_evaluation"]
    assert float(ev["brier_score"]) < float(ev["baseline_brier_score"])

    th = ev["training_history"]
    best_ep = int(th["best_epoch"])
    best_row = [e for e in th["epochs"] if int(e["epoch"]) == best_ep][0]
    assert float(best_row["val_loss"]) / max(float(best_row["train_loss"]), 1e-6) <= 1.65


def test_fomc_class_weights_and_seed_history_carry_forward() -> None:
    y_int = np.array([1] * 92 + [2] * 20 + [0] * 3, dtype=np.int64)
    weights = _compute_fomc_class_weights(y_int).numpy()
    assert weights.shape == (3,)
    assert abs(float(np.mean(weights)) - 1.0) < 1e-4
    # Rare cut class (idx 0) must outweigh majority hold class (idx 1)
    assert weights[0] > weights[2] > weights[1]

    # Seed 0 early-stopped at epoch 2; Seed 1 ran 4 epochs with minimum val_loss at epoch 3
    seed_histories = [
        [
            {"epoch": 1, "train_loss": 1.0, "val_loss": 0.9},
            {"epoch": 2, "train_loss": 0.8, "val_loss": 0.8},
        ],
        [
            {"epoch": 1, "train_loss": 1.0, "val_loss": 1.1},
            {"epoch": 2, "train_loss": 0.9, "val_loss": 0.8},
            {"epoch": 3, "train_loss": 0.7, "val_loss": 0.6},
            {"epoch": 4, "train_loss": 0.6, "val_loss": 0.7},
        ],
    ]
    avg_hist, best_ep, best_val = _aggregate_seed_histories(seed_histories, best_epochs=[2, 3])
    assert len(avg_hist) == 4
    # Epoch 3 averages (0.8 + 0.6)/2 = 0.7, Epoch 4 averages (0.8 + 0.7)/2 = 0.75
    assert best_ep == 3
    assert best_val == 0.7
