"use client";

import React, { useMemo, useState, useEffect } from "react";
import type {
  EventForecastBundleResponse,
  TrainingEpochPoint,
  UpcomingEventForecast,
} from "@repo/types";
import {
  Badge,
  DataRow,
  EmptyNote,
  Footnote,
  Section,
  Stat,
  type Tone,
} from "./dock-ui";

const FEATURE_LABELS: Record<string, string> = {
  lag_1: "Rilis Sebelumnya (Lag 1)",
  lag_2: "Rilis 2 Periode Lalu (Lag 2)",
  lag_3: "Rilis 3 Periode Lalu (Lag 3)",
  lag_6: "Rilis 6 Periode Lalu (Lag 6)",
  lag_12: "Musiman Tahunan (Lag 12)",
  roll_mean_3: "Rata-rata 3 Rilis Terakhir",
  roll_mean_6: "Rata-rata 6 Rilis Terakhir",
  roll_std_6: "Volatilitas 6 Rilis Terakhir",
  momentum_1_3: "Momentum (Terakhir − Tren 3m)",
  month_sin: "Musiman Bulan (Sin)",
  month_cos: "Musiman Bulan (Cos)",
  us10y_level: "Imbal Hasil US10Y",
  us10y_delta_5d: "Delta US10Y 5 Hari",
  us10y_delta_20d: "Delta US10Y 20 Hari",
  us10y_delta_60d: "Delta US10Y 60 Hari",
  us2y_level: "Imbal Hasil US 2Y",
  us2y_minus_fed_rate: "Spread US 2Y − Fed Rate",
  us2y_delta_20d: "Delta US 2Y 20 Hari",
  yield_curve_2s10s: "Kurva Yield 2s10s (10Y − 2Y)",
  fedfunds_implied_rate: "Rate Implied CME ZQ=F",
  fedfunds_implied_delta_bps: "Delta Implied ZQ=F (bps)",
  fedwatch_prob_cut: "Prob. Cut Pasar (CME ZQ=F)",
  fedwatch_prob_hold: "Prob. Hold Pasar (CME ZQ=F)",
  fedwatch_prob_hike: "Prob. Hike Pasar (CME ZQ=F)",
  dxy_level: "Indeks Dolar (DXY)",
  dxy_delta_5d: "Delta DXY 5 Hari",
  dxy_delta_20d: "Delta DXY 20 Hari",
  oil_level: "Harga Minyak WTI",
  oil_delta_20d: "Delta Minyak WTI 20 Hari",
  oil_delta_60d: "Delta Minyak WTI 60 Hari",
  latest_cpi_mom: "CPI m/m Bulan Berjalan",
  latest_cpi_3m_mean: "Tren CPI m/m 3 Bulan",
  latest_cpi_yoy: "Inflasi CPI y/y",
  latest_core_cpi_mom: "Core CPI m/m",
  latest_core_cpi_yoy: "Core CPI y/y",
  latest_ppi_mom: "PPI Final Demand m/m",
  latest_ppi_yoy: "PPI Final Demand y/y",
  days_since_latest_cpi: "Jeda Hari Sejak Rilis CPI",
  latest_nfp_k: "NFP Terbaru (Ribuan)",
  latest_nfp_3m_mean: "Tren NFP 3 Bulan",
  latest_unrate: "Tingkat Pengangguran (UNRATE)",
  latest_unrate_delta_1m: "Delta Pengangguran 1 Bulan",
  latest_unrate_delta_3m: "Delta Pengangguran 3 Bulan",
  latest_wage_mom: "Pertumbuhan Upah m/m",
  latest_wage_yoy: "Pertumbuhan Upah y/y",
  latest_pce_mom: "Core PCE Terakhir",
  latest_pce_3m_mean: "Tren Core PCE 3 Bulan",
  latest_fomc_rate: "Suku Bunga The Fed Saat Ini",
  latest_fomc_delta_bps: "Delta FOMC Terakhir",
  prev_rate: "Suku Bunga FOMC Sebelumnya",
  yield_minus_fed_rate: "Spread US10Y − Fed Rate",
  real_fed_rate: "Suku Bunga Riil The Fed",
  pre_news_sentiment_7d: "Sentimen Berita 7 Hari Pra-Rilis",
  pre_news_count_7d: "Volume Berita 7 Hari Pra-Rilis",
  xau_ret_5d: "Return XAU 5 Hari (H-1)",
  xau_ret_20d: "Return XAU 20 Hari (H-1)",
  xau_vol_5d: "Volatilitas XAU 5 Hari (H-1)",
  xau_ma20_dist: "Jarak XAU ke MA20 (H-1)",
  xau_rsi14_norm: "RSI14 XAU Ternormalisasi (H-1)",
  xau_atr14_pct: "ATR14 Volatilitas XAU (%)",
};

const BULAN_ID = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];

function formatUtcShort(iso: string | null | undefined): string {
  if (!iso) return "--";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const mon = BULAN_ID[d.getUTCMonth()] ?? "";
  return `${dd} ${mon} ${d.getUTCFullYear()} · ${d.toISOString().slice(11, 16)} UTC`;
}

function formatMacroValue(val: number | null | undefined, code: string): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return "--";
  if (code === "nfp") return `${val >= 0 ? "+" : ""}${Math.round(val)}K`;
  if (code === "fomc") return `${val >= 0 ? "+" : ""}${val.toFixed(1)} bps`;
  return `${val.toFixed(3)}%`;
}

function formatPipsSigned(pips: number | null | undefined): string {
  if (pips === null || pips === undefined || !Number.isFinite(pips)) return "--";
  return `${pips >= 0 ? "+" : ""}${pips.toFixed(1)}p`;
}

function formatUsdDelta(pips: number | null | undefined): string {
  if (pips === null || pips === undefined || !Number.isFinite(pips)) return "--";
  const usd = pips / 10.0;
  return `${usd >= 0 ? "+" : "-"}$${Math.abs(usd).toFixed(2)}`;
}

function edgeBadgeMeta(status: string | undefined): { label: string; tone: Tone } {
  switch (status) {
    case "strong":
      return { label: "Edge OOS Kuat", tone: "blue" };
    case "moderate":
      return { label: "Edge OOS Moderat", tone: "blue" };
    case "weak":
      return { label: "Edge OOS Lemah", tone: "yellow" };
    default:
      return { label: "Setara Baseline", tone: "muted" };
  }
}

function shortCodeLabel(code: string): string {
  if (code === "pce") return "Core PCE";
  return code.toUpperCase();
}

function QuantileSpectrumBar({
  p10,
  p25,
  p50,
  p75,
  p90,
  anchorValue,
  formatFn,
}: {
  p10: number;
  p25: number;
  p50: number;
  p75: number;
  p90: number;
  anchorValue?: number | null;
  formatFn: (v: number) => string;
}) {
  const allVals = anchorValue !== null && anchorValue !== undefined && Number.isFinite(anchorValue)
    ? [p10, p90, anchorValue]
    : [p10, p90];
  const minV = Math.min(...allVals);
  const maxV = Math.max(...allVals);
  const span = Math.max(maxV - minV, 1e-6);
  const pct = (v: number) => Math.min(100, Math.max(0, ((v - minV) / span) * 100));

  const left10 = pct(p10);
  const right90 = pct(p90);
  const left25 = pct(p25);
  const right75 = pct(p75);
  const pos50 = pct(p50);
  const posAnchor =
    anchorValue !== null && anchorValue !== undefined && Number.isFinite(anchorValue)
      ? pct(anchorValue)
      : null;

  return (
    <div className="space-y-1.5 pt-2">
      <div className="relative h-2.5 w-full rounded-full bg-ex-panel/90 overflow-hidden">
        <div
          className="absolute top-0 bottom-0 bg-ex-blue/25 rounded-full"
          style={{ left: `${left10}%`, width: `${Math.max(2, right90 - left10)}%` }}
        />
        <div
          className="absolute top-0 bottom-0 bg-ex-blue/55 rounded-full"
          style={{ left: `${left25}%`, width: `${Math.max(2, right75 - left25)}%` }}
        />
        {posAnchor !== null && (
          <div
            className="absolute top-0 bottom-0 w-0.5 bg-ex-muted/90"
            style={{ left: `${posAnchor}%` }}
            title={`Acuan/Prev: ${formatFn(anchorValue!)}`}
          />
        )}
        <div
          className="absolute top-[-1px] bottom-[-1px] w-1 bg-white rounded-full shadow"
          style={{ left: `calc(${pos50}% - 2px)` }}
          title={`Median P50: ${formatFn(p50)}`}
        />
      </div>
      <div className="flex items-center justify-between text-[10px] tabular-nums text-ex-muted">
        <span>P10: {formatFn(p10)}</span>
        <span className="text-ex-text font-medium">P50: {formatFn(p50)}</span>
        <span>P90: {formatFn(p90)}</span>
      </div>
    </div>
  );
}

function LossCurveSvg({
  title,
  epochs,
  bestEpoch,
  bestValLoss,
}: {
  title: string;
  epochs: TrainingEpochPoint[];
  bestEpoch: number;
  bestValLoss: number | null;
}) {
  if (!epochs || epochs.length < 2) {
    return <EmptyNote>Kurva training {title} belum tersedia.</EmptyNote>;
  }
  const w = 300;
  const h = 84;
  const padX = 8;
  const padY = 8;
  const vals: number[] = [];
  for (const e of epochs) {
    if (Number.isFinite(e.train_loss)) vals.push(e.train_loss);
    if (e.val_loss !== null && Number.isFinite(e.val_loss)) vals.push(e.val_loss);
  }
  const minL = Math.min(...vals);
  const maxL = Math.max(...vals);
  const spanL = Math.max(maxL - minL, 1e-6);
  const maxEp = epochs[epochs.length - 1]!.epoch;
  const minEp = epochs[0]!.epoch;
  const spanEp = Math.max(maxEp - minEp, 1);

  const sx = (ep: number) => padX + ((ep - minEp) / spanEp) * (w - 2 * padX);
  const sy = (loss: number) => h - padY - ((loss - minL) / spanL) * (h - 2 * padY);

  const trainPts = epochs.map((e) => `${sx(e.epoch).toFixed(1)},${sy(e.train_loss).toFixed(1)}`).join(" ");
  const valPts = epochs
    .filter((e) => e.val_loss !== null && Number.isFinite(e.val_loss))
    .map((e) => `${sx(e.epoch).toFixed(1)},${sy(e.val_loss!).toFixed(1)}`)
    .join(" ");
  const bestX = sx(bestEpoch);

  return (
    <div className="rounded-md border border-ex-border/60 bg-ex-surface/40 p-2.5">
      <div className="flex items-center justify-between text-[11px] mb-1.5">
        <span className="font-medium text-ex-text">{title}</span>
        <span className="text-[10px] text-ex-muted tabular-nums">
          Best ep #{bestEpoch} {bestValLoss !== null ? `(val=${bestValLoss.toFixed(4)})` : ""}
        </span>
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} className="w-full h-20 overflow-visible">
        <line
          x1={bestX}
          y1={padY}
          x2={bestX}
          y2={h - padY}
          stroke="rgba(148,163,184,0.35)"
          strokeDasharray="3 3"
          strokeWidth="1"
        />
        <polyline fill="none" stroke="#38bdf8" strokeWidth="1.6" points={trainPts} />
        {valPts && <polyline fill="none" stroke="#f59e0b" strokeWidth="1.6" points={valPts} />}
      </svg>
      <div className="flex items-center justify-between text-[10px] text-ex-muted tabular-nums mt-1">
        <div className="flex items-center gap-3">
          <span className="inline-flex items-center gap-1">
            <span className="w-2 h-0.5 bg-[#38bdf8] inline-block" /> Train loss
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="w-2 h-0.5 bg-[#f59e0b] inline-block" /> Val loss
          </span>
        </div>
        <span>
          Epoch 1..{maxEp} (min {minL.toFixed(3)})
        </span>
      </div>
    </div>
  );
}

export default function EventForecastPanel({
  bundle,
  livePrice,
  onSelectEventCode,
}: {
  bundle: EventForecastBundleResponse | null;
  livePrice?: number | null;
  onSelectEventCode?: (code: string) => void;
}) {
  const forecasts = useMemo(() => bundle?.forecasts ?? [], [bundle]);
  const [selectedCode, setSelectedCode] = useState<string>("");

  useEffect(() => {
    if (forecasts.length === 0) return;
    if (!selectedCode || !forecasts.some((f) => f.event_code === selectedCode)) {
      setSelectedCode(forecasts[0]!.event_code);
    }
  }, [forecasts, selectedCode]);

  const active: UpcomingEventForecast | null = useMemo(() => {
    if (forecasts.length === 0) return null;
    return forecasts.find((f) => f.event_code === selectedCode) ?? forecasts[0] ?? null;
  }, [forecasts, selectedCode]);

  if (!bundle || bundle.status === "unavailable" || forecasts.length === 0 || !active) {
    return (
      <EmptyNote>
        Proyeksi event makro pra-rilis belum tersedia — menunggu layanan sentiment menjalankan Pre-Event Forecaster.
      </EmptyNote>
    );
  }

  const xau = active.xau_impact;
  const evalMeta = active.oos_evaluation;
  const edgeMeta = edgeBadgeMeta(evalMeta.edge_status);
  const isFomc = active.event_code === "fomc";

  const pipsP50 = xau.predicted_pips_p50 ?? xau.expected_median_pips;
  const pipsP10 = xau.predicted_pips_p10 ?? pipsP50 - (xau.predicted_release_range_pips ?? 60) * 0.5;
  const pipsP25 = xau.predicted_pips_p25 ?? pipsP50 - (xau.predicted_release_range_pips ?? 60) * 0.25;
  const pipsP75 = xau.predicted_pips_p75 ?? pipsP50 + (xau.predicted_release_range_pips ?? 60) * 0.25;
  const pipsP90 = xau.predicted_pips_p90 ?? pipsP50 + (xau.predicted_release_range_pips ?? 60) * 0.5;
  const xauTone: Tone = pipsP50 > 5 ? "blue" : pipsP50 < -5 ? "red" : "yellow";
  const anchoredTargetUsd =
    livePrice !== null && livePrice !== undefined && Number.isFinite(livePrice)
      ? livePrice + pipsP50 / 10.0
      : null;

  const combinedRecords = [
    ...(bundle.scoreboard?.live_records ?? []),
    ...(bundle.scoreboard?.recent_oos_records ?? []),
  ]
    .filter((r) => r.event_code === active.event_code)
    .slice(-5)
    .reverse();

  return (
    <div className="space-y-4">
      {/* Selector event mendatang urut jadwal terdekat */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {forecasts.map((fc) => {
            const isSel = fc.event_code === active.event_code;
            return (
              <button
                key={fc.event_code}
                type="button"
                onClick={() => {
                  setSelectedCode(fc.event_code);
                  onSelectEventCode?.(fc.event_code);
                }}
                className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors flex items-center gap-1.5 ${
                  isSel
                    ? "bg-ex-blue text-white"
                    : "bg-ex-panel/70 text-ex-muted hover:text-ex-text hover:bg-ex-panel"
                }`}
              >
                <span>{shortCodeLabel(fc.event_code)}</span>
                <span className={`text-[10px] ${isSel ? "text-white/85" : "text-ex-muted/75"}`}>
                  {formatUtcShort(fc.release_timestamp_utc).split(" · ")[0]}
                </span>
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <Badge tone="blue" title="Arsitektur Deep Learning PyTorch terpilih dari Walk-Forward CV">
            {evalMeta.selected_model}
          </Badge>
          <Badge tone={edgeMeta.tone}>{edgeMeta.label}</Badge>
          {active.is_scheduled_estimate && (
            <Badge tone="muted" title="Tanggal estimasi siklus bulanan berikutnya">
              Jadwal Estimasi
            </Badge>
          )}
        </div>
      </div>

      {/* Grid utama: Stage 1 Prediksi Makro Kontinu vs Stage 2 Regresi Kontinu XAU/USD */}
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1.35fr)] gap-6">
        {/* Kiri: Stage 1 Prediksi Makro */}
        <div className="min-w-0">
          <Section
            first
            label={`Stage 1 · Proyeksi ${active.event_name}`}
            aside={
              <span className="text-[11px] text-ex-muted tabular-nums">
                {formatUtcShort(active.release_timestamp_utc)}
              </span>
            }
          >
            {isFomc && active.fomc_probabilities ? (
              <div className="space-y-3">
                <Stat
                  label="Proyeksi Ekspektasi Suku Bunga The Fed"
                  value={`${
                    active.predicted_rate_p50 != null
                      ? `${active.predicted_rate_p50.toFixed(2)}%`
                      : "--"
                  } (${active.predicted_p50 >= 0 ? "+" : ""}${active.predicted_p50.toFixed(1)} bps)`}
                  tone={active.predicted_p50 < -5 ? "blue" : active.predicted_p50 > 5 ? "red" : "yellow"}
                  size="2xl"
                  sub={
                    <span>
                      Suku bunga sebelumnya:{" "}
                      <strong className="text-ex-text font-medium">
                        {active.previous_value.toFixed(2)}%
                      </strong>{" "}
                      · Aksi paling mungkin:{" "}
                      <strong className="text-ex-text font-medium">
                        {active.fomc_predicted_action ?? "HOLD"}
                      </strong>
                    </span>
                  }
                />

                <div className="space-y-1.5 pt-1">
                  <div className="h-2 w-full rounded-full overflow-hidden flex bg-ex-panel">
                    <div
                      className="bg-ex-blue h-full"
                      style={{ width: `${active.fomc_probabilities.cut * 100}%` }}
                    />
                    <div
                      className="bg-ex-yellow/80 h-full"
                      style={{ width: `${active.fomc_probabilities.hold * 100}%` }}
                    />
                    <div
                      className="bg-ex-red h-full"
                      style={{ width: `${active.fomc_probabilities.hike * 100}%` }}
                    />
                  </div>
                  <div className="flex items-center justify-between text-[11px] tabular-nums text-ex-muted">
                    <span className="text-ex-blue">
                      Cut {(active.fomc_probabilities.cut * 100).toFixed(1)}%
                    </span>
                    <span className="text-ex-yellow">
                      Hold {(active.fomc_probabilities.hold * 100).toFixed(1)}%
                    </span>
                    <span className="text-ex-red">
                      Hike {(active.fomc_probabilities.hike * 100).toFixed(1)}%
                    </span>
                  </div>
                </div>

                {active.fedwatch_market_implied && (
                  <div className="rounded border border-ex-border bg-ex-bg/50 px-2.5 py-2 space-y-1.5">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-ex-muted">CME FedWatch Implied (ZQ=F + US 2Y)</span>
                      <span className="font-medium text-ex-text tabular-nums">
                        {active.fedwatch_market_implied.implied_rate_pct.toFixed(2)}%
                        {active.fedwatch_market_implied.implied_delta_bps !== null
                          ? ` (${active.fedwatch_market_implied.implied_delta_bps >= 0 ? "+" : ""}${active.fedwatch_market_implied.implied_delta_bps.toFixed(1)} bps)`
                          : ""}
                      </span>
                    </div>
                    {active.fedwatch_market_implied.probabilities && (
                      <>
                        <div className="h-1.5 w-full rounded-full overflow-hidden flex bg-ex-panel">
                          <div
                            className="bg-ex-blue h-full"
                            style={{ width: `${active.fedwatch_market_implied.probabilities.cut * 100}%` }}
                          />
                          <div
                            className="bg-ex-yellow/80 h-full"
                            style={{ width: `${active.fedwatch_market_implied.probabilities.hold * 100}%` }}
                          />
                          <div
                            className="bg-ex-red h-full"
                            style={{ width: `${active.fedwatch_market_implied.probabilities.hike * 100}%` }}
                          />
                        </div>
                        <div className="flex items-center justify-between text-[10px] tabular-nums text-ex-muted">
                          <span className="text-ex-blue">
                            Cut {(active.fedwatch_market_implied.probabilities.cut * 100).toFixed(1)}%
                          </span>
                          <span className="text-ex-yellow">
                            Hold {(active.fedwatch_market_implied.probabilities.hold * 100).toFixed(1)}%
                          </span>
                          <span className="text-ex-red">
                            Hike {(active.fedwatch_market_implied.probabilities.hike * 100).toFixed(1)}%
                          </span>
                        </div>
                      </>
                    )}
                    <div className="flex items-center justify-between text-[10px] text-ex-muted tabular-nums">
                      <span>
                        US 2Y: {active.fedwatch_market_implied.us2y_yield_pct?.toFixed(2) ?? "--"}%
                      </span>
                      <span>
                        2s10s:{" "}
                        {active.fedwatch_market_implied.yield_curve_2s10s_pct !== null
                          ? `${active.fedwatch_market_implied.yield_curve_2s10s_pct >= 0 ? "+" : ""}${active.fedwatch_market_implied.yield_curve_2s10s_pct.toFixed(2)}%`
                          : "--"}
                      </span>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div>
                <Stat
                  label="Proyeksi Regresi Kuantil Kontinu (P50)"
                  value={formatMacroValue(active.predicted_p50, active.event_code)}
                  tone={
                    active.expected_delta_vs_previous < 0
                      ? "blue"
                      : active.expected_delta_vs_previous > 0
                      ? "red"
                      : "text"
                  }
                  size="2xl"
                  sub={
                    <div className="text-[11px] text-ex-muted">
                      Sebelumnya:{" "}
                      <strong className="text-ex-text font-medium">
                        {formatMacroValue(active.previous_value, active.event_code)}
                      </strong>{" "}
                      · Delta proyeksi:{" "}
                      <strong className="text-ex-text font-medium">
                        {active.expected_delta_vs_previous >= 0 ? "+" : ""}
                        {active.event_code === "nfp"
                          ? `${Math.round(active.expected_delta_vs_previous)}K`
                          : `${active.expected_delta_vs_previous.toFixed(3)}%`}
                      </strong>
                    </div>
                  }
                />
                <QuantileSpectrumBar
                  p10={active.predicted_p10}
                  p25={active.predicted_p25}
                  p50={active.predicted_p50}
                  p75={active.predicted_p75}
                  p90={active.predicted_p90}
                  anchorValue={active.previous_value}
                  formatFn={(v) => formatMacroValue(v, active.event_code)}
                />
              </div>
            )}
          </Section>

          <Section label="Pendorong utama prediksi (Saliensi Point-in-Time)">
            {active.top_drivers?.length > 0 ? (
              <div>
                {active.top_drivers.map((d, idx) => (
                  <DataRow
                    key={idx}
                    label={FEATURE_LABELS[d.feature] ?? d.feature}
                    tone={
                      d.direction === "up" || d.direction === "hawkish" || d.direction === "above_norm"
                        ? "yellow"
                        : "blue"
                    }
                    bold
                  >
                    {Number.isFinite(d.value) ? d.value.toFixed(2) : "--"}{" "}
                    <span className="text-ex-muted font-normal">
                      · {d.impact >= 0 ? "+" : ""}
                      {d.impact.toFixed(2)} kontribusi
                    </span>
                  </DataRow>
                ))}
              </div>
            ) : (
              <EmptyNote>Fitur pendorong belum tersedia.</EmptyNote>
            )}
          </Section>

          {active.macro_context_snapshot && (
            <Section label="Konteks Makro Point-in-Time (FRED + Futures)">
              <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-[11px] tabular-nums">
                <div className="flex justify-between border-b border-ex-border/40 py-0.5">
                  <span className="text-ex-muted">CPI y/y</span>
                  <span className="text-ex-text font-medium">
                    {active.macro_context_snapshot.cpi_yoy_pct !== null
                      ? `${active.macro_context_snapshot.cpi_yoy_pct.toFixed(2)}%`
                      : "--"}
                  </span>
                </div>
                <div className="flex justify-between border-b border-ex-border/40 py-0.5">
                  <span className="text-ex-muted">Core CPI y/y</span>
                  <span className="text-ex-text font-medium">
                    {active.macro_context_snapshot.core_cpi_yoy_pct !== null
                      ? `${active.macro_context_snapshot.core_cpi_yoy_pct.toFixed(2)}%`
                      : "--"}
                  </span>
                </div>
                <div className="flex justify-between border-b border-ex-border/40 py-0.5">
                  <span className="text-ex-muted">PPI m/m · y/y</span>
                  <span className="text-ex-text font-medium">
                    {active.macro_context_snapshot.ppi_mom_pct !== null
                      ? `${active.macro_context_snapshot.ppi_mom_pct.toFixed(2)}%`
                      : "--"}
                    {" · "}
                    {active.macro_context_snapshot.ppi_yoy_pct !== null
                      ? `${active.macro_context_snapshot.ppi_yoy_pct.toFixed(2)}%`
                      : "--"}
                  </span>
                </div>
                <div className="flex justify-between border-b border-ex-border/40 py-0.5">
                  <span className="text-ex-muted">Pengangguran</span>
                  <span className="text-ex-text font-medium">
                    {active.macro_context_snapshot.unrate_pct !== null
                      ? `${active.macro_context_snapshot.unrate_pct.toFixed(1)}%`
                      : "--"}
                  </span>
                </div>
                <div className="flex justify-between border-b border-ex-border/40 py-0.5">
                  <span className="text-ex-muted">Upah y/y</span>
                  <span className="text-ex-text font-medium">
                    {active.macro_context_snapshot.wage_yoy_pct !== null
                      ? `${active.macro_context_snapshot.wage_yoy_pct.toFixed(2)}%`
                      : "--"}
                  </span>
                </div>
                <div className="flex justify-between border-b border-ex-border/40 py-0.5">
                  <span className="text-ex-muted">US 2Y · ZQ=F</span>
                  <span className="text-ex-text font-medium">
                    {active.macro_context_snapshot.us2y_yield_pct !== null
                      ? `${active.macro_context_snapshot.us2y_yield_pct.toFixed(2)}%`
                      : "--"}
                    {" · "}
                    {active.macro_context_snapshot.fedfunds_implied_rate_pct !== null
                      ? `${active.macro_context_snapshot.fedfunds_implied_rate_pct.toFixed(2)}%`
                      : "--"}
                  </span>
                </div>
              </div>
            </Section>
          )}
        </div>

        {/* Kanan: Stage 2 Regresi Kontinu XAU/USD + 3 Skenario */}
        <div className="min-w-0">
          <Section
            first
            label={`Stage 2 · Prediksi Kontinu XAU/USD (${xau.dl_model_name ?? "PyTorch DL"})`}
            aside={
              xau.volatility_regime ? (
                <Badge
                  tone={
                    xau.volatility_regime === "TINGGI"
                      ? "red"
                      : xau.volatility_regime === "RENDAH"
                      ? "muted"
                      : "yellow"
                  }
                >
                  Vol {xau.volatility_regime}
                </Badge>
              ) : null
            }
          >
            <Stat
              label="Proyeksi perubahan kontinu ΔXAU/USD saat rilis (P50)"
              value={`${formatPipsSigned(pipsP50)} (${formatUsdDelta(pipsP50)})`}
              tone={xauTone}
              size="xl"
              sub={
                <div className="space-y-1 text-[11px] text-ex-muted">
                  <div>
                    {anchoredTargetUsd !== null ? (
                      <>
                        Target terjangkar:{" "}
                        <strong className="text-ex-text font-medium">
                          ${anchoredTargetUsd.toFixed(2)}
                        </strong>{" "}
                        ·{" "}
                      </>
                    ) : null}
                    Rentang volatilitas DL:{" "}
                    <strong className="text-ex-text font-medium">
                      {typeof xau.predicted_release_range_pips === "number"
                        ? `${xau.predicted_release_range_pips.toFixed(1)}p (±$${(
                            xau.predicted_release_range_pips / 20
                          ).toFixed(2)})`
                        : `${xau.typical_release_range_pips.toFixed(1)}p`}
                    </strong>{" "}
                    · Slope DL:{" "}
                    <strong className="text-ex-text font-medium">
                      {xau.beta_pips_per_sigma >= 0 ? "+" : ""}
                      {xau.beta_pips_per_sigma.toFixed(1)}p/1σ
                    </strong>
                  </div>
                </div>
              }
            />

            <QuantileSpectrumBar
              p10={pipsP10}
              p25={pipsP25}
              p50={pipsP50}
              p75={pipsP75}
              p90={pipsP90}
              anchorValue={0}
              formatFn={(v) => formatPipsSigned(v)}
            />

            {/* Matriks 3 Skenario Kontinu */}
            <div className="mt-3 text-xs tabular-nums">
              <div className="grid grid-cols-[1.3fr_0.5fr_0.9fr_0.9fr] gap-2 text-[11px] text-ex-muted font-medium pb-1.5 border-b border-ex-border">
                <span>Skenario Rilis</span>
                <span className="text-right">Prob.</span>
                <span className="text-right">Prediksi DL</span>
                <span className="text-right">Median Hist.</span>
              </div>
              {xau.scenarios.map((sc) => {
                const cfP50 = sc.dl_predicted_pips_p50 ?? sc.median_pips;
                const sTone: Tone = cfP50 > 5 ? "blue" : cfP50 < -5 ? "red" : "yellow";
                return (
                  <div
                    key={sc.scenario}
                    title={sc.trigger_condition}
                    className="grid grid-cols-[1.3fr_0.5fr_0.9fr_0.9fr] gap-2 py-1.5 border-b border-ex-border/40 last:border-b-0 items-center"
                  >
                    <div className="min-w-0">
                      <div className="text-ex-text font-medium truncate">{sc.label}</div>
                      <div className="text-[10px] text-ex-muted truncate">
                        {typeof sc.dl_predicted_pips_p10 === "number" &&
                        typeof sc.dl_predicted_pips_p90 === "number"
                          ? `DL P10..P90 ${formatPipsSigned(sc.dl_predicted_pips_p10)}..${formatPipsSigned(
                              sc.dl_predicted_pips_p90
                            )}`
                          : `IQR ${sc.p25_pips}..${sc.p75_pips}p`}
                      </div>
                    </div>
                    <span className="text-right text-ex-muted">
                      {sc.probability_pct.toFixed(0)}%
                    </span>
                    <span
                      className={`text-right font-semibold ${
                        sTone === "blue"
                          ? "text-ex-blue"
                          : sTone === "red"
                          ? "text-ex-red"
                          : "text-ex-yellow"
                      }`}
                    >
                      {formatPipsSigned(cfP50)}
                    </span>
                    <span className="text-right text-ex-muted">
                      {formatPipsSigned(sc.median_pips)}{" "}
                      <span className="text-[10px]">(n={sc.sample_count})</span>
                    </span>
                  </div>
                );
              })}
            </div>
          </Section>

          {/* Evaluasi Walk-Forward Kontinu */}
          <Section label={`Validasi OOS Walk-Forward (${evalMeta.selected_model})`}>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs tabular-nums pb-2">
              {isFomc ? (
                <>
                  <div>
                    <div className="text-[11px] text-ex-muted">Akurasi OOS</div>
                    <div className="font-semibold text-ex-text">
                      {evalMeta.direction_hit_rate_pct != null
                        ? `${evalMeta.direction_hit_rate_pct.toFixed(1)}%`
                        : "--"}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-ex-muted">Brier vs Base</div>
                    <div className="font-semibold text-ex-text">
                      {evalMeta.brier_score?.toFixed(3) ?? "--"} vs{" "}
                      {evalMeta.baseline_brier_score?.toFixed(3) ?? "--"}
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <div>
                    <div className="text-[11px] text-ex-muted">MAE vs Baseline</div>
                    <div className="font-semibold text-ex-text">
                      {evalMeta.mae_model} vs {evalMeta.mae_baseline}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-ex-muted">Skill MAE</div>
                    <div
                      className={`font-semibold ${
                        evalMeta.mae_skill_pct > 0 ? "text-ex-blue" : "text-ex-red"
                      }`}
                    >
                      {evalMeta.mae_skill_pct >= 0 ? "+" : ""}
                      {evalMeta.mae_skill_pct.toFixed(1)}%
                    </div>
                  </div>
                </>
              )}
              <div>
                <div className="text-[11px] text-ex-muted">Cakupan P10–P90</div>
                <div className="font-semibold text-ex-text">
                  {evalMeta.interval_80_coverage_pct != null
                    ? `${evalMeta.interval_80_coverage_pct.toFixed(1)}%`
                    : "--"}{" "}
                  <span className="text-[10px] font-normal text-ex-muted">
                    (n={evalMeta.n_oos})
                  </span>
                </div>
              </div>
              <div>
                <div className="text-[11px] text-ex-muted">XAU Range Rank IC</div>
                <div className="font-semibold text-ex-blue">
                  {xau.xau_oos_evaluation ? `${xau.xau_oos_evaluation.range_rank_ic}` : "--"}{" "}
                  <span className="text-[10px] font-normal text-ex-muted">
                    ({xau.xau_oos_evaluation ? `Cov80 ${xau.xau_oos_evaluation.interval_80_coverage_pct ?? "--"}%` : ""})
                  </span>
                </div>
              </div>
            </div>

            {evalMeta.candidates && (
              <div className="mt-1.5 pt-2 border-t border-ex-border/50 text-[11px] tabular-nums">
                <div className="text-ex-muted mb-1 font-medium">
                  Arena Benchmark Deep Learning (LSTM vs GRU vs Temporal Transformer)
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {Object.entries(evalMeta.candidates).map(([name, m]) => {
                    const isBest = name === evalMeta.selected_model;
                    return (
                      <div
                        key={name}
                        className={`rounded-md px-2.5 py-1.5 border ${
                          isBest
                            ? "border-ex-blue/50 bg-ex-blue/5"
                            : "border-ex-border/60 bg-ex-surface/40"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="font-medium text-ex-text truncate">
                            {name.replace("PyTorch_", "")}
                          </span>
                          {isBest && <Badge tone="blue">Juara</Badge>}
                        </div>
                        <div className="text-[10px] text-ex-muted mt-0.5">
                          {isFomc
                            ? `Brier ${m.brier_score?.toFixed(3) ?? "--"} · Acc ${m.accuracy_pct ?? "--"}%`
                            : `MAE ${m.mae ?? "--"} (${typeof m.mae_skill_pct === "number" ? `${m.mae_skill_pct >= 0 ? "+" : ""}${m.mae_skill_pct}%` : "--"})`}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </Section>
        </div>
      </div>

      {/* Seksi Baru: Riwayat Training (Kurva Loss) & Uji Walk-Forward OOS */}
      <Section label="Riwayat Training & Testing OOS (PyTorch Deep Learning)">
        <details className="group" open>
          <summary className="cursor-pointer text-xs text-ex-muted hover:text-ex-text flex items-center justify-between pb-2">
            <span>
              Kurva konvergensi epoch, tabel split Expanding Walk-Forward (4 fold), dan riwayat uji OOS kontinu
            </span>
            <span className="text-[11px] text-ex-muted group-open:hidden">Buka detail</span>
            <span className="text-[11px] text-ex-muted hidden group-open:inline">Tutup detail</span>
          </summary>

          <div className="space-y-4 pt-1">
            {/* Kurva Loss Stage 1 & Stage 2 */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {evalMeta.training_history ? (
                <LossCurveSvg
                  title={`Stage 1 · ${shortCodeLabel(active.event_code)} (${evalMeta.selected_model.replace("PyTorch_", "")})`}
                  epochs={evalMeta.training_history.epochs}
                  bestEpoch={evalMeta.training_history.best_epoch}
                  bestValLoss={evalMeta.training_history.best_val_loss}
                />
              ) : null}
              {xau.xau_oos_evaluation?.training_history ? (
                <LossCurveSvg
                  title={`Stage 2 · XAU/USD Quantile (${xau.xau_oos_evaluation.selected_model.replace("PyTorch_", "")})`}
                  epochs={xau.xau_oos_evaluation.training_history.epochs}
                  bestEpoch={xau.xau_oos_evaluation.training_history.best_epoch}
                  bestValLoss={xau.xau_oos_evaluation.training_history.best_val_loss}
                />
              ) : null}
            </div>

            {/* Tabel 4-Fold Expanding Walk-Forward CV */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-[11px] tabular-nums">
              {evalMeta.fold_history && evalMeta.fold_history.length > 0 && (
                <div>
                  <div className="text-ex-muted font-medium mb-1.5">
                    Split Walk-Forward Stage 1 ({shortCodeLabel(active.event_code)})
                  </div>
                  <div className="grid grid-cols-[auto_1fr_1fr_auto] gap-2 text-ex-muted pb-1 border-b border-ex-border">
                    <span>Fold</span>
                    <span>Train / Val</span>
                    <span>OOS Test</span>
                    <span className="text-right">OOS {evalMeta.fold_history[0]?.oos_metric_name}</span>
                  </div>
                  {evalMeta.fold_history.map((f) => (
                    <div
                      key={f.fold}
                      className="grid grid-cols-[auto_1fr_1fr_auto] gap-2 py-1 border-b border-ex-border/30 last:border-b-0 items-center"
                    >
                      <span className="font-medium text-ex-text">F{f.fold}</span>
                      <span className="text-ex-muted truncate" title={f.train_span}>
                        {f.train_n}+{f.val_n} ({f.train_span})
                      </span>
                      <span className="text-ex-text truncate" title={f.test_span}>
                        {f.test_n} ({f.test_span})
                      </span>
                      <span className="text-right text-ex-blue font-medium">
                        {f.oos_metric}
                        {typeof f.baseline_metric === "number" ? ` / ${f.baseline_metric}` : ""}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {/* Riwayat OOS Kontinu Prediksi vs Aktual */}
              {combinedRecords.length > 0 && (
                <div>
                  <div className="text-ex-muted font-medium mb-1.5">
                    Uji OOS Terbaru (Prediksi Kontinu P50 [P10–P90] vs Aktual)
                  </div>
                  <div className="grid grid-cols-[auto_1fr_auto_auto] gap-2 text-ex-muted pb-1 border-b border-ex-border">
                    <span>Tanggal</span>
                    <span>Prediksi [P10..P90]</span>
                    <span className="text-right">Aktual</span>
                    <span className="text-right">Interval 80%</span>
                  </div>
                  {combinedRecords.map((rec, i) => (
                    <div
                      key={`${rec.release_timestamp_utc}-${i}`}
                      className="grid grid-cols-[auto_1fr_auto_auto] gap-2 py-1 border-b border-ex-border/30 last:border-b-0 items-center"
                    >
                      <span className="text-ex-muted">
                        {formatUtcShort(rec.release_timestamp_utc).split(" · ")[0]}
                      </span>
                      <span className="text-ex-text truncate">
                        {formatMacroValue(rec.predicted_p50, active.event_code)}{" "}
                        <span className="text-[10px] text-ex-muted">
                          [{formatMacroValue(rec.predicted_p10, active.event_code)}..
                          {formatMacroValue(rec.predicted_p90, active.event_code)}]
                        </span>
                      </span>
                      <span className="text-right font-semibold text-ex-text">
                        {formatMacroValue(rec.actual_value, active.event_code)}
                      </span>
                      <span className="text-right">
                        <Badge tone={rec.within_80_interval ? "blue" : "yellow"}>
                          {rec.within_80_interval ? "Dalam P10–P90" : `Err ${rec.abs_error}`}
                        </Badge>
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-ex-border/40 text-[11px] text-ex-muted tabular-nums">
              <div>
                {bundle.archive
                  ? `Arsip permanen: ${bundle.archive.macro_total_rows} baris Makro (${bundle.archive.macro_live_pending_rows} live pending) · ${bundle.archive.xau_total_rows} baris XAU/USD · ${bundle.archive.snapshots_total_rows} snapshot pra-rilis.`
                  : "Ekspor seluruh pasangan Prediksi vs Aktual (OOS historis + Live) untuk riset lanjutan:"}
              </div>
              <div className="flex items-center gap-2">
                <a
                  href="/api/v1/analytics/event-archive?dataset=macro&format=csv"
                  download="macro_pred_vs_actual.csv"
                  className="px-2 py-0.5 rounded border border-ex-border text-ex-text hover:border-ex-blue hover:text-ex-blue transition-colors"
                >
                  Unduh CSV Makro
                </a>
                <a
                  href="/api/v1/analytics/event-archive?dataset=xau&format=csv"
                  download="xau_pred_vs_actual.csv"
                  className="px-2 py-0.5 rounded border border-ex-border text-ex-text hover:border-ex-blue hover:text-ex-blue transition-colors"
                >
                  Unduh CSV XAU
                </a>
              </div>
            </div>
          </div>
        </details>
      </Section>

      <Footnote>
        Model memprediksi nilai kontinu (regresi multi-kuantil P10–P90, bukan label diskrit Up/Down/Netral) menggunakan fitur strict Point-in-Time sebelum rilis, lalu menskalakan dampak kontinu XAU/USD saat rilis. Untuk riset &amp; edukasi pasar (FR-10), bukan saran transaksi.
      </Footnote>
    </div>
  );
}
