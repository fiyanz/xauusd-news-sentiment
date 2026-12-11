"use client";

import React from "react";
import { mapCalendarForecastEventCode, type EventForecastBundleResponse } from "@repo/types";
import { Badge, BentoCard, DockBody, EmptyNote, Footnote, ProvenanceTag } from "./dock-ui";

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

function formatDateId(dateStr: string | null | undefined, dateUtc?: number): string {
  if (dateUtc && Number.isFinite(dateUtc)) {
    const d = new Date(dateUtc * 1000);
    return `${String(d.getUTCDate()).padStart(2, "0")} ${BULAN_ID[d.getUTCMonth()] ?? ""} ${d.getUTCFullYear()}`;
  }
  if (!dateStr) return "n/a";
  const d = new Date(`${dateStr.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  return `${String(d.getUTCDate()).padStart(2, "0")} ${BULAN_ID[d.getUTCMonth()] ?? ""} ${d.getUTCFullYear()}`;
}

function formatWibAndUtcFromEpoch(
  dateUtc?: number,
  dateStr?: string | null,
  timeUtcStr?: string | null
): { wib: string; utc: string } {
  if (dateUtc && Number.isFinite(dateUtc)) {
    const d = new Date(dateUtc * 1000);
    const wib = new Date(dateUtc * 1000 + 7 * 3600_000);
    const wDay = String(wib.getUTCDate()).padStart(2, "0");
    const wMon = BULAN_ID[wib.getUTCMonth()] ?? "";
    const uDay = String(d.getUTCDate()).padStart(2, "0");
    const uMon = BULAN_ID[d.getUTCMonth()] ?? "";
    return {
      wib: `${wDay} ${wMon} · ${wib.toISOString().slice(11, 16)} WIB`,
      utc: `${uDay} ${uMon} ${d.toISOString().slice(11, 16)} UTC`,
    };
  }
  return {
    wib: `${formatDateId(dateStr)} ${timeUtcStr ? `· ${timeUtcStr}` : ""}`.trim(),
    utc: timeUtcStr ?? "",
  };
}

function formatMacroMetric(val: number | null | undefined, codeOrName: string | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return "--";
  const s = (codeOrName ?? "").toUpperCase();
  if (s.includes("NFP") || s.includes("NON-FARM") || s.includes("NONFARM")) {
    return `${val.toFixed(2)} jt`;
  }
  if (s.includes("FOMC") || s.includes("CPI") || s.includes("PCE")) {
    return `${val.toFixed(2)}%`;
  }
  return val.toFixed(2);
}

export default function MacroCalendarPanel({
  calendarEvents,
  upcomingEvents,
  releasedEvents,
  calendarFilter,
  onChangeFilter,
  eventForecasts,
}: {
  calendarEvents: any[];
  upcomingEvents: any[];
  releasedEvents: any[];
  calendarFilter: "all" | "upcoming" | "released";
  onChangeFilter: (f: "all" | "upcoming" | "released") => void;
  eventForecasts: EventForecastBundleResponse | null;
}) {
  const [eventCodeFilter, setEventCodeFilter] = React.useState<"all" | "nfp" | "cpi" | "pce" | "fomc">("all");
  const nowSecUi = Math.floor(Date.now() / 1000);
  const isUpcomingEvent = (e: any) =>
    e.isFuture === true || (e.actual == null && (e.dateUtc ?? 0) >= nowSecUi - 7200);

  const baseVisibleEvents =
    calendarFilter === "upcoming"
      ? upcomingEvents
      : calendarFilter === "released"
      ? releasedEvents
      : [...upcomingEvents, ...releasedEvents];

  const visibleEvents =
    eventCodeFilter === "all"
      ? baseVisibleEvents
      : baseVisibleEvents.filter((ev) => {
          const norm = `${ev.eventCode ?? ""} ${ev.eventName ?? ""}`.toLowerCase();
          if (eventCodeFilter === "nfp") return norm.includes("nfp") || norm.includes("non-farm");
          if (eventCodeFilter === "cpi") return norm.includes("cpi");
          if (eventCodeFilter === "pce") return norm.includes("pce");
          if (eventCodeFilter === "fomc") return norm.includes("fomc") || norm.includes("rate decision");
          return true;
        });

  const topTwoUpcoming = upcomingEvents.slice(0, 2);

  const matchForecast = (ev: any) => {
    if (!eventForecasts?.forecasts || !ev?.dateUtc) return null;
    const mappedCode = mapCalendarForecastEventCode(ev.eventCode, ev.eventName);
    if (!mappedCode) return null;
    return (
      eventForecasts.forecasts.find((fc) => {
        if (fc.event_code.toLowerCase() !== mappedCode) return false;
        const fcEpoch = Math.floor(Date.parse(fc.release_timestamp_utc) / 1000);
        return Number.isFinite(fcEpoch) && Math.abs(ev.dateUtc - fcEpoch) <= 48 * 3600;
      }) ?? null
    );
  };

  const formatHistoricalPred = (hf: any, eventCode: string) => {
    if (!hf) return null;
    const code = String(hf.eventCode || eventCode || "").toLowerCase();
    if (code === "fomc") {
      return hf.fomcAction ? String(hf.fomcAction) : hf.predictedP50 != null ? `${hf.predictedP50 >= 0 ? "+" : ""}${Math.round(hf.predictedP50)}bp` : null;
    }
    if (code === "nfp") {
      return hf.predictedP50 != null ? `${hf.predictedP50 >= 0 ? "+" : ""}${Math.round(hf.predictedP50)}K` : null;
    }
    return hf.predictedP50 != null ? `${Number(hf.predictedP50).toFixed(2)}%` : null;
  };

  return (
    <DockBody className="space-y-3">
      {/* Filter Controls + PostgreSQL Live Status */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-ui-border bg-ui-canvas p-0.5 text-[11px]">
            {[
              { id: "all", label: `All (${calendarEvents.length})` },
              { id: "upcoming", label: `Upcoming (${upcomingEvents.length})` },
              { id: "released", label: `Released (${releasedEvents.length})` },
            ].map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => onChangeFilter(f.id as any)}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                  calendarFilter === f.id
                    ? "bg-ui-elevated text-ui-ink"
                    : "text-ui-ink-secondary hover:text-ui-ink"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>

          <div className="inline-flex rounded-lg border border-ui-border bg-ui-canvas p-0.5 text-[11px]">
            {[
              { id: "all", label: "Semua Event" },
              { id: "nfp", label: "NFP" },
              { id: "cpi", label: "CPI" },
              { id: "pce", label: "Core PCE" },
              { id: "fomc", label: "FOMC" },
            ].map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => setEventCodeFilter(c.id as any)}
                className={`px-2 py-1 rounded-md font-medium transition-colors ${
                  eventCodeFilter === c.id
                    ? "bg-ui-elevated text-ui-ink"
                    : "text-ui-ink-secondary hover:text-ui-ink"
                }`}
              >
                {c.label}
              </button>
            ))}
          </div>
        </div>

        <Badge tone="blue">
          <span className="w-1.5 h-1.5 rounded-full bg-ui-bull" />
          <span>PostgreSQL / Verified Live</span>
        </Badge>
      </div>

      {/* Top 2 Upcoming Catalyst Cards (Aurum Page 04) */}
      {topTwoUpcoming.length > 0 && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {topTwoUpcoming.map((ev, idx) => {
            const timeFmt = formatWibAndUtcFromEpoch(ev.dateUtc, ev.dateStr, ev.timeUtcStr);
            const fc = matchForecast(ev);
            const rangeUsd =
              fc?.xau_impact.predicted_release_range_usd ??
              (fc?.xau_impact.predicted_release_range_pips
                ? fc.xau_impact.predicted_release_range_pips / 10
                : null);
            const vol = fc?.xau_impact.volatility_regime;
            return (
              <div
                key={`${ev.eventName}-${ev.dateUtc}-${idx}`}
                className="rounded-xl border border-ui-border bg-ui-surface px-4 py-3 flex flex-col gap-1.5 min-w-0"
              >
                <div className="flex items-center justify-between gap-2 min-w-0">
                  <span className="text-[13px] font-semibold text-ui-ink truncate">
                    {ev.eventName} · {timeFmt.wib}
                  </span>
                  <Badge tone={vol === "TINGGI" ? "red" : "yellow"}>
                    HIGH{vol ? ` · Vol ${vol}` : ""}
                  </Badge>
                </div>
                <div className="text-xs font-mono text-ui-ink-secondary truncate tabular-nums">
                  {fc
                    ? `${
                        fc.event_code === "fomc"
                          ? `${fc.fomc_predicted_action ?? "HOLD"} (${
                              fc.predicted_rate_p50?.toFixed(2) ?? "--"
                            }%)`
                          : fc.event_code === "nfp"
                          ? `AI ${Math.round(fc.predicted_p50)}K`
                          : `AI ${fc.predicted_p50.toFixed(2)}%`
                      }${rangeUsd != null ? ` · XAU ~$${rangeUsd.toFixed(1)}` : ""}${
                        fc.xau_impact.direction_alignment === "DIVERGENT_PRICED_IN"
                          ? " · Priced-In"
                          : ""
                      }`
                    : `Prev ${
                        ev.previous != null
                          ? formatMacroMetric(ev.previous, ev.eventCode || ev.eventName)
                          : "--"
                      } · ${timeFmt.utc || "Scheduled USD High-Impact"}`}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Main Calendar Table */}
      <BentoCard>
        {visibleEvents.length > 0 ? (
          <div className="overflow-x-auto dock-scroll -mx-1 px-1 max-h-[300px] overflow-y-auto">
            <div className="min-w-[600px] text-xs font-mono tabular-nums">
              <div className="grid grid-cols-[1.05fr_1.45fr_0.7fr_0.7fr_0.95fr_0.8fr] gap-2 text-[10px] uppercase tracking-wider text-ui-ink-muted pb-2 border-b border-ui-border">
                <span>WIB Time</span>
                <span>Event (USD)</span>
                <span className="text-right">Prev</span>
                <span className="text-right">Actual</span>
                <span className="text-right">AI Model</span>
                <span className="text-right">Status</span>
              </div>

              {visibleEvents.map((ev, i) => {
                const pending = isUpcomingEvent(ev);
                const timeFmt = formatWibAndUtcFromEpoch(ev.dateUtc, ev.dateStr, ev.timeUtcStr);
                const matchedFc = pending ? matchForecast(ev) : null;
                const histFc = !pending ? ev.historicalForecast : null;
                const histLabel = histFc ? formatHistoricalPred(histFc, ev.eventCode) : null;

                return (
                  <div
                    key={`${ev.eventName}-${ev.dateUtc}-${i}`}
                    className="grid grid-cols-[1.05fr_1.45fr_0.7fr_0.7fr_0.95fr_0.8fr] gap-2 py-2 border-b border-ui-border-subtle last:border-b-0 items-center hover:bg-ui-hover/40"
                  >
                    <div className="leading-tight">
                      <div className={pending ? "text-ui-warn font-medium" : "text-ui-ink-muted"}>
                        {timeFmt.wib}
                      </div>
                      {timeFmt.utc && (
                        <div className="text-[10px] text-ui-ink-muted">{timeFmt.utc}</div>
                      )}
                    </div>

                    <div className="font-sans font-medium text-ui-ink truncate flex items-center gap-2 min-w-0">
                      <span
                        className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                          pending ? "bg-ui-warn" : "bg-ui-ink-muted"
                        }`}
                      />
                      <span className="truncate">{ev.eventName}</span>
                    </div>

                    <span className="text-right text-ui-ink-secondary">
                      {ev.previous != null
                        ? formatMacroMetric(ev.previous, ev.eventCode || ev.eventName)
                        : "--"}
                    </span>

                    <span className="text-right font-semibold text-ui-ink">
                      {ev.actual != null
                        ? formatMacroMetric(ev.actual, ev.eventCode || ev.eventName)
                        : "--"}
                    </span>

                    <span className="text-right">
                      {matchedFc ? (
                        <span
                          className={`font-semibold ${
                            matchedFc.xau_impact.expected_bias === "BULLISH"
                              ? "text-ui-bull"
                              : matchedFc.xau_impact.expected_bias === "BEARISH"
                              ? "text-ui-bear"
                              : "text-ui-warn"
                          }`}
                        >
                          {matchedFc.event_code === "nfp"
                            ? `${Math.round(matchedFc.predicted_p50)}K`
                            : matchedFc.event_code === "fomc"
                            ? matchedFc.fomc_predicted_action ?? "HOLD"
                            : `${matchedFc.predicted_p50.toFixed(2)}%`}
                          {" · "}±$
                          {(
                            matchedFc.xau_impact.predicted_release_range_usd ??
                            (matchedFc.xau_impact.predicted_release_range_pips ?? 0) / 10
                          ).toFixed(0)}
                        </span>
                      ) : histLabel ? (
                        <span
                          title={`Arsip Pra-Rilis (${histFc.source})${
                            histFc.absError != null ? ` · Error ${Number(histFc.absError).toFixed(3)}` : ""
                          }`}
                          className="inline-flex items-center justify-end gap-1 text-ui-ink-secondary"
                        >
                          <span>{histLabel}</span>
                          {histFc.directionHit === true ? (
                            <span className="text-[10px] text-ui-bull font-semibold">✓</span>
                          ) : histFc.directionHit === false ? (
                            <span className="text-[10px] text-ui-bear font-semibold">✗</span>
                          ) : null}
                        </span>
                      ) : (
                        <span className="text-ui-ink-muted">--</span>
                      )}
                    </span>

                    <span className="text-right">
                      {pending ? (
                        <Badge tone="yellow">Upcoming</Badge>
                      ) : (
                        <ProvenanceTag source={ev.source} isSimulated={false} />
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <EmptyNote>Tidak ada jadwal kalender pada filter ini.</EmptyNote>
        )}
      </BentoCard>

      <Footnote>
        Data aktual disinkronkan dari publikasi resmi BLS dan FRED setelah jadwal rilis lewat (NFP dalam juta tenaga kerja seri BLS CES0000000001).
      </Footnote>
    </DockBody>
  );
}
