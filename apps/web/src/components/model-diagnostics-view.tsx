"use client";

import React, { useEffect, useMemo, useState } from "react";
import type {
  EventForecastBundleResponse,
  TrainingEpochPoint,
  UpcomingEventForecast,
} from "@repo/types";
import { ArrowLeft, Download } from "lucide-react";
import { Badge, BentoCard, EmptyNote } from "./dock-ui";
import {
  FEATURE_LABELS,
  edgeBadgeMeta,
  formatMacroValue,
  formatPipsSigned,
  formatUtcShort,
  shortCodeLabel,
} from "../lib/forecast-format";

interface ArchiveApiRow {
  record_id?: string;
  source?: string;
  status?: string;
  event_code?: string;
  release_date?: string;
  release_timestamp_utc?: string;
  model_name?: string;
  predicted_p50?: number | null;
  actual_value?: number | null;
  abs_error?: number | null;
  pred_pips_p50?: number | null;
  actual_pips?: number | null;
  abs_error_pips?: number | null;
  within_80_interval?: boolean | null;
  direction_hit?: boolean | null;
}

interface ArchiveApiResponse {
  status: string;
  dataset?: string;
  total_rows?: number;
  summary?: {
    graded_count?: number;
    pending_count?: number;
    within_80_coverage_pct?: number | null;
    direction_hit_rate_pct?: number | null;
    mae?: number | null;
  };
  snapshots_total_rows?: number;
  rows?: ArchiveApiRow[];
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
  const h = 76;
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
    <div className="rounded-lg border border-ui-border-subtle bg-ui-canvas/70 p-2.5">
      <div className="flex items-center justify-between text-[11px] mb-1">
        <span className="font-medium text-ui-ink truncate">{title}</span>
        <span className="text-[10px] text-ui-ink-secondary font-mono tabular-nums shrink-0">
          Ep #{bestEpoch} {bestValLoss !== null ? `(val=${bestValLoss.toFixed(4)})` : ""}
        </span>
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} className="w-full h-16 overflow-visible">
        <line
          x1={bestX}
          y1={padY}
          x2={bestX}
          y2={h - padY}
          stroke="currentColor"
          className="text-ui-border"
          strokeDasharray="3 3"
          strokeWidth="1"
        />
        <polyline fill="none" stroke="var(--color-bull)" strokeWidth="1.6" points={trainPts} />
        {valPts && <polyline fill="none" stroke="var(--color-warn)" strokeWidth="1.6" points={valPts} />}
      </svg>
      <div className="flex items-center justify-between text-[10px] text-ui-ink-secondary font-mono tabular-nums mt-1">
        <div className="flex items-center gap-3">
          <span className="inline-flex items-center gap-1">
            <span className="w-2 h-0.5 bg-ui-bull inline-block" /> Train
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="w-2 h-0.5 bg-ui-warn inline-block" /> Val
          </span>
        </div>
        <span>1..{maxEp}</span>
      </div>
    </div>
  );
}

/** Halaman 06 — Model Diagnostics, Feature Saliency & Permanent Archive Prediksi vs Aktual. */
export default function ModelDiagnosticsView({
  bundle,
  active,
  onBack,
}: {
  bundle: EventForecastBundleResponse;
  active: UpcomingEventForecast;
  onBack: () => void;
}) {
  const [dataset, setDataset] = useState<"macro" | "xau">("macro");
  const [sourceFilter, setSourceFilter] = useState<"all" | "live" | "oos_walk_forward">("all");
  const [archiveRes, setArchiveRes] = useState<ArchiveApiResponse | null>(null);
  const [loadingArchive, setLoadingArchive] = useState(false);

  useEffect(() => {
    let cancelled = false;
    async function loadArchive() {
      setLoadingArchive(true);
      try {
        const qs = new URLSearchParams({
          dataset,
          source: sourceFilter,
          event_code: "all",
          format: "json",
          limit: "30",
        });
        const res = await fetch(`/api/v1/analytics/event-archive?${qs.toString()}`, {
          cache: "no-store",
          signal: AbortSignal.timeout(8000),
        });
        if (!cancelled && res.ok) {
          const json = (await res.json()) as ArchiveApiResponse;
          if (json.status === "ok") {
            setArchiveRes(json);
          }
        }
      } catch {
        // Fallback to scoreboard records from bundle below
      } finally {
        if (!cancelled) setLoadingArchive(false);
      }
    }
    void loadArchive();
    return () => {
      cancelled = true;
    };
  }, [dataset, sourceFilter]);

  const fallbackRows: ArchiveApiRow[] = useMemo(() => {
    const combined = [
      ...(bundle.scoreboard?.live_records ?? []),
      ...(bundle.scoreboard?.recent_oos_records ?? []),
    ];
    return combined
      .filter((r) => sourceFilter === "all" || r.source === sourceFilter)
      .slice(-20)
      .reverse()
      .map((r) => ({
        event_code: r.event_code,
        release_date: r.release_timestamp_utc.slice(0, 10),
        release_timestamp_utc: r.release_timestamp_utc,
        source: r.source,
        status: "graded",
        predicted_p50: r.predicted_p50,
        actual_value: r.actual_value,
        abs_error: r.abs_error,
        within_80_interval: r.within_80_interval,
        direction_hit: r.direction_hit,
      }));
  }, [bundle.scoreboard, sourceFilter]);

  const rows = useMemo(() => {
    if (archiveRes?.rows && archiveRes.rows.length > 0) {
      return [...archiveRes.rows].reverse();
    }
    return dataset === "macro" ? fallbackRows : [];
  }, [archiveRes, dataset, fallbackRows]);

  const evalMeta = active.oos_evaluation;
  const xau = active.xau_impact;
  const isFomc = active.event_code === "fomc";
  const edgeMeta = edgeBadgeMeta(evalMeta.edge_status);
  const totalArchiveRows =
    archiveRes?.total_rows ??
    (dataset === "macro" ? bundle.archive?.macro_total_rows : bundle.archive?.xau_total_rows) ??
    rows.length;

  const drivers = active.top_drivers ?? [];
  const maxImpact = Math.max(
    0.05,
    ...drivers.map((d) => Math.abs(Number.isFinite(d.impact) ? d.impact : 0))
  );

  return (
    <div className="space-y-3">
      {/* Top Action Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-ui-border bg-ui-surface px-3.5 py-2">
        <div className="flex flex-wrap items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1.5 rounded-lg border border-ui-border bg-ui-elevated px-2.5 py-1 text-[11px] font-medium text-ui-ink hover:bg-ui-hover transition-colors"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Event Prediction</span>
          </button>
          <span className="text-[13px] font-semibold text-ui-ink truncate">
            Model Diagnostics &amp; Permanent Archive ({shortCodeLabel(active.event_code)})
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {bundle.archive ? (
            <Badge tone="blue" title="Arsip PostgreSQL / JSONL tersimpan permanen">
              <span className="w-1.5 h-1.5 rounded-full bg-ui-bull" />
              <span>
                {bundle.archive.macro_total_rows + bundle.archive.xau_total_rows} Arsip ·{" "}
                {bundle.archive.snapshots_total_rows} Snapshots
              </span>
            </Badge>
          ) : null}
          <a
            href={`/api/v1/analytics/event-archive?dataset=${dataset}&source=${sourceFilter}&format=csv`}
            download={`${dataset}_pred_vs_actual.csv`}
            className="inline-flex items-center gap-1.5 rounded-lg border border-ui-border bg-ui-elevated px-2.5 py-1 text-[11px] font-medium text-ui-ink hover:bg-ui-hover transition-colors"
          >
            <Download className="w-3.5 h-3.5 text-ui-ink-secondary" />
            <span>Export CSV</span>
          </a>
        </div>
      </div>

      {/* Top 2-Column Bento: Walk-Forward OOS + PIT Feature Saliency */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <BentoCard
          title="Walk-Forward OOS Validation"
          subtitle={`Out-of-sample expanding window · ${evalMeta.selected_model}`}
          aside={<Badge tone={edgeMeta.tone}>{edgeMeta.label}</Badge>}
        >
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 mb-3">
            {isFomc ? (
              <div className="rounded-lg border border-ui-border-subtle bg-ui-canvas/70 p-2.5">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-ui-ink-muted">
                  FOMC Brier Score
                </div>
                <div className="text-lg font-semibold font-mono tabular-nums text-ui-bull mt-1">
                  {evalMeta.brier_score != null ? evalMeta.brier_score.toFixed(4) : "--"}
                </div>
                <div className="text-[10px] text-ui-ink-secondary font-mono tabular-nums mt-0.5">
                  vs {evalMeta.baseline_brier_score?.toFixed(4) ?? "--"} base
                </div>
              </div>
            ) : (
              <div className="rounded-lg border border-ui-border-subtle bg-ui-canvas/70 p-2.5">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-ui-ink-muted">
                  Skill MAE
                </div>
                <div
                  className={`text-lg font-semibold font-mono tabular-nums mt-1 ${
                    evalMeta.mae_skill_pct > 0 ? "text-ui-bull" : "text-ui-bear"
                  }`}
                >
                  {evalMeta.mae_skill_pct >= 0 ? "+" : ""}
                  {evalMeta.mae_skill_pct.toFixed(1)}%
                </div>
                <div className="text-[10px] text-ui-ink-secondary font-mono tabular-nums mt-0.5">
                  {evalMeta.mae_model ?? "--"} vs {evalMeta.mae_baseline ?? "--"}
                </div>
              </div>
            )}

            <div className="rounded-lg border border-ui-border-subtle bg-ui-canvas/70 p-2.5">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-ui-ink-muted">
                OOS Hit / Cov 80%
              </div>
              <div className="text-lg font-semibold font-mono tabular-nums text-ui-ink mt-1">
                {evalMeta.direction_hit_rate_pct != null
                  ? `${evalMeta.direction_hit_rate_pct.toFixed(1)}%`
                  : "--"}
              </div>
              <div className="text-[10px] text-ui-ink-secondary font-mono tabular-nums mt-0.5">
                Cov80 {evalMeta.interval_80_coverage_pct?.toFixed(1) ?? "--"}% · n={evalMeta.n_oos}
              </div>
            </div>

            <div className="rounded-lg border border-ui-border-subtle bg-ui-canvas/70 p-2.5">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-ui-ink-muted">
                Stage 2 Range IC
              </div>
              <div className="text-lg font-semibold font-mono tabular-nums text-ui-bull mt-1">
                {xau.xau_oos_evaluation ? xau.xau_oos_evaluation.range_rank_ic.toFixed(3) : "--"}
              </div>
              <div className="text-[10px] text-ui-ink-secondary font-mono tabular-nums mt-0.5">
                Cov80 {xau.xau_oos_evaluation?.interval_80_coverage_pct?.toFixed(1) ?? "--"}% · Slope{" "}
                {xau.beta_pips_per_sigma >= 0 ? "+" : ""}
                {xau.beta_pips_per_sigma.toFixed(1)}p/1σ
              </div>
            </div>
          </div>

          {evalMeta.candidates ? (
            <div className="space-y-1.5 mb-3">
              {Object.entries(evalMeta.candidates).map(([name, m]) => {
                const isBest = name === evalMeta.selected_model;
                return (
                  <div
                    key={name}
                    className={`flex items-center justify-between gap-3 rounded-lg px-3 py-1.5 text-xs border ${
                      isBest
                        ? "border-ui-bull-border bg-ui-bull-bg/40 text-ui-ink"
                        : "border-ui-border-subtle bg-ui-canvas/50 text-ui-ink-secondary"
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="font-mono font-medium text-ui-ink truncate">{name}</span>
                      {isBest && <Badge tone="blue">Juara</Badge>}
                    </div>
                    <span className="font-mono text-[11px] tabular-nums shrink-0">
                      {isFomc
                        ? `Acc ${m.accuracy_pct ?? "--"}% · Brier ${m.brier_score?.toFixed(3) ?? "--"}`
                        : `MAE ${m.mae ?? "--"} · Skill ${typeof m.mae_skill_pct === "number" ? `${m.mae_skill_pct >= 0 ? "+" : ""}${m.mae_skill_pct}%` : "--"}`}
                    </span>
                  </div>
                );
              })}
            </div>
          ) : null}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {evalMeta.training_history ? (
              <LossCurveSvg
                title={`Stage 1 (${evalMeta.selected_model.replace("PyTorch_", "")})`}
                epochs={evalMeta.training_history.epochs}
                bestEpoch={evalMeta.training_history.best_epoch}
                bestValLoss={evalMeta.training_history.best_val_loss}
              />
            ) : null}
            {xau.xau_oos_evaluation?.training_history ? (
              <LossCurveSvg
                title={`Stage 2 (${xau.xau_oos_evaluation.selected_model.replace("PyTorch_", "")})`}
                epochs={xau.xau_oos_evaluation.training_history.epochs}
                bestEpoch={xau.xau_oos_evaluation.training_history.best_epoch}
                bestValLoss={xau.xau_oos_evaluation.training_history.best_val_loss}
              />
            ) : null}
          </div>

          {evalMeta.fold_history && evalMeta.fold_history.length > 0 ? (
            <div className="mt-3 pt-2.5 border-t border-ui-border-subtle overflow-x-auto dock-scroll">
              <div className="min-w-[320px] text-[11px] font-mono tabular-nums space-y-1">
                <div className="grid grid-cols-[auto_1fr_1fr_auto] gap-2 text-[10px] uppercase tracking-wider text-ui-ink-muted pb-1">
                  <span>Fold</span>
                  <span>Train/Val</span>
                  <span>OOS Span</span>
                  <span className="text-right">{evalMeta.fold_history[0]?.oos_metric_name ?? "OOS"}</span>
                </div>
                {evalMeta.fold_history.map((f) => (
                  <div
                    key={f.fold}
                    className="grid grid-cols-[auto_1fr_1fr_auto] gap-2 py-0.5 text-ui-ink-secondary items-center"
                  >
                    <span className="text-ui-ink font-semibold">F{f.fold}</span>
                    <span className="truncate">
                      {f.train_n}+{f.val_n} ({f.train_span})
                    </span>
                    <span className="truncate">
                      {f.test_n} ({f.test_span})
                    </span>
                    <span className="text-right text-ui-bull">
                      {f.oos_metric}
                      {typeof f.baseline_metric === "number" ? ` / ${f.baseline_metric}` : ""}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </BentoCard>

        <BentoCard
          title={`PIT Feature Saliency (${shortCodeLabel(active.event_code)})`}
          subtitle="Fitur point-in-time paling memengaruhi prediksi sebelum jadwal rilis"
          aside={<span className="text-[11px] text-ui-ink-muted">Top {drivers.length || 0} drivers</span>}
        >
          {drivers.length > 0 ? (
            <div className="space-y-3">
              {drivers.map((d, idx) => {
                const widthPct = Math.min(100, Math.max(8, (Math.abs(d.impact) / maxImpact) * 100));
                const isHawkish = d.direction === "up" || d.direction === "hawkish" || d.direction === "above_norm";
                return (
                  <div key={`${d.feature}-${idx}`} className="space-y-1">
                    <div className="flex items-center justify-between gap-3 text-xs">
                      <span className="text-ui-ink truncate font-medium">
                        {FEATURE_LABELS[d.feature] ?? d.feature}{" "}
                        <span className="text-[11px] font-mono text-ui-ink-muted">
                          ({Number.isFinite(d.value) ? d.value.toFixed(2) : "--"})
                        </span>
                      </span>
                      <span
                        className={`font-mono font-semibold tabular-nums shrink-0 ${
                          isHawkish ? "text-ui-warn" : "text-ui-bull"
                        }`}
                      >
                        {d.impact >= 0 ? "+" : ""}
                        {d.impact.toFixed(3)}
                      </span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-ui-elevated overflow-hidden">
                      <div
                        className={`h-full rounded-full ${isHawkish ? "bg-ui-warn" : "bg-ui-bull"}`}
                        style={{ width: `${widthPct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <EmptyNote>Fitur saliency point-in-time belum tersedia.</EmptyNote>
          )}

          {active.macro_context_snapshot ? (
            <div className="mt-4 pt-3 border-t border-ui-border-subtle">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-ui-ink-muted mb-2">
                Macro Context Point-in-Time (FRED + Futures)
              </div>
              <div className="rounded-lg border border-ui-border-subtle bg-ui-canvas/60 px-3 py-2 grid grid-cols-2 sm:grid-cols-3 gap-2 text-[11px] font-mono tabular-nums">
                <div>
                  <div className="text-ui-ink-muted text-[10px]">CPI y/y</div>
                  <div className="text-ui-ink font-medium">
                    {active.macro_context_snapshot.cpi_yoy_pct != null
                      ? `${active.macro_context_snapshot.cpi_yoy_pct.toFixed(2)}%`
                      : "--"}
                  </div>
                </div>
                <div>
                  <div className="text-ui-ink-muted text-[10px]">Core CPI y/y</div>
                  <div className="text-ui-ink font-medium">
                    {active.macro_context_snapshot.core_cpi_yoy_pct != null
                      ? `${active.macro_context_snapshot.core_cpi_yoy_pct.toFixed(2)}%`
                      : "--"}
                  </div>
                </div>
                <div>
                  <div className="text-ui-ink-muted text-[10px]">UNRATE</div>
                  <div className="text-ui-ink font-medium">
                    {active.macro_context_snapshot.unrate_pct != null
                      ? `${active.macro_context_snapshot.unrate_pct.toFixed(1)}%`
                      : "--"}
                  </div>
                </div>
                <div>
                  <div className="text-ui-ink-muted text-[10px]">US 2Y</div>
                  <div className="text-ui-ink font-medium">
                    {active.macro_context_snapshot.us2y_yield_pct != null
                      ? `${active.macro_context_snapshot.us2y_yield_pct.toFixed(2)}%`
                      : "--"}
                  </div>
                </div>
                <div>
                  <div className="text-ui-ink-muted text-[10px]">CME ZQ=F</div>
                  <div className="text-ui-ink font-medium">
                    {active.macro_context_snapshot.fedfunds_implied_rate_pct != null
                      ? `${active.macro_context_snapshot.fedfunds_implied_rate_pct.toFixed(2)}%`
                      : "--"}
                  </div>
                </div>
                <div>
                  <div className="text-ui-ink-muted text-[10px]">2s10s Spread</div>
                  <div className="text-ui-ink font-medium">
                    {active.macro_context_snapshot.yield_curve_2s10s_pct != null
                      ? `${active.macro_context_snapshot.yield_curve_2s10s_pct >= 0 ? "+" : ""}${active.macro_context_snapshot.yield_curve_2s10s_pct.toFixed(2)}%`
                      : "--"}
                  </div>
                </div>
              </div>
            </div>
          ) : null}
        </BentoCard>
      </div>

      {/* Bottom Card: Permanent Archive Prediksi vs Aktual */}
      <BentoCard
        title={
          <div className="flex flex-wrap items-center gap-2">
            <span>Permanent Archive (Prediksi vs Aktual · {totalArchiveRows} rows)</span>
            <Badge tone="blue">SQL / JSONL Immutable</Badge>
          </div>
        }
        aside={
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-lg border border-ui-border bg-ui-canvas p-0.5 text-[11px]">
              {(["macro", "xau"] as const).map((ds) => (
                <button
                  key={ds}
                  type="button"
                  onClick={() => setDataset(ds)}
                  className={`px-2 py-0.5 rounded-md font-medium transition-colors ${
                    dataset === ds
                      ? "bg-ui-elevated text-ui-ink"
                      : "text-ui-ink-secondary hover:text-ui-ink"
                  }`}
                >
                  {ds === "macro" ? "Macro" : "XAU"}
                </button>
              ))}
            </div>
            <div className="inline-flex rounded-lg border border-ui-border bg-ui-canvas p-0.5 text-[11px]">
              {(
                [
                  { id: "all", label: "All" },
                  { id: "live", label: "Live Locked" },
                  { id: "oos_walk_forward", label: "OOS" },
                ] as const
              ).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setSourceFilter(f.id)}
                  className={`px-2 py-0.5 rounded-md font-medium transition-colors ${
                    sourceFilter === f.id
                      ? "bg-ui-elevated text-ui-ink"
                      : "text-ui-ink-secondary hover:text-ui-ink"
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>
        }
      >
        {loadingArchive && rows.length === 0 ? (
          <EmptyNote>Memuat arsip Prediksi vs Aktual...</EmptyNote>
        ) : rows.length === 0 ? (
          <EmptyNote>Belum ada catatan arsip untuk filter ini.</EmptyNote>
        ) : (
          <div className="overflow-x-auto dock-scroll -mx-1 px-1 max-h-[260px] overflow-y-auto">
            <div className="min-w-[600px] text-xs font-mono tabular-nums">
              <div className="grid grid-cols-[0.9fr_0.7fr_0.95fr_0.9fr_0.9fr_0.8fr_0.75fr] gap-2 text-[10px] uppercase tracking-wider text-ui-ink-muted pb-2 border-b border-ui-border">
                <span>Date</span>
                <span>Event</span>
                <span>Provenance</span>
                <span className="text-right">Pred P50</span>
                <span className="text-right">Actual</span>
                <span className="text-right">Abs Err</span>
                <span className="text-right">80% Band</span>
              </div>
              {rows.slice(0, 25).map((row, idx) => {
                const code = String(row.event_code ?? "").toLowerCase();
                const isLive = row.source === "live";
                const isPending = row.status === "pending" || (row.actual_value == null && row.actual_pips == null);
                const predText =
                  dataset === "xau"
                    ? formatPipsSigned(row.pred_pips_p50)
                    : formatMacroValue(row.predicted_p50, code);
                const actText = isPending
                  ? "Pending"
                  : dataset === "xau"
                  ? formatPipsSigned(row.actual_pips)
                  : formatMacroValue(row.actual_value, code);
                const errText = isPending
                  ? "--"
                  : dataset === "xau"
                  ? row.abs_error_pips != null
                    ? `${row.abs_error_pips.toFixed(1)}p`
                    : "--"
                  : row.abs_error != null
                  ? code === "nfp"
                    ? `${Math.round(row.abs_error)}K`
                    : code === "fomc"
                    ? `${row.abs_error.toFixed(1)} bps`
                    : `${row.abs_error.toFixed(3)}%`
                  : "--";

                return (
                  <div
                    key={row.record_id ?? `${row.release_timestamp_utc}-${code}-${idx}`}
                    className="grid grid-cols-[0.9fr_0.7fr_0.95fr_0.9fr_0.9fr_0.8fr_0.75fr] gap-2 py-2 border-b border-ui-border-subtle last:border-b-0 items-center hover:bg-ui-hover/40"
                  >
                    <span className="text-ui-ink-secondary">
                      {row.release_date ?? formatUtcShort(row.release_timestamp_utc).split(" · ")[0]}
                    </span>
                    <span className="font-semibold text-ui-ink uppercase">{code || "--"}</span>
                    <span>
                      <Badge tone={isLive ? "blue" : "muted"}>
                        {isLive ? "Live Locked" : "OOS CV"}
                      </Badge>
                    </span>
                    <span className="text-right text-ui-ink">{predText}</span>
                    <span className="text-right font-semibold text-ui-ink">{actText}</span>
                    <span className="text-right text-ui-ink-secondary">{errText}</span>
                    <span className="text-right">
                      {isPending ? (
                        <Badge tone="yellow">Pending</Badge>
                      ) : row.within_80_interval ? (
                        <Badge tone="blue">Inside</Badge>
                      ) : (
                        <Badge tone="red">Outside</Badge>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </BentoCard>
    </div>
  );
}
