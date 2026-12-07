"use client";

import React from "react";
import type { UpcomingEventForecast } from "@repo/types";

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

export function formatWibChipFromIso(raw: string | null | undefined): string {
  if (!raw) return "--";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return "--";
  const wib = new Date(d.getTime() + 7 * 3600_000);
  const dd = String(wib.getUTCDate()).padStart(2, "0");
  const mon = BULAN_ID[wib.getUTCMonth()] ?? "";
  return `${dd} ${mon} · ${wib.toISOString().slice(11, 16)} WIB`;
}

function volatilityRangeTone(volReg: string | null | undefined): string {
  if (volReg === "TINGGI") return "text-ex-red";
  if (volReg === "SEDANG" || volReg === "NORMAL") return "text-ex-yellow";
  return "text-ex-text";
}

function volatilityBadgeStyle(volReg: string): string {
  if (volReg === "TINGGI") return "bg-ex-red/15 text-ex-red";
  if (volReg === "RENDAH") return "bg-white/[0.06] text-ex-muted";
  return "bg-ex-yellow/15 text-ex-yellow";
}

export interface AgendaImpactPillProps {
  event: UpcomingEventForecast;
  onSelect: () => void;
}

/** Chip ringkasan event makro terdekat di top bar (fokus pada potensi gerak & volatilitas XAU/USD). */
export default function AgendaImpactPill({ event, onSelect }: AgendaImpactPillProps) {
  const rangePips =
    event.xau_impact.predicted_release_range_pips ??
    event.xau_impact.typical_release_range_pips ??
    0;
  const rangeUsd = event.xau_impact.predicted_release_range_usd ?? rangePips / 10;
  const volReg = event.xau_impact.volatility_regime;
  const bias = event.xau_impact.expected_bias;

  return (
    <div className="order-3 2xl:order-2 w-full 2xl:w-auto flex items-center min-w-0">
      <button
        type="button"
        onClick={onSelect}
        title="Klik untuk detail probabilitas Stage 1 & 3 skenario XAU/USD Stage 2"
        className="w-full 2xl:w-auto overflow-x-auto dock-scroll inline-flex items-center gap-2 px-2.5 py-1 rounded-md bg-ex-bg border border-ex-border text-[11px] sm:text-xs hover:border-ex-muted/40 transition-colors tabular-nums whitespace-nowrap"
      >
        <span className="text-ex-muted shrink-0">Agenda</span>
        <span className="font-semibold text-ex-text shrink-0">
          {event.event_code.toUpperCase()} · {formatWibChipFromIso(event.release_timestamp_utc)}
        </span>
        <span className="text-ex-border shrink-0">|</span>
        <span className={`font-semibold shrink-0 ${volatilityRangeTone(volReg)}`}>
          Potensi Gerak ~${rangeUsd.toFixed(1)} ({Math.round(rangePips)}p)
        </span>
        {(bias === "BULLISH" || bias === "BEARISH") && (
          <span
            className={`font-semibold shrink-0 ${
              bias === "BULLISH" ? "text-ex-blue" : "text-ex-red"
            }`}
          >
            · Bias {bias === "BULLISH" ? "NAIK" : "TURUN"}
          </span>
        )}
        {volReg ? (
          <span
            className={`shrink-0 inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-medium ${volatilityBadgeStyle(volReg)}`}
            title="Regime volatilitas 1 jam rilis lintas 4 event"
          >
            Vol {volReg}
          </span>
        ) : null}
      </button>
    </div>
  );
}
