"use client";

import React from "react";
import { FileSpreadsheet } from "lucide-react";
import { ActionButton, Badge, BentoCard, DockBody, EmptyNote, Footnote, KpiCard, type Tone } from "./dock-ui";

export interface EventCodeOption {
  code: "nfp" | "cpi" | "fomc" | "pce";
  label: string;
  nextDateLabel: string | null;
}

const BULAN_ID = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "Mei",
  "Jun",
  "Jul",
  "Agu",
  "Sep",
  "Okt",
  "Nov",
  "Des",
];

function formatDateId(dateStr: string | null | undefined): string {
  if (!dateStr) return "n/a";
  const d = new Date(`${dateStr.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  return `${String(d.getUTCDate()).padStart(2, "0")} ${BULAN_ID[d.getUTCMonth()] ?? ""} ${d.getUTCFullYear()}`;
}

function formatMacroMetric(val: number | null | undefined, code: string): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return "--";
  const s = code.toUpperCase();
  if (s.includes("NFP")) return `${val.toFixed(2)} jt`;
  if (s.includes("FOMC") || s.includes("CPI") || s.includes("PCE")) return `${val.toFixed(2)}%`;
  return val.toFixed(2);
}

function reactionUsdText(pips: number | null | undefined): string {
  if (pips === undefined || pips === null || !Number.isFinite(pips)) return "--";
  const usd = pips / 10;
  return `${usd > 0 ? "+" : usd < 0 ? "-" : ""}$${Math.abs(usd).toFixed(2)}`;
}

function reactionPipsText(pips: number | null | undefined): string {
  if (pips === undefined || pips === null || !Number.isFinite(pips)) return "--";
  return `${pips > 0 ? "+" : ""}${pips}p`;
}

function reactionTone(pips: number | null | undefined): Tone {
  if (pips === undefined || pips === null || !Number.isFinite(pips)) return "muted";
  return pips > 0 ? "blue" : pips < 0 ? "red" : "muted";
}

export default function EventStudyPanel({
  selectedEventCode,
  eventCodeOptions,
  onSelectEventCode,
  eventStudyData,
  onExportCsv,
}: {
  selectedEventCode: string;
  eventCodeOptions: EventCodeOption[];
  onSelectEventCode: (code: "nfp" | "cpi" | "fomc" | "pce") => void;
  eventStudyData: any;
  onExportCsv: () => void;
}) {
  const reactionFor = (minutes: number) =>
    eventStudyData?.reactions?.find?.((r: any) => r.windowMinutes === minutes) ?? null;
  const r5 = reactionFor(5);
  const r15 = reactionFor(15);
  const r60 = reactionFor(60);

  const stats = eventStudyData?.aggregatedStats ?? null;
  const sortedLogs: any[] = Array.isArray(eventStudyData?.historicalLogs)
    ? [...eventStudyData.historicalLogs].sort((a: any, b: any) =>
        String(b.date ?? "").localeCompare(String(a.date ?? ""))
      )
    : [];

  const bullPct = stats?.positiveReactionsPct ?? 50;
  const bearPct = stats?.negativeReactionsPct ?? 50;

  const latestReleaseEpoch = (() => {
    const rid = String(r15?.releaseId ?? r5?.releaseId ?? r60?.releaseId ?? "");
    const sec = Number(rid.split("-").pop());
    return Number.isFinite(sec) && sec > 1_000_000_000 ? sec : null;
  })();
  const latestReleaseLabel = latestReleaseEpoch
    ? formatDateId(new Date(latestReleaseEpoch * 1000).toISOString().slice(0, 10))
    : sortedLogs[0]?.date
    ? formatDateId(sortedLogs[0].date)
    : "Latest Release";

  return (
    <DockBody className="space-y-3">
      {/* Selector Event + Export CSV */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-ui-border bg-ui-canvas p-0.5">
          {eventCodeOptions.map((ev) => {
            const isSel = selectedEventCode === ev.code;
            return (
              <button
                key={ev.code}
                type="button"
                onClick={() => onSelectEventCode(ev.code)}
                className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors flex items-center gap-1.5 ${
                  isSel
                    ? "bg-ui-elevated text-ui-ink"
                    : "text-ui-ink-secondary hover:text-ui-ink"
                }`}
              >
                <span>{ev.label}</span>
                {ev.nextDateLabel && (
                  <span className="text-[10px] font-mono text-ui-ink-muted">
                    {ev.nextDateLabel}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <ActionButton onClick={onExportCsv} title="Unduh tabel studi event sebagai CSV">
          <FileSpreadsheet className="w-3.5 h-3.5 text-ui-ink-secondary" />
          <span>Export CSV</span>
        </ActionButton>
      </div>

      {/* 4-Card KPI Strip (Aurum Page 03) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
        <KpiCard
          label="TOTAL RELEASES"
          value={stats?.totalReleases ?? "--"}
          sub={`${selectedEventCode.toUpperCase()} empirical sample`}
        />
        <KpiCard
          label="MEAN 15M MOVE"
          value={reactionUsdText(stats?.meanDeltaPips)}
          tone={reactionTone(stats?.meanDeltaPips)}
          sub={
            stats
              ? `${reactionPipsText(stats.meanDeltaPips)} · Median ${reactionUsdText(
                  stats.medianDeltaPips
                )}`
              : "Menunggu data"
          }
        />
        <KpiCard
          label="DIRECTIONAL SPLIT"
          value={stats ? `${stats.directionalConsistency}%` : "--"}
          tone="yellow"
          sub={
            stats
              ? `${stats.positiveReactionsPct}% naik · ${stats.negativeReactionsPct}% turun`
              : "--"
          }
        />
        <KpiCard
          label="AVG RETRACE TIME"
          value={stats?.avgRetraceMinutes != null ? `${stats.avgRetraceMinutes} min` : "--"}
          tone="yellow"
          sub="Post-announcement spike"
        />
      </div>

      {/* 2-Column Bento: Reaction Windows + Historical Release Log */}
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,0.75fr)_minmax(0,1.45fr)] gap-3">
        <BentoCard
          title="Reaction Windows"
          aside={<span className="text-[11px] font-mono text-ui-ink-muted">{latestReleaseLabel}</span>}
        >
          <div className="space-y-4">
            {[
              { label: "+5 Minutes", reaction: r5 },
              { label: "+15 Minutes", reaction: r15 },
              { label: "+60 Minutes", reaction: r60 },
            ].map(({ label, reaction }) => {
              const dp = reaction?.deltaPips as number | null | undefined;
              const tone = reactionTone(dp);
              return (
                <div key={label} className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs font-mono tabular-nums">
                    <span className="font-sans font-medium text-ui-ink">{label}</span>
                    <span
                      className={`font-semibold ${
                        tone === "blue"
                          ? "text-ui-bull"
                          : tone === "red"
                          ? "text-ui-bear"
                          : "text-ui-ink-secondary"
                      }`}
                    >
                      {reactionUsdText(dp)} ({reactionPipsText(dp)})
                    </span>
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-ui-elevated overflow-hidden flex">
                    <div className="h-full bg-ui-bull" style={{ width: `${bullPct}%` }} />
                    <div className="h-full bg-ui-bear flex-1" />
                  </div>
                  <div className="flex items-center justify-between text-[10px] font-mono tabular-nums">
                    <span className="text-ui-bull">{bullPct}% Up</span>
                    <span className="text-ui-bear">{bearPct}% Down</span>
                  </div>
                </div>
              );
            })}

            {eventStudyData?.surprise ? (
              <div className="pt-2 border-t border-ui-border-subtle flex items-center justify-between text-xs">
                <span className="text-ui-ink-secondary">Last Release Surprise</span>
                <Badge tone="yellow">
                  {eventStudyData.surprise.zScore > 0 ? "+" : ""}
                  {eventStudyData.surprise.zScore.toFixed(2)}σ
                </Badge>
              </div>
            ) : null}
          </div>
        </BentoCard>

        <BentoCard
          title={`Historical ${selectedEventCode.toUpperCase()} Release Log`}
          aside={
            <span className="text-[11px] font-mono text-ui-ink-muted">
              Latest {sortedLogs.length} verified
            </span>
          }
        >
          {sortedLogs.length > 0 ? (
            <div className="overflow-x-auto dock-scroll -mx-1 px-1 max-h-[280px] overflow-y-auto">
              <div className="min-w-[540px] text-xs font-mono tabular-nums">
                <div className="grid grid-cols-[1.05fr_0.8fr_0.8fr_1.15fr_1fr_0.8fr] gap-2 text-[10px] uppercase tracking-wider text-ui-ink-muted pb-2 border-b border-ui-border">
                  <span>Date</span>
                  <span>Actual</span>
                  <span>Prev</span>
                  <span>Surprise</span>
                  <span className="text-right">15M ΔXAU</span>
                  <span className="text-right">Status</span>
                </div>
                {sortedLogs.map((log, i) => {
                  const isPending = log.actual == null && log.pips == null;
                  return (
                    <div
                      key={`${log.date}-${i}`}
                      className="grid grid-cols-[1.05fr_0.8fr_0.8fr_1.15fr_1fr_0.8fr] gap-2 py-2 border-b border-ui-border-subtle last:border-b-0 items-center hover:bg-ui-hover/40"
                    >
                      <span className="text-ui-ink-secondary">{formatDateId(log.date)}</span>
                      <span className="font-semibold text-ui-ink">
                        {formatMacroMetric(log.actual, selectedEventCode)}
                      </span>
                      <span className="text-ui-ink-secondary">
                        {formatMacroMetric(log.previous, selectedEventCode)}
                      </span>
                      <span className="text-ui-warn truncate">
                        {log.surprise ?? (isPending ? "Pending" : "--")}
                      </span>
                      <span
                        className={`text-right font-semibold ${
                          log.direction === "bullish"
                            ? "text-ui-bull"
                            : log.direction === "bearish"
                            ? "text-ui-bear"
                            : "text-ui-ink-secondary"
                        }`}
                      >
                        {log.pips != null
                          ? `${reactionUsdText(log.pips)} (${log.pips > 0 ? "+" : ""}${log.pips}p)`
                          : "--"}
                      </span>
                      <span className="text-right">
                        <Badge tone={isPending ? "muted" : "blue"}>
                          {isPending ? "Scheduled" : "Verified"}
                        </Badge>
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <EmptyNote>Data studi event belum tersedia.</EmptyNote>
          )}
        </BentoCard>
      </div>

      <Footnote>
        Kejutan (σ) dihitung dari selisih angka aktual terhadap rilis sebelumnya dibagi standar deviasi historis.
      </Footnote>
    </DockBody>
  );
}
