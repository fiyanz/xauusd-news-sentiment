"use client";

import React, { useMemo, useState } from "react";
import { Download, RefreshCw } from "lucide-react";
import type { TradeProposal } from "@repo/types";
import {
  computeTradeHistoryStats,
  deriveOpenPositionOverlay,
} from "../lib/trade-positions";
import { ActionButton, Badge, EmptyNote, type Tone } from "./dock-ui";

type HistoryFilter = "all" | "open" | "closed" | "pending_approval" | "rejected";

interface TradeHistoryPanelProps {
  trades: TradeProposal[];
  livePrice: number | null;
  syncing: boolean;
  busyTradeId: string | null;
  onSync: () => void;
  onTradeAction: (tradeId: string, action: "approve" | "reject" | "close") => void;
  onExportCsv: () => void;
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

function formatWibDateTime(epochSec: number): string {
  if (!epochSec || !Number.isFinite(epochSec)) return "--";
  const d = new Date(epochSec * 1000 + 7 * 3600_000);
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const mo = BULAN_ID[d.getUTCMonth()] ?? "";
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${dd} ${mo} · ${hh}:${mm} WIB`;
}

function statusTone(status: TradeProposal["status"]): Tone {
  if (status === "open") return "blue";
  if (status === "closed") return "muted";
  if (status === "pending_approval") return "yellow";
  return "red";
}

function statusLabel(status: TradeProposal["status"]): string {
  if (status === "pending_approval") return "Pending";
  if (status === "open") return "Open";
  if (status === "closed") return "Closed";
  if (status === "rejected") return "Rejected";
  return "Failed";
}

function formatSignedUsd(value: number): string {
  const abs = Math.abs(value).toFixed(2);
  return value >= 0 ? `+$${abs}` : `-$${abs}`;
}

export function TradeHistoryPanel({
  trades,
  livePrice,
  syncing,
  busyTradeId,
  onSync,
  onTradeAction,
  onExportCsv,
}: TradeHistoryPanelProps) {
  const [filter, setFilter] = useState<HistoryFilter>("all");

  const stats = useMemo(
    () => computeTradeHistoryStats(trades, livePrice),
    [trades, livePrice]
  );

  const filteredTrades = useMemo(() => {
    const sorted = [...trades].sort((a, b) => b.createdAt - a.createdAt);
    if (filter === "all") return sorted;
    if (filter === "rejected") {
      return sorted.filter((t) => t.status === "rejected" || t.status === "failed");
    }
    return sorted.filter((t) => t.status === filter);
  }, [trades, filter]);

  const filterTabs: Array<{ id: HistoryFilter; label: string; count: number }> = [
    { id: "all", label: "Semua", count: stats.totalCount },
    { id: "open", label: "Open", count: stats.openCount },
    { id: "closed", label: "Closed", count: stats.closedCount },
    { id: "pending_approval", label: "Pending", count: stats.pendingCount },
    { id: "rejected", label: "Rejected", count: stats.rejectedCount },
  ];

  return (
    <div className="p-3 sm:p-4 space-y-3">
      {/* KPI Summary Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
        <div className="rounded-xl border border-ui-border bg-ui-surface px-3.5 py-2.5">
          <div className="text-[10px] font-semibold uppercase tracking-[0.06em] text-ui-ink-muted">
            Realized PnL
          </div>
          <div
            className={`mt-1 text-base font-semibold font-mono tabular-nums ${
              stats.realizedPnlUsd > 0
                ? "text-ui-bull"
                : stats.realizedPnlUsd < 0
                ? "text-ui-bear"
                : "text-ui-ink"
            }`}
          >
            {stats.closedCount > 0 ? formatSignedUsd(stats.realizedPnlUsd) : "$0.00"}
          </div>
          <div className="mt-0.5 text-[11px] font-mono text-ui-ink-secondary">
            {stats.wins}W / {stats.losses}L
            {stats.breakeven > 0 ? ` / ${stats.breakeven}BE` : ""} · Closed {stats.closedCount}
          </div>
        </div>

        <div className="rounded-xl border border-ui-border bg-ui-surface px-3.5 py-2.5">
          <div className="text-[10px] font-semibold uppercase tracking-[0.06em] text-ui-ink-muted">
            Floating PnL (Open)
          </div>
          <div
            className={`mt-1 text-base font-semibold font-mono tabular-nums ${
              stats.floatingPnlUsd > 0
                ? "text-ui-bull"
                : stats.floatingPnlUsd < 0
                ? "text-ui-bear"
                : "text-ui-ink"
            }`}
          >
            {stats.openCount > 0 ? formatSignedUsd(stats.floatingPnlUsd) : "$0.00"}
          </div>
          <div className="mt-0.5 text-[11px] font-mono text-ui-ink-secondary">
            {stats.openCount} posisi aktif · Total {formatSignedUsd(stats.totalPnlUsd)}
          </div>
        </div>

        <div className="rounded-xl border border-ui-border bg-ui-surface px-3.5 py-2.5">
          <div className="text-[10px] font-semibold uppercase tracking-[0.06em] text-ui-ink-muted">
            Win Rate &amp; PF
          </div>
          <div className="mt-1 text-base font-semibold font-mono tabular-nums text-ui-ink">
            {stats.winRatePct !== null ? `${stats.winRatePct.toFixed(1)}%` : "--"}
          </div>
          <div className="mt-0.5 text-[11px] font-mono text-ui-ink-secondary">
            PF {stats.profitFactor !== null ? stats.profitFactor.toFixed(2) : "--"} · Avg EV{" "}
            {stats.avgEvR !== null
              ? `${stats.avgEvR >= 0 ? "+" : ""}${stats.avgEvR.toFixed(2)}R`
              : "--"}
          </div>
        </div>

        <div className="rounded-xl border border-ui-border bg-ui-surface px-3.5 py-2.5">
          <div className="text-[10px] font-semibold uppercase tracking-[0.06em] text-ui-ink-muted">
            Total Riwayat
          </div>
          <div className="mt-1 text-base font-semibold font-mono tabular-nums text-ui-ink">
            {stats.totalCount}
          </div>
          <div className="mt-0.5 text-[11px] font-mono text-ui-ink-secondary truncate">
            {stats.openCount} Open · {stats.closedCount} Closed · {stats.pendingCount} Pending
          </div>
        </div>
      </div>

      {/* Filter & Actions Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-ui-border-subtle bg-ui-surface p-1">
          {filterTabs.map((item) => {
            const active = filter === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setFilter(item.id)}
                className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors ${
                  active
                    ? "bg-ui-elevated text-ui-ink font-semibold"
                    : "text-ui-ink-secondary hover:text-ui-ink"
                }`}
              >
                {item.label}{" "}
                <span className="font-mono text-[10px] text-ui-ink-muted">
                  ({item.count})
                </span>
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2">
          <ActionButton onClick={onSync} disabled={syncing}>
            <span className="inline-flex items-center gap-1.5">
              <RefreshCw className={`w-3 h-3 ${syncing ? "animate-spin" : ""}`} />
              <span>{syncing ? "Syncing..." : "Sync Deriv"}</span>
            </span>
          </ActionButton>
          <ActionButton onClick={onExportCsv} disabled={trades.length === 0}>
            <span className="inline-flex items-center gap-1.5">
              <Download className="w-3 h-3" />
              <span>Export CSV</span>
            </span>
          </ActionButton>
        </div>
      </div>

      {/* History Table */}
      {filteredTrades.length === 0 ? (
        <EmptyNote>
          {trades.length === 0
            ? "Belum ada riwayat trade Deriv Demo. Klik 'Sync Deriv' untuk menarik riwayat profit_table dari akun Demo atau ajukan proposal lewat Hermes Auto-Trade."
            : `Tidak ada trade dengan status '${filter}'.`}
        </EmptyNote>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-ui-border bg-ui-surface">
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="border-b border-ui-border bg-ui-elevated/60 text-[10px] uppercase tracking-[0.06em] text-ui-ink-muted">
                <th className="py-2.5 px-3 text-left font-semibold whitespace-nowrap">Waktu</th>
                <th className="py-2.5 px-3 text-left font-semibold whitespace-nowrap">Posisi</th>
                <th className="py-2.5 px-3 text-right font-semibold whitespace-nowrap">Stake × Mult</th>
                <th className="py-2.5 px-3 text-right font-semibold whitespace-nowrap">Entry → Exit/Spot</th>
                <th className="py-2.5 px-3 text-right font-semibold whitespace-nowrap">SL / TP</th>
                <th className="py-2.5 px-3 text-right font-semibold whitespace-nowrap">PnL</th>
                <th className="py-2.5 px-3 text-right font-semibold whitespace-nowrap">EV</th>
                <th className="py-2.5 px-3 text-center font-semibold whitespace-nowrap">Status</th>
                <th className="py-2.5 px-3 text-right font-semibold whitespace-nowrap">Aksi</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-ui-border-subtle font-mono tabular-nums text-[11px]">
              {filteredTrades.map((t) => {
                const isBuy = t.contractType === "MULTUP";
                const overlay =
                  t.status === "open" ? deriveOpenPositionOverlay(t, livePrice) : null;
                const effectivePnl = overlay?.pnlUsd ?? t.pnlUsd;
                const roiPct =
                  effectivePnl !== null && t.stakeUsd > 0
                    ? (effectivePnl / t.stakeUsd) * 100
                    : null;
                const exitOrSpot =
                  t.status === "open" ? livePrice ?? t.exitSpot : t.exitSpot;

                return (
                  <tr
                    key={t.id}
                    title={t.reason ?? undefined}
                    className="hover:bg-ui-hover/40 transition-colors"
                  >
                    <td className="py-2.5 px-3 text-ui-ink-secondary whitespace-nowrap">
                      <div>{formatWibDateTime(t.createdAt)}</div>
                      {t.status === "closed" && t.updatedAt > t.createdAt && (
                        <div className="text-[10px] text-ui-ink-muted">
                          Tutup {formatWibDateTime(t.updatedAt)}
                        </div>
                      )}
                    </td>

                    <td className="py-2.5 px-3 whitespace-nowrap">
                      <div className="flex items-center gap-1.5">
                        <Badge tone={isBuy ? "blue" : "red"}>
                          {isBuy ? "BUY" : "SELL"}
                        </Badge>
                        <span className="text-ui-ink font-semibold">{t.symbol}</span>
                      </div>
                      <div className="text-[10px] text-ui-ink-muted mt-0.5">
                        {t.derivContractId ? `#${t.derivContractId}` : t.id.slice(0, 12)}
                        {t.isVirtual ? " · Demo" : ""}
                      </div>
                    </td>

                    <td className="py-2.5 px-3 text-right text-ui-ink whitespace-nowrap">
                      ${t.stakeUsd.toFixed(2)}{" "}
                      <span className="text-ui-ink-muted">×{t.multiplier}</span>
                    </td>

                    <td className="py-2.5 px-3 text-right text-ui-ink whitespace-nowrap">
                      <span>{t.entrySpot !== null ? `$${t.entrySpot.toFixed(2)}` : "--"}</span>
                      <span className="text-ui-ink-muted"> → </span>
                      <span className="text-ui-ink-secondary">
                        {exitOrSpot !== null && Number.isFinite(exitOrSpot)
                          ? `$${exitOrSpot.toFixed(2)}`
                          : "--"}
                      </span>
                    </td>

                    <td className="py-2.5 px-3 text-right whitespace-nowrap">
                      <span className="text-ui-bear">
                        {t.stopLossUsd !== null ? `-$${t.stopLossUsd.toFixed(1)}` : "--"}
                      </span>
                      <span className="text-ui-ink-muted"> / </span>
                      <span className="text-ui-bull">
                        {t.takeProfitUsd !== null ? `+$${t.takeProfitUsd.toFixed(1)}` : "--"}
                      </span>
                    </td>

                    <td className="py-2.5 px-3 text-right whitespace-nowrap font-semibold">
                      {effectivePnl !== null ? (
                        <div
                          className={
                            effectivePnl >= 0 ? "text-ui-bull" : "text-ui-bear"
                          }
                        >
                          {formatSignedUsd(effectivePnl)}
                          {roiPct !== null && (
                            <span className="ml-1 text-[10px] opacity-80">
                              ({roiPct >= 0 ? "+" : ""}
                              {roiPct.toFixed(1)}%)
                            </span>
                          )}
                        </div>
                      ) : (
                        <span className="text-ui-ink-muted">--</span>
                      )}
                    </td>

                    <td className="py-2.5 px-3 text-right text-ui-ink-secondary whitespace-nowrap">
                      {t.expectedValueR !== null
                        ? `${t.expectedValueR >= 0 ? "+" : ""}${t.expectedValueR.toFixed(2)}R`
                        : "--"}
                    </td>

                    <td className="py-2.5 px-3 text-center whitespace-nowrap">
                      <Badge tone={statusTone(t.status)}>{statusLabel(t.status)}</Badge>
                    </td>

                    <td className="py-2.5 px-3 text-right whitespace-nowrap font-sans">
                      {t.status === "open" && (
                        <button
                          type="button"
                          disabled={busyTradeId === t.id}
                          onClick={() => onTradeAction(t.id, "close")}
                          className="rounded-md border border-ui-border bg-ui-elevated px-2 py-1 text-[11px] font-medium text-ui-bear hover:bg-ui-bear-bg disabled:opacity-50 transition-colors"
                        >
                          {busyTradeId === t.id ? "..." : "Tutup"}
                        </button>
                      )}
                      {t.status === "pending_approval" && (
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            disabled={busyTradeId === t.id}
                            onClick={() => onTradeAction(t.id, "approve")}
                            className="rounded-md bg-ui-bull px-2 py-1 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            disabled={busyTradeId === t.id}
                            onClick={() => onTradeAction(t.id, "reject")}
                            className="rounded-md border border-ui-border px-2 py-1 text-[11px] text-ui-ink-secondary hover:text-ui-bear disabled:opacity-50"
                          >
                            Reject
                          </button>
                        </div>
                      )}
                      {t.status !== "open" && t.status !== "pending_approval" && (
                        <span className="text-[10px] text-ui-ink-muted">
                          {t.decisionId ? t.decisionId.slice(0, 10) : "Deriv"}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export default TradeHistoryPanel;
