"use client";

import React from "react";
import { Check, Copy, Download, FileSpreadsheet } from "lucide-react";
import { ActionButton, Badge, BentoCard, DockBody, EmptyNote, Footnote } from "./dock-ui";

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

function formatMacroMetric(val: number | null | undefined, codeOrName: string | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return "--";
  const s = (codeOrName ?? "").toUpperCase();
  if (s.includes("NFP") || s.includes("NON-FARM") || s.includes("NONFARM")) return `${val.toFixed(2)} jt`;
  if (s.includes("FOMC") || s.includes("CPI") || s.includes("PCE")) return `${val.toFixed(2)}%`;
  return val.toFixed(2);
}

export default function DailyReportPanel({
  dailyDigestData,
  dailyDigestContent,
  cotData,
  copied,
  onCopy,
  onDownloadDigestMd,
  onDownloadCotCsv,
}: {
  dailyDigestData: any;
  dailyDigestContent: string;
  cotData: any;
  copied: boolean;
  onCopy: () => void;
  onDownloadDigestMd: () => void;
  onDownloadCotCsv: () => void;
}) {
  const longCount = Number(cotData?.nonCommercialLong ?? 0);
  const shortCount = Number(cotData?.nonCommercialShort ?? 0);
  const totalSide = longCount + shortCount;
  const longShare = totalSide > 0 ? Math.round((longCount / totalSide) * 1000) / 10 : 50;
  const shortShare = Math.round((100 - longShare) * 10) / 10;

  return (
    <DockBody className="space-y-3">
      {/* Top Action Strip (Aurum Page 05) */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {dailyDigestData?.date && (
            <Badge tone="muted">{formatDateId(dailyDigestData.date)}</Badge>
          )}
          {dailyDigestData?.priceSummary?.sourceLabel && (
            <Badge tone={dailyDigestData.priceSummary.source === "deriv-cfd" ? "blue" : "muted"}>
              {dailyDigestData.priceSummary.sourceLabel}
            </Badge>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <ActionButton onClick={onCopy} title="Salin ringkasan markdown">
            {copied ? <Check className="w-3.5 h-3.5 text-ui-bull" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copied ? "Copied" : "Copy Digest"}</span>
          </ActionButton>
          <ActionButton onClick={onDownloadDigestMd} title="Unduh Daily Digest (.md)">
            <Download className="w-3.5 h-3.5" />
            <span>Export .MD</span>
          </ActionButton>
          <ActionButton onClick={onDownloadCotCsv} title="Unduh Laporan CFTC COT (.csv)">
            <FileSpreadsheet className="w-3.5 h-3.5" />
            <span>COT .CSV</span>
          </ActionButton>
        </div>
      </div>

      {/* Main 2-Column Bento: Digest + CFTC COT */}
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] gap-3">
        <BentoCard
          title="Daily Market Intelligence Digest"
          aside={
            <span className="text-[11px] font-mono text-ui-ink-muted">
              {dailyDigestData?.date ? formatDateId(dailyDigestData.date) : "--"}
            </span>
          }
        >
          {dailyDigestData?.priceSummary ? (
            <div className="space-y-4">
              {/* 7D Strip */}
              <div className="rounded-lg border border-ui-border-subtle bg-ui-canvas/60 p-3 grid grid-cols-2 sm:grid-cols-4 gap-3 font-mono tabular-nums">
                <div>
                  <div className="text-[10px] uppercase tracking-wider text-ui-ink-muted">
                    7D Open
                  </div>
                  <div className="text-sm font-semibold text-ui-ink mt-0.5">
                    ${dailyDigestData.priceSummary.open7d.toFixed(2)}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] uppercase tracking-wider text-ui-ink-muted">
                    7D High
                  </div>
                  <div className="text-sm font-semibold text-ui-ink mt-0.5">
                    ${dailyDigestData.priceSummary.high7d.toFixed(2)}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] uppercase tracking-wider text-ui-ink-muted">
                    7D Low
                  </div>
                  <div className="text-sm font-semibold text-ui-ink mt-0.5">
                    ${dailyDigestData.priceSummary.low7d.toFixed(2)}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] uppercase tracking-wider text-ui-ink-muted">
                    7D Change
                  </div>
                  <div
                    className={`text-sm font-semibold mt-0.5 ${
                      dailyDigestData.priceSummary.changePct7d >= 0
                        ? "text-ui-bull"
                        : "text-ui-bear"
                    }`}
                  >
                    {dailyDigestData.priceSummary.changePct7d >= 0 ? "+" : ""}
                    {dailyDigestData.priceSummary.changePct7d.toFixed(2)}%
                  </div>
                </div>
              </div>

              {Array.isArray(dailyDigestData.calendarEvents) &&
              dailyDigestData.calendarEvents.length > 0 ? (
                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold text-ui-ink">
                    Agenda &amp; Rilis Makro Terdekat
                  </div>
                  <div className="divide-y divide-ui-border-subtle rounded-lg border border-ui-border-subtle bg-ui-canvas/40 px-3">
                    {dailyDigestData.calendarEvents.slice(0, 5).map((ev: any, idx: number) => (
                      <div
                        key={idx}
                        className="py-1.5 flex items-center justify-between gap-3 text-xs font-mono tabular-nums"
                      >
                        <span className="font-sans text-ui-ink-secondary truncate">
                          {formatDateId(ev.dateStr, ev.dateUtc)} · {ev.eventName}
                        </span>
                        <span
                          className={`shrink-0 font-medium ${
                            ev.isFuture || ev.actual == null ? "text-ui-warn" : "text-ui-ink"
                          }`}
                        >
                          {ev.isFuture || ev.actual == null
                            ? `Scheduled (${ev.timeUtcStr ?? "--"})`
                            : `Actual ${formatMacroMetric(ev.actual, ev.eventCode || ev.eventName)}`}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : dailyDigestContent ? (
                <div className="text-xs whitespace-pre-wrap break-words leading-relaxed text-ui-ink-secondary">
                  {dailyDigestContent}
                </div>
              ) : null}
            </div>
          ) : dailyDigestContent ? (
            <div className="text-xs whitespace-pre-wrap break-words leading-relaxed text-ui-ink-secondary">
              {dailyDigestContent}
            </div>
          ) : (
            <EmptyNote>Menunggu laporan harian dari API...</EmptyNote>
          )}
        </BentoCard>

        <BentoCard
          title="CFTC COT · Gold Futures"
          aside={
            cotData?.reportDate ? (
              <Badge tone="muted">{formatDateId(cotData.reportDate)}</Badge>
            ) : null
          }
        >
          {cotData ? (
            <div className="space-y-4">
              <div>
                <div className="text-[10px] font-semibold uppercase tracking-wider text-ui-ink-muted">
                  Net Non-Commercial Position
                </div>
                <div className="flex items-baseline justify-between gap-2 mt-1 font-mono tabular-nums">
                  <span
                    className={`text-2xl font-semibold ${
                      cotData.netPosition >= 0 ? "text-ui-bull" : "text-ui-bear"
                    }`}
                  >
                    {cotData.netPosition > 0 ? "+" : ""}
                    {cotData.netPosition.toLocaleString("id-ID")}
                  </span>
                  <span
                    className={`text-xs font-semibold ${
                      cotData.changeNet >= 0 ? "text-ui-bull" : "text-ui-bear"
                    }`}
                  >
                    {cotData.changeNet > 0 ? "+" : ""}
                    {cotData.changeNet.toLocaleString("id-ID")} w/w
                  </span>
                </div>
              </div>

              {totalSide > 0 && (
                <div className="space-y-1.5">
                  <div className="h-2 w-full rounded-full bg-ui-elevated overflow-hidden flex">
                    <div className="h-full bg-ui-bull" style={{ width: `${longShare}%` }} />
                    <div className="h-full bg-ui-bear flex-1" />
                  </div>
                  <div className="flex items-center justify-between text-[11px] font-mono tabular-nums">
                    <span className="text-ui-bull">Long {longShare}%</span>
                    <span className="text-ui-bear">Short {shortShare}%</span>
                  </div>
                </div>
              )}

              <div className="rounded-lg border border-ui-border-subtle bg-ui-canvas/60 px-3 py-2 divide-y divide-ui-border-subtle text-xs font-mono tabular-nums">
                <div className="py-1.5 flex items-center justify-between">
                  <span className="font-sans text-ui-ink-secondary">Non-Commercial Long</span>
                  <span className="font-semibold text-ui-ink">
                    {longCount.toLocaleString("id-ID")}
                  </span>
                </div>
                <div className="py-1.5 flex items-center justify-between">
                  <span className="font-sans text-ui-ink-secondary">Non-Commercial Short</span>
                  <span className="font-semibold text-ui-ink">
                    {shortCount.toLocaleString("id-ID")}
                  </span>
                </div>
                <div className="py-1.5 flex items-center justify-between">
                  <span className="font-sans text-ui-ink-secondary">Positioning Signal</span>
                  <span
                    className={`font-semibold ${
                      longShare >= 70
                        ? "text-ui-warn"
                        : cotData.netPosition >= 0
                        ? "text-ui-bull"
                        : "text-ui-bear"
                    }`}
                  >
                    {longShare >= 70
                      ? "Crowded Long"
                      : cotData.netPosition >= 0
                      ? "Net Long"
                      : "Net Short"}
                  </span>
                </div>
              </div>
            </div>
          ) : (
            <EmptyNote>Laporan CFTC COT belum tersedia saat ini.</EmptyNote>
          )}
        </BentoCard>
      </div>

      <Footnote>
        Laporan CFTC Commitments of Traders (Futures Only) + ringkasan harga 7 hari dari sumber Deriv CFD &amp; kalender resmi FRED/BLS.
      </Footnote>
    </DockBody>
  );
}
