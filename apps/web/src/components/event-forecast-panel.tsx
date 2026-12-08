"use client";

import React, { useEffect, useMemo, useState } from "react";
import type { EventForecastBundleResponse, UpcomingEventForecast } from "@repo/types";
import { Activity, ChevronRight } from "lucide-react";
import { Badge, BentoCard, EmptyNote, Footnote, KpiCard, type Tone } from "./dock-ui";
import ModelDiagnosticsView from "./model-diagnostics-view";
import {
  formatCountdownUntil,
  formatMacroValue,
  formatPipsSigned,
  formatUsdDelta,
  formatUsdDeltaShort,
  formatWibDateChip,
  formatWibShortTime,
  shortCodeLabel,
} from "../lib/forecast-format";

function ReleaseQuantileTrack({
  p10,
  p50,
  p90,
}: {
  p10: number;
  p50: number;
  p90: number;
}) {
  const span = Math.max(p90 - p10, 1e-6);
  const pct50 = Math.min(96, Math.max(4, ((p50 - p10) / span) * 100));

  return (
    <div className="space-y-1.5 mb-4">
      <div className="flex items-center justify-between text-[11px] font-mono tabular-nums">
        <span className="text-ui-bear font-semibold">P10 {formatUsdDelta(p10)}</span>
        <span className="text-ui-bull font-semibold">P50 {formatUsdDelta(p50)}</span>
        <span className="text-ui-bull font-semibold">P90 {formatUsdDelta(p90)}</span>
      </div>
      <div className="relative h-2 w-full rounded-full bg-ui-elevated overflow-hidden flex">
        <div className="h-full bg-ui-bear-span" style={{ width: `${pct50}%` }} />
        <div className="h-full bg-ui-bull-span flex-1" />
        <div
          className="absolute top-0 bottom-0 w-1 rounded-full bg-ui-ink shadow"
          style={{ left: `calc(${pct50}% - 2px)` }}
          title={`1H Median projection P50: ${formatUsdDelta(p50)} (${formatPipsSigned(p50)})`}
        />
      </div>
      <div className="flex items-center justify-between text-[10px] text-ui-ink-muted">
        <span>Downside tail</span>
        <span>1H Median projection</span>
        <span>Upside tail</span>
      </div>
    </div>
  );
}

function MacroDistributionBar({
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
  const allVals =
    anchorValue !== null && anchorValue !== undefined && Number.isFinite(anchorValue)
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
    <div className="space-y-1.5 pt-1">
      <div className="relative h-2.5 w-full rounded-full bg-ui-elevated overflow-hidden">
        <div
          className="absolute top-0 bottom-0 bg-ui-range-band rounded-full"
          style={{ left: `${left10}%`, width: `${Math.max(2, right90 - left10)}%` }}
        />
        <div
          className="absolute top-0 bottom-0 bg-ui-bull/45 rounded-full"
          style={{ left: `${left25}%`, width: `${Math.max(2, right75 - left25)}%` }}
        />
        {posAnchor !== null && (
          <div
            className="absolute top-0 bottom-0 w-0.5 bg-ui-ink-muted"
            style={{ left: `${posAnchor}%` }}
            title={`Prev: ${formatFn(anchorValue!)}`}
          />
        )}
        <div
          className="absolute top-[-1px] bottom-[-1px] w-1 bg-ui-ink rounded-full"
          style={{ left: `calc(${pos50}% - 2px)` }}
          title={`Median P50: ${formatFn(p50)}`}
        />
      </div>
      <div className="flex items-center justify-between text-[10px] font-mono tabular-nums text-ui-ink-secondary">
        <span>P10 {formatFn(p10)}</span>
        <span className="text-ui-ink font-semibold">P50 {formatFn(p50)}</span>
        <span>P90 {formatFn(p90)}</span>
      </div>
    </div>
  );
}

export default function EventForecastPanel({
  bundle,
  livePrice,
  selectedEventCode,
  onSelectEventCode,
  hideSelectorRow = false,
}: {
  bundle: EventForecastBundleResponse | null;
  livePrice?: number | null;
  selectedEventCode?: string;
  onSelectEventCode?: (code: string) => void;
  hideSelectorRow?: boolean;
}) {
  const forecasts = useMemo(() => bundle?.forecasts ?? [], [bundle]);
  const [internalCode, setInternalCode] = useState<string>("");
  const [showDiagnostics, setShowDiagnostics] = useState(false);

  const effectiveCode = selectedEventCode || internalCode;

  useEffect(() => {
    if (forecasts.length === 0) return;
    if (!effectiveCode || !forecasts.some((f) => f.event_code === effectiveCode)) {
      setInternalCode(forecasts[0]!.event_code);
    }
  }, [forecasts, effectiveCode]);

  const active: UpcomingEventForecast | null = useMemo(() => {
    if (forecasts.length === 0) return null;
    return forecasts.find((f) => f.event_code === effectiveCode) ?? forecasts[0] ?? null;
  }, [forecasts, effectiveCode]);

  if (!bundle || bundle.status === "unavailable" || forecasts.length === 0 || !active) {
    return (
      <EmptyNote>
        Proyeksi event makro pra-rilis belum tersedia — menunggu layanan sentiment menjalankan Pre-Event Forecaster.
      </EmptyNote>
    );
  }

  if (showDiagnostics) {
    return (
      <ModelDiagnosticsView
        bundle={bundle}
        active={active}
        onBack={() => setShowDiagnostics(false)}
      />
    );
  }

  const xau = active.xau_impact;
  const evalMeta = active.oos_evaluation;
  const isFomc = active.event_code === "fomc";

  const pipsP50 = xau.predicted_pips_p50 ?? xau.expected_median_pips;
  const pipsP10 = xau.predicted_pips_p10 ?? pipsP50 - (xau.predicted_release_range_pips ?? 60) * 0.5;
  const pipsP90 = xau.predicted_pips_p90 ?? pipsP50 + (xau.predicted_release_range_pips ?? 60) * 0.5;
  const relRangePips = xau.predicted_release_range_pips ?? xau.typical_release_range_pips;
  const relRangeUsd = xau.predicted_release_range_usd ?? relRangePips / 10.0;

  const isDivergent = xau.direction_alignment === "DIVERGENT_PRICED_IN";
  const theoryBias = xau.macro_theory_bias ?? "NEUTRAL";

  const regimeDisplay = (() => {
    if (isDivergent) {
      if (theoryBias === "BEARISH") return { title: "Makro TURUN", tone: "red" as Tone };
      if (theoryBias === "BULLISH") return { title: "Makro NAIK", tone: "blue" as Tone };
      return { title: "2 Arah", tone: "yellow" as Tone };
    }
    if (xau.expected_bias === "BULLISH") return { title: "Bias NAIK", tone: "blue" as Tone };
    if (xau.expected_bias === "BEARISH") return { title: "Bias TURUN", tone: "red" as Tone };
    return { title: "2 Arah", tone: "yellow" as Tone };
  })();

  const volLabel =
    xau.volatility_regime === "TINGGI"
      ? "High Vol"
      : xau.volatility_regime === "RENDAH"
      ? "Low Vol"
      : "Normal";
  const volTone: Tone =
    xau.volatility_regime === "TINGGI" ? "yellow" : xau.volatility_regime === "RENDAH" ? "muted" : "blue";

  // FOMC probabilities + FedWatch comparison
  const probs = active.fomc_probabilities;
  const fwProbs = active.fedwatch_market_implied?.probabilities ?? null;
  const dominantProbPct = probs
    ? Math.max(probs.hike, probs.hold, probs.cut) * 100
    : null;
  const hikeDiffPct =
    probs && fwProbs ? (probs.hike - fwProbs.hike) * 100 : null;

  return (
    <div className="space-y-3">
      {/* Optional inline event selector (hidden if page.tsx renders it in Workspace Control Bar) */}
      {!hideSelectorRow && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1 rounded-lg border border-ui-border bg-ui-canvas p-0.5">
            {forecasts.map((fc) => {
              const isSel = fc.event_code === active.event_code;
              return (
                <button
                  key={fc.event_code}
                  type="button"
                  onClick={() => {
                    setInternalCode(fc.event_code);
                    onSelectEventCode?.(fc.event_code);
                  }}
                  className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors flex items-center gap-1.5 ${
                    isSel
                      ? "bg-ui-elevated text-ui-ink"
                      : "text-ui-ink-secondary hover:text-ui-ink"
                  }`}
                >
                  <span>{shortCodeLabel(fc.event_code)}</span>
                  <span className="text-[10px] text-ui-ink-muted font-mono">
                    {formatWibDateChip(fc.release_timestamp_utc)}
                  </span>
                </button>
              );
            })}
          </div>
          <Badge tone="muted">{evalMeta.selected_model}</Badge>
        </div>
      )}

      {/* 4-Card KPI Strip (Aurum Page 1 Layout) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
        <KpiCard
          label="NEXT EVENT"
          aside={
            <span className="rounded bg-ui-elevated px-1.5 py-0.5 text-[10px] font-mono text-ui-ink-secondary">
              {formatCountdownUntil(active.release_timestamp_utc)}
            </span>
          }
          value={shortCodeLabel(active.event_code)}
          sub={formatWibShortTime(active.release_timestamp_utc)}
        />

        {isFomc ? (
          <KpiCard
            label="RATE FORECAST"
            aside={
              <span className="text-[11px] font-mono tabular-nums text-ui-ink-secondary">
                {active.predicted_p50 >= 0 ? "+" : ""}
                {active.predicted_p50.toFixed(1)} bps
              </span>
            }
            value={
              active.predicted_rate_p50 != null
                ? `${active.predicted_rate_p50.toFixed(2)}%`
                : "--"
            }
            sub={`${active.fomc_predicted_action ?? "HOLD"} consensus${
              dominantProbPct != null ? ` · ${dominantProbPct.toFixed(1)}%` : ""
            }`}
          />
        ) : (
          <KpiCard
            label="MACRO FORECAST"
            aside={
              <span className="text-[11px] font-mono tabular-nums text-ui-ink-secondary">
                {active.expected_delta_vs_previous >= 0 ? "+" : ""}
                {active.event_code === "nfp"
                  ? `${Math.round(active.expected_delta_vs_previous)}K`
                  : `${active.expected_delta_vs_previous.toFixed(3)}%`}
              </span>
            }
            value={formatMacroValue(active.predicted_p50, active.event_code)}
            tone={
              active.expected_delta_vs_previous < 0
                ? "blue"
                : active.expected_delta_vs_previous > 0
                ? "red"
                : "text"
            }
            sub={`Prev ${formatMacroValue(active.previous_value, active.event_code)}`}
          />
        )}

        <KpiCard
          label="1H GOLD SWING"
          aside={
            <span className="text-[11px] font-mono tabular-nums text-ui-ink-secondary">
              {Math.round(relRangePips)}p range
            </span>
          }
          value={`~$${relRangeUsd.toFixed(1)}`}
          tone="text"
          sub={`Empiris P50 ${formatUsdDeltaShort(pipsP50)} · ±$${Math.round(relRangeUsd)} band`}
        />

        <KpiCard
          label="REGIME & RISK"
          aside={
            <Badge tone={volTone}>
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  volTone === "yellow"
                    ? "bg-ui-warn"
                    : volTone === "blue"
                    ? "bg-ui-bull"
                    : "bg-ui-ink-muted"
                }`}
              />
              <span>{volLabel}</span>
            </Badge>
          }
          value={regimeDisplay.title}
          tone={regimeDisplay.tone}
          sub={
            isDivergent
              ? "Priced-In · Rawan 2 arah"
              : "Teori Makro & Empiris AI Sepakat"
          }
        />
      </div>

      {/* Middle 2-Column Bento */}
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,0.85fr)_minmax(0,1.45fr)] gap-3">
        {/* Left Card: Rate Probabilities (FOMC) OR Macro Distribution (CPI/PCE/NFP) */}
        {isFomc && probs ? (
          <BentoCard
            title="Rate Probabilities"
            aside={
              <div className="flex items-center gap-3 text-[11px] text-ui-ink-secondary">
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-sm bg-ui-ink inline-block" /> Model
                </span>
                {fwProbs && (
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-sm bg-ui-fedwatch inline-block" /> FedWatch
                  </span>
                )}
              </div>
            }
          >
            <div className="space-y-3.5 flex-1">
              {[
                {
                  label: "Hike",
                  bps: "+25 bps",
                  modelPct: probs.hike * 100,
                  fwPct: fwProbs ? fwProbs.hike * 100 : null,
                },
                {
                  label: "Hold",
                  bps: "0 bps",
                  modelPct: probs.hold * 100,
                  fwPct: fwProbs ? fwProbs.hold * 100 : null,
                },
                {
                  label: "Cut",
                  bps: "-25 bps",
                  modelPct: probs.cut * 100,
                  fwPct: fwProbs ? fwProbs.cut * 100 : null,
                },
              ].map((row) => (
                <div key={row.label} className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-ui-ink">{row.label}</span>
                      <span className="text-[11px] font-mono text-ui-ink-muted">{row.bps}</span>
                    </div>
                    <div className="flex items-center gap-2.5 font-mono tabular-nums">
                      <span className="font-semibold text-ui-ink">{row.modelPct.toFixed(1)}%</span>
                      {row.fwPct != null && (
                        <span className="text-[11px] text-ui-ink-muted">{row.fwPct.toFixed(1)}%</span>
                      )}
                    </div>
                  </div>
                  <div className="space-y-1">
                    <div className="h-1.5 w-full rounded-full bg-ui-elevated overflow-hidden">
                      <div
                        className="h-full rounded-full bg-ui-ink transition-all"
                        style={{ width: `${Math.min(100, Math.max(2, row.modelPct))}%` }}
                      />
                    </div>
                    {row.fwPct != null && (
                      <div className="h-1 w-full rounded-full bg-ui-elevated overflow-hidden">
                        <div
                          className="h-full rounded-full bg-ui-fedwatch transition-all"
                          style={{ width: `${Math.min(100, Math.max(2, row.fwPct))}%` }}
                        />
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>

            <p className="text-[11px] text-ui-ink-secondary mt-4 pt-3 border-t border-ui-border-subtle">
              {hikeDiffPct != null
                ? `Model prices ${hikeDiffPct >= 0 ? "+" : ""}${hikeDiffPct.toFixed(
                    1
                  )}% ${hikeDiffPct >= 0 ? "higher" : "lower"} hike odds than CME FedWatch (US 2Y ${
                    active.fedwatch_market_implied?.us2y_yield_pct?.toFixed(2) ?? "--"
                  }%).`
                : `Implied target rate ${active.predicted_rate_p50?.toFixed(2) ?? "--"}% vs prev ${active.previous_value.toFixed(
                    2
                  )}%.`}
            </p>
          </BentoCard>
        ) : (
          <BentoCard
            title={`Stage 1 · ${shortCodeLabel(active.event_code)} Distribution`}
            aside={<span className="text-[11px] font-mono text-ui-ink-secondary">{evalMeta.selected_model.replace("PyTorch_", "")}</span>}
          >
            <div className="space-y-3">
              <div className="flex items-baseline justify-between">
                <span className="text-xs text-ui-ink-secondary">Median Proyeksi (P50)</span>
                <span className="text-lg font-semibold font-mono tabular-nums text-ui-ink">
                  {formatMacroValue(active.predicted_p50, active.event_code)}
                </span>
              </div>
              <MacroDistributionBar
                p10={active.predicted_p10}
                p25={active.predicted_p25}
                p50={active.predicted_p50}
                p75={active.predicted_p75}
                p90={active.predicted_p90}
                anchorValue={active.previous_value}
                formatFn={(v) => formatMacroValue(v, active.event_code)}
              />
              {active.macro_context_snapshot && (
                <div className="pt-3 border-t border-ui-border-subtle grid grid-cols-2 gap-x-4 gap-y-1.5 text-[11px] font-mono tabular-nums">
                  <div className="flex justify-between">
                    <span className="text-ui-ink-muted">CPI y/y</span>
                    <span className="text-ui-ink">
                      {active.macro_context_snapshot.cpi_yoy_pct != null
                        ? `${active.macro_context_snapshot.cpi_yoy_pct.toFixed(2)}%`
                        : "--"}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-ui-ink-muted">Core CPI</span>
                    <span className="text-ui-ink">
                      {active.macro_context_snapshot.core_cpi_yoy_pct != null
                        ? `${active.macro_context_snapshot.core_cpi_yoy_pct.toFixed(2)}%`
                        : "--"}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-ui-ink-muted">UNRATE</span>
                    <span className="text-ui-ink">
                      {active.macro_context_snapshot.unrate_pct != null
                        ? `${active.macro_context_snapshot.unrate_pct.toFixed(1)}%`
                        : "--"}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-ui-ink-muted">US 2Y</span>
                    <span className="text-ui-ink">
                      {active.macro_context_snapshot.us2y_yield_pct != null
                        ? `${active.macro_context_snapshot.us2y_yield_pct.toFixed(2)}%`
                        : "--"}
                    </span>
                  </div>
                </div>
              )}
            </div>
          </BentoCard>
        )}

        {/* Right Card: 1H Release Scenarios */}
        <BentoCard
          title="1H Release Scenarios"
          aside={
            <span className="text-[11px] font-mono tabular-nums text-ui-ink-secondary">
              Expected Swing ±${relRangeUsd.toFixed(1)} ({Math.round(relRangePips)}p)
            </span>
          }
        >
          <ReleaseQuantileTrack p10={pipsP10} p50={pipsP50} p90={pipsP90} />

          <div className="overflow-x-auto dock-scroll -mx-1 px-1">
            <div className="min-w-[440px] text-xs font-mono tabular-nums">
              <div className="grid grid-cols-[1.35fr_0.55fr_0.85fr_0.9fr_0.75fr] gap-2 text-[10px] uppercase tracking-wider text-ui-ink-muted pb-2 border-b border-ui-border">
                <span>Scenario</span>
                <span className="text-right">Prob</span>
                <span className="text-right">XAU 1H</span>
                <span className="text-right">Target</span>
                <span className="text-right">Bias</span>
              </div>
              {xau.scenarios.map((sc) => {
                const cfP50 = sc.dl_predicted_pips_p50 ?? sc.median_pips;
                const thBias = sc.macro_theory_bias ?? (cfP50 > 5 ? "BULLISH" : cfP50 < -5 ? "BEARISH" : "NEUTRAL");
                const targetPrice =
                  livePrice != null && Number.isFinite(livePrice)
                    ? livePrice + cfP50 / 10.0
                    : null;
                const scTone: Tone =
                  cfP50 > 5 ? "blue" : cfP50 < -5 ? "red" : "muted";
                const biasBadgeLabel =
                  thBias === "BEARISH" ? "Bearish" : thBias === "BULLISH" ? "Bullish" : "Neutral";
                const biasBadgeTone: Tone =
                  thBias === "BEARISH" ? "red" : thBias === "BULLISH" ? "blue" : "muted";

                return (
                  <div
                    key={sc.scenario}
                    title={sc.trigger_condition}
                    className="grid grid-cols-[1.35fr_0.55fr_0.85fr_0.9fr_0.75fr] gap-2 py-2 border-b border-ui-border-subtle last:border-b-0 items-center hover:bg-ui-hover/30"
                  >
                    <span className="font-sans font-medium text-ui-ink truncate">{sc.label}</span>
                    <span className="text-right text-ui-ink-secondary">
                      {sc.probability_pct.toFixed(1)}%
                    </span>
                    <span
                      className={`text-right font-semibold ${
                        scTone === "blue"
                          ? "text-ui-bull"
                          : scTone === "red"
                          ? "text-ui-bear"
                          : "text-ui-ink"
                      }`}
                    >
                      {formatUsdDelta(cfP50)}
                    </span>
                    <span className="text-right text-ui-ink">
                      {targetPrice != null ? `$${targetPrice.toFixed(2)}` : "--"}
                    </span>
                    <span className="text-right">
                      <Badge tone={biasBadgeTone}>{biasBadgeLabel}</Badge>
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          {isDivergent && xau.alignment_explanation ? (
            <div className="mt-3 rounded-lg border border-ui-warn-border bg-ui-warn-bg/50 px-3 py-1.5 text-[11px] text-ui-warn leading-snug">
              Catatan Priced-In: {xau.alignment_explanation}
            </div>
          ) : null}
        </BentoCard>
      </div>

      {/* Bottom Interactive Bar -> Opens Page 06 Model Diagnostics & Permanent Archive */}
      <button
        type="button"
        onClick={() => setShowDiagnostics(true)}
        className="w-full rounded-xl border border-ui-border bg-ui-surface hover:bg-ui-elevated px-4 py-2.5 flex items-center justify-between gap-3 text-left transition-colors group"
      >
        <div className="flex flex-wrap items-center gap-2 min-w-0 text-xs">
          <Activity className="w-3.5 h-3.5 text-ui-ink-secondary shrink-0" />
          <span className="font-semibold text-ui-ink">Model Diagnostics &amp; Feature Saliency</span>
          <span className="text-ui-ink-muted font-mono text-[11px] truncate">
            · {evalMeta.selected_model} · OOS Hit{" "}
            {evalMeta.direction_hit_rate_pct != null
              ? `${evalMeta.direction_hit_rate_pct.toFixed(1)}%`
              : "--"}{" "}
            · Slope {xau.beta_pips_per_sigma >= 0 ? "+" : ""}
            {xau.beta_pips_per_sigma.toFixed(1)}p/1σ
          </span>
        </div>
        <div className="inline-flex items-center gap-1 text-xs font-medium text-ui-ink-secondary group-hover:text-ui-ink shrink-0">
          <span>Expand</span>
          <ChevronRight className="w-3.5 h-3.5" />
        </div>
      </button>

      <Footnote>
        Stage 1 memprediksi angka/keputusan makro AS pra-rilis; Stage 2 memetakan proyeksi tersebut menjadi skenario XAU/USD (untuk riset &amp; edukasi, bukan saran transaksi otomatis).
      </Footnote>
    </div>
  );
}
