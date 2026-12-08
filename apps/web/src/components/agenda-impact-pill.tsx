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
  return `${dd} ${mon} ${wib.toISOString().slice(11, 16)}`;
}

function volatilityBadgeStyle(volReg: string): string {
  if (volReg === "TINGGI") return "bg-ui-bear-bg border border-ui-bear-border text-ui-bear";
  if (volReg === "RENDAH") return "bg-ui-elevated border border-ui-border text-ui-ink-secondary";
  return "bg-ui-warn-bg border border-ui-warn-border text-ui-warn";
}

function formatSignedUsd(val: number | null | undefined): string | null {
  if (val === null || val === undefined || !Number.isFinite(val)) return null;
  return `${val >= 0 ? "+" : "-"}$${Math.abs(val).toFixed(1)}`;
}

function describeAgendaDirection(
  event: UpcomingEventForecast
): { label: string; toneClass: string } {
  const xau = event.xau_impact;
  const isDivergent = xau.direction_alignment === "DIVERGENT_PRICED_IN";
  const theoryBias = xau.macro_theory_bias ?? "NEUTRAL";
  const empBias = xau.expected_bias;

  if (isDivergent) {
    if (theoryBias === "BEARISH") {
      return { label: "Makro TURUN", toneClass: "text-ui-bear" };
    }
    if (theoryBias === "BULLISH") {
      return { label: "Makro NAIK", toneClass: "text-ui-bull" };
    }
    return { label: "2 Arah (Priced-In)", toneClass: "text-ui-warn" };
  }

  if (empBias === "BULLISH") {
    return { label: "Bias NAIK", toneClass: "text-ui-bull" };
  }
  if (empBias === "BEARISH") {
    return { label: "Bias TURUN", toneClass: "text-ui-bear" };
  }
  return { label: "2 Arah", toneClass: "text-ui-warn" };
}

function buildAgendaTooltip(
  event: UpcomingEventForecast,
  rangeUsd: number,
  rangePips: number
): string {
  const xau = event.xau_impact;
  const medianUsd =
    xau.predicted_usd_p50 ??
    (Number.isFinite(xau.expected_median_pips) ? xau.expected_median_pips / 10 : null);
  const p10Usd =
    xau.predicted_usd_p10 ??
    (xau.predicted_pips_p10 !== undefined ? xau.predicted_pips_p10 / 10 : null);
  const p90Usd =
    xau.predicted_usd_p90 ??
    (xau.predicted_pips_p90 !== undefined ? xau.predicted_pips_p90 / 10 : null);
  const isDivergent = xau.direction_alignment === "DIVERGENT_PRICED_IN";
  const theoryBias = xau.macro_theory_bias ?? "NEUTRAL";
  const theoryUsd =
    xau.macro_theory_pips_p50 !== undefined && Number.isFinite(xau.macro_theory_pips_p50)
      ? xau.macro_theory_pips_p50 / 10
      : null;

  const lines = [
    `Perkiraan ayunan harga XAU/USD (~$${rangeUsd.toFixed(1)} / ${Math.round(rangePips)} pips) dalam 1 jam saat rilis ${event.event_code.toUpperCase()} (bukan besaran suku bunga).`,
  ];
  const signedMedian = formatSignedUsd(medianUsd);
  if (isDivergent) {
    const signedTheory = formatSignedUsd(theoryUsd);
    const theoryLabel =
      theoryBias === "BEARISH" ? "TURUN" : theoryBias === "BULLISH" ? "NAIK" : "NETRAL";
    lines.push(
      `• Teori Makro: ${theoryLabel}${signedTheory ? ` (${signedTheory})` : ""}, namun Empiris AI: ${signedMedian ?? "--"} (efek Priced-In — rawan gerak 2 arah / whipsaw).`
    );
  } else if (signedMedian) {
    lines.push(`• Median close bersih (P50): ${signedMedian}`);
  }
  const signedP10 = formatSignedUsd(p10Usd);
  const signedP90 = formatSignedUsd(p90Usd);
  if (signedP10 && signedP90) {
    lines.push(`• Pita 80% harga (P10–P90): ${signedP10} s/d ${signedP90}`);
  }
  if (xau.volatility_regime === "TINGGI") {
    lines.push("• Volatilitas TINGGI — rawan sumbu (wick) atas-bawah panjang & whipsaw.");
  }
  lines.push("Klik untuk membuka detail Stage 1 (makro) & 3 skenario Stage 2.");
  return lines.join("\n");
}

export interface AgendaImpactPillProps {
  event: UpcomingEventForecast;
  onSelect: () => void;
}

/** Pill ringkasan event makro terdekat di top bar (format Aurum minimalis non-ambigu). */
export default function AgendaImpactPill({ event, onSelect }: AgendaImpactPillProps) {
  const rangePips =
    event.xau_impact.predicted_release_range_pips ??
    event.xau_impact.typical_release_range_pips ??
    0;
  const rangeUsd = event.xau_impact.predicted_release_range_usd ?? rangePips / 10;
  const volReg = event.xau_impact.volatility_regime;
  const dir = describeAgendaDirection(event);
  const tooltip = buildAgendaTooltip(event, rangeUsd, rangePips);

  return (
    <button
      type="button"
      onClick={onSelect}
      title={tooltip}
      className="max-w-full overflow-x-auto dock-scroll inline-flex items-center gap-2 px-2.5 py-1 rounded-lg bg-ui-canvas/90 border border-ui-border text-[11px] hover:border-ui-ink-muted/50 transition-colors font-mono tabular-nums whitespace-nowrap"
    >
      <span className="font-semibold text-ui-ink shrink-0">
        {event.event_code.toUpperCase()} · {formatWibChipFromIso(event.release_timestamp_utc)} WIB
      </span>
      <span className="text-ui-border shrink-0">|</span>
      <span className="font-medium text-ui-ink shrink-0">
        XAU ~${rangeUsd.toFixed(1)}
      </span>
      <span className={`font-semibold shrink-0 ${dir.toneClass}`}>
        {dir.label}
      </span>
      {volReg ? (
        <span
          className={`shrink-0 inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-semibold ${volatilityBadgeStyle(volReg)}`}
          title="Regime volatilitas 1 jam XAU/USD saat rilis (tinggi = rawan sumbu/wick panjang & whipsaw)"
        >
          Vol {volReg}
        </span>
      ) : null}
    </button>
  );
}
