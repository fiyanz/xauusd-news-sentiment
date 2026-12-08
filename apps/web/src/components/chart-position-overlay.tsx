"use client";

import React, { useEffect, useRef, useState } from "react";
import type { IChartApi, ISeriesApi, Time } from "lightweight-charts";
import {
  computeFloatingPositionMetrics,
  type ChartOpenPosition,
} from "../lib/trade-positions";

interface ChartPositionOverlayProps {
  containerRef: React.RefObject<HTMLDivElement | null>;
  chartRef: React.RefObject<IChartApi | null>;
  candleRef: React.RefObject<ISeriesApi<"Candlestick"> | null>;
  timeframeSeconds: number;
  positions: ChartOpenPosition[];
  liveSpot: number | null;
  onClosePosition?: (tradeId: string) => void;
  closingTradeId?: string | null;
}

function formatUsdSigned(val: number): string {
  const abs = Math.abs(val).toFixed(2);
  return val >= 0 ? `+$${abs}` : `-$${abs}`;
}

export function ChartPositionOverlay({
  containerRef,
  chartRef,
  candleRef,
  timeframeSeconds,
  positions,
  liveSpot,
  onClosePosition,
  closingTradeId = null,
}: ChartPositionOverlayProps) {
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [, bump] = useState(0);
  const rafRef = useRef<number | null>(null);

  const scheduleRepaint = () => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      bump((n) => n + 1);
    });
  };

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const e = entries[0];
      if (e) {
        setSize({
          w: Math.round(e.contentRect.width),
          h: Math.round(e.contentRect.height),
        });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [containerRef]);

  useEffect(() => {
    const chart = chartRef.current;
    const el = containerRef.current;
    if (!chart || !el) return;

    const onRangeChange = () => scheduleRepaint();
    const onWheel = () => scheduleRepaint();
    const onPointerMove = (e: PointerEvent) => {
      if ((e.buttons & 1) === 1) scheduleRepaint();
    };
    const onPointerUpOrDbl = () => scheduleRepaint();

    chart.timeScale().subscribeVisibleLogicalRangeChange(onRangeChange);
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("pointermove", onPointerMove, { passive: true });
    el.addEventListener("pointerup", onPointerUpOrDbl, { passive: true });
    el.addEventListener("dblclick", onPointerUpOrDbl, { passive: true });

    return () => {
      try {
        chart.timeScale().unsubscribeVisibleLogicalRangeChange(onRangeChange);
      } catch {}
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("pointermove", onPointerMove);
      el.removeEventListener("pointerup", onPointerUpOrDbl);
      el.removeEventListener("dblclick", onPointerUpOrDbl);
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [chartRef, containerRef, positions.length, timeframeSeconds]);

  const chart = chartRef.current;
  const series = candleRef.current;
  if (!chart || !series || positions.length === 0 || size.w <= 0 || size.h <= 0) {
    return null;
  }

  const primary = positions[0]!;
  const priceAxisWidth = Math.max(58, Math.round(chart.priceScale("right").width() || 72));
  const plotWidth = Math.max(0, size.w - priceAxisWidth);
  const rightOffsetPx = priceAxisWidth + 10;
  const yMin = 14;
  const yMax = Math.max(40, size.h - 32);

  const yEntry = series.priceToCoordinate(primary.entryPrice);
  const yTp =
    primary.takeProfitPrice !== null
      ? series.priceToCoordinate(primary.takeProfitPrice)
      : null;
  const ySl =
    primary.stopLossPrice !== null
      ? series.priceToCoordinate(primary.stopLossPrice)
      : null;
  const ySpot =
    liveSpot !== null && Number.isFinite(liveSpot)
      ? series.priceToCoordinate(liveSpot)
      : null;

  const entryBucketTs =
    primary.createdAt > 0
      ? Math.floor(primary.createdAt / Math.max(60, timeframeSeconds)) *
        Math.max(60, timeframeSeconds)
      : 0;
  const rawEntryX =
    entryBucketTs > 0
      ? chart.timeScale().timeToCoordinate(entryBucketTs as Time)
      : null;
  const zoneLeft =
    rawEntryX !== null && Number.isFinite(rawEntryX)
      ? Math.max(0, Math.min(plotWidth, rawEntryX))
      : 0;
  const zoneWidth = Math.max(0, plotWidth - zoneLeft);

  const floating = computeFloatingPositionMetrics(primary, liveSpot);
  const isProfit = (floating.pnlUsd ?? 0) >= 0;
  const pnlText =
    floating.pnlUsd !== null
      ? `${formatUsdSigned(floating.pnlUsd)}${
          floating.pnlPct !== null
            ? ` (${floating.pnlPct >= 0 ? "+" : ""}${floating.pnlPct.toFixed(1)}%)`
            : ""
        }`
      : `$${primary.entryPrice.toFixed(2)}`;

  const tpLabel =
    primary.takeProfitUsd !== null
      ? `+$${primary.takeProfitUsd.toFixed(2)}${
          primary.takeProfitPct !== null ? ` (+${primary.takeProfitPct.toFixed(1)}%)` : ""
        }`
      : primary.takeProfitPrice !== null
      ? `$${primary.takeProfitPrice.toFixed(2)}`
      : null;

  const slLabel =
    primary.stopLossUsd !== null
      ? `-$${primary.stopLossUsd.toFixed(2)}${
          primary.stopLossPct !== null ? ` (-${primary.stopLossPct.toFixed(1)}%)` : ""
        }`
      : primary.stopLossPrice !== null
      ? `$${primary.stopLossPrice.toFixed(2)}`
      : null;

  const showTpOnLine = yTp !== null && yTp >= yMin && yTp <= yMax;
  const showEntryOnLine = yEntry !== null && yEntry >= yMin && yEntry <= yMax;
  const showSlOnLine = ySl !== null && ySl >= yMin && ySl <= yMax;

  const zoneTop =
    yEntry !== null && ySpot !== null
      ? Math.max(0, Math.min(yEntry, ySpot))
      : null;
  const zoneBottom =
    yEntry !== null && ySpot !== null
      ? Math.min(yMax + 12, Math.max(yEntry, ySpot))
      : null;
  const zoneHeight =
    zoneTop !== null && zoneBottom !== null ? Math.max(0, zoneBottom - zoneTop) : 0;

  return (
    <div className="pointer-events-none absolute inset-0 z-10 overflow-hidden">
      {/* Open Profit / Loss shading between entry price and live spot */}
      {zoneTop !== null && zoneHeight > 1 && zoneWidth > 4 && (
        <div
          className={isProfit ? "bg-ui-bull/[0.09]" : "bg-ui-bear/[0.09]"}
          style={{
            position: "absolute",
            left: zoneLeft,
            top: zoneTop,
            width: zoneWidth,
            height: zoneHeight,
          }}
        />
      )}

      {/* TP Order Tag (exact OpenPencil Page 1 style) */}
      {tpLabel && showTpOnLine && yTp !== null && (
        <div
          style={{ top: yTp, right: rightOffsetPx, transform: "translateY(-50%)" }}
          className="pointer-events-none absolute h-[22px] flex items-center rounded-[4px] border border-ui-bull bg-ui-surface overflow-hidden shadow-sm select-none font-mono tabular-nums text-[10px]"
        >
          <span className="h-full flex items-center px-1.5 bg-ui-bull-bg font-bold text-ui-bull">
            TP
          </span>
          <span className="h-full flex items-center px-2 font-medium text-ui-bull whitespace-nowrap">
            {tpLabel}
          </span>
        </div>
      )}

      {/* Off-screen TP compact edge badge when TP is above viewport */}
      {tpLabel && !showTpOnLine && yTp !== null && yTp < yMin && (
        <div
          style={{ top: 8, right: rightOffsetPx }}
          title={`TP di $${primary.takeProfitPrice?.toFixed(2) ?? "--"} (di atas rentang harga)`}
          className="pointer-events-none absolute h-[20px] flex items-center rounded-[4px] border border-ui-bull/80 bg-ui-surface/95 overflow-hidden shadow-sm select-none font-mono tabular-nums text-[10px]"
        >
          <span className="h-full flex items-center px-1.5 bg-ui-bull-bg font-bold text-ui-bull">
            ↑ TP
          </span>
          <span className="h-full flex items-center px-1.5 font-medium text-ui-bull whitespace-nowrap">
            {tpLabel} · ${primary.takeProfitPrice?.toFixed(2)}
          </span>
        </div>
      )}

      {/* Entry Order Tag (with live PnL & close button) */}
      {showEntryOnLine && yEntry !== null && (
        <div
          style={{ top: yEntry, right: rightOffsetPx, transform: "translateY(-50%)" }}
          className="pointer-events-auto absolute h-[22px] flex items-center rounded-[4px] border border-ui-border bg-ui-surface overflow-hidden shadow-sm select-none font-mono tabular-nums text-[10px]"
        >
          <span className="h-full flex items-center px-1.5 bg-ui-accent-bg font-bold text-ui-accent-ink whitespace-nowrap">
            {primary.side} ${primary.stakeUsd}
          </span>
          <span
            className={`h-full flex items-center px-2 font-bold whitespace-nowrap ${
              isProfit ? "bg-ui-bull-bg text-ui-bull" : "bg-ui-bear-bg text-ui-bear"
            }`}
          >
            {pnlText}
          </span>
          {onClosePosition && (
            <button
              type="button"
              disabled={closingTradeId === primary.id}
              onClick={() => onClosePosition(primary.id)}
              title="Tutup posisi Deriv Demo"
              className="w-5 h-full flex items-center justify-center border-l border-ui-border-subtle text-ui-ink-muted hover:text-ui-bear hover:bg-ui-bear-bg disabled:opacity-40 transition-colors text-[12px] leading-none"
            >
              ×
            </button>
          )}
        </div>
      )}

      {/* Off-screen Entry compact badge if scrolled away vertically */}
      {!showEntryOnLine && yEntry !== null && (
        <div
          style={{
            top: yEntry < yMin ? 32 : undefined,
            bottom: yEntry > yMax ? 54 : undefined,
            right: rightOffsetPx,
          }}
          className="pointer-events-auto absolute h-[20px] flex items-center rounded-[4px] border border-ui-border bg-ui-surface/95 overflow-hidden shadow-sm select-none font-mono tabular-nums text-[10px]"
        >
          <span className="h-full flex items-center px-1.5 bg-ui-accent-bg font-bold text-ui-accent-ink whitespace-nowrap">
            {yEntry < yMin ? "↑" : "↓"} {primary.side} ${primary.stakeUsd}
          </span>
          <span
            className={`h-full flex items-center px-1.5 font-bold whitespace-nowrap ${
              isProfit ? "bg-ui-bull-bg text-ui-bull" : "bg-ui-bear-bg text-ui-bear"
            }`}
          >
            {pnlText}
          </span>
          {onClosePosition && (
            <button
              type="button"
              disabled={closingTradeId === primary.id}
              onClick={() => onClosePosition(primary.id)}
              title="Tutup posisi Deriv Demo"
              className="w-5 h-full flex items-center justify-center border-l border-ui-border-subtle text-ui-ink-muted hover:text-ui-bear hover:bg-ui-bear-bg disabled:opacity-40 transition-colors text-[12px] leading-none"
            >
              ×
            </button>
          )}
        </div>
      )}

      {/* SL Order Tag (exact OpenPencil Page 1 style) */}
      {slLabel && showSlOnLine && ySl !== null && (
        <div
          style={{ top: ySl, right: rightOffsetPx, transform: "translateY(-50%)" }}
          className="pointer-events-none absolute h-[22px] flex items-center rounded-[4px] border border-ui-bear bg-ui-surface overflow-hidden shadow-sm select-none font-mono tabular-nums text-[10px]"
        >
          <span className="h-full flex items-center px-1.5 bg-ui-bear-bg font-bold text-ui-bear">
            SL
          </span>
          <span className="h-full flex items-center px-2 font-medium text-ui-bear whitespace-nowrap">
            {slLabel}
          </span>
        </div>
      )}

      {/* Off-screen SL compact edge badge when SL is below viewport */}
      {slLabel && !showSlOnLine && ySl !== null && ySl > yMax && (
        <div
          style={{ bottom: 30, right: rightOffsetPx }}
          title={`SL di $${primary.stopLossPrice?.toFixed(2) ?? "--"} (di bawah rentang harga)`}
          className="pointer-events-none absolute h-[20px] flex items-center rounded-[4px] border border-ui-bear/80 bg-ui-surface/95 overflow-hidden shadow-sm select-none font-mono tabular-nums text-[10px]"
        >
          <span className="h-full flex items-center px-1.5 bg-ui-bear-bg font-bold text-ui-bear">
            ↓ SL
          </span>
          <span className="h-full flex items-center px-1.5 font-medium text-ui-bear whitespace-nowrap">
            {slLabel} · ${primary.stopLossPrice?.toFixed(2)}
          </span>
        </div>
      )}
    </div>
  );
}

export default ChartPositionOverlay;
