"use client";

/**
 * Alat gambar chart — overlay SVG di atas canvas lightweight-charts.
 *
 * 3 tool: trendline (2 klik), horizontal line (1 klik), measure (2 klik,
 * label USD + pips). Titik tersimpan di ruang (time, price) sehingga garis
 * menempel pada harga yang sama saat zoom/pan; koordinat piksel dihitung
 * ulang tiap render lewat API chart (logicalToCoordinate / priceToCoordinate).
 *
 * Sengaja minimalis (web pembelajaran): per-session di memori (bukan
 * persist), undo + hapus semua; tanpa drag-geser garis.
 */
import React, { useEffect, useRef, useState } from "react";
import type { IChartApi, ISeriesApi, Logical } from "lightweight-charts";
import {
  DRAWING_COLORS,
  MAX_DRAWINGS,
  formatPriceDelta,
  nextDrawingId,
  type AnchorPoint,
  type Drawing,
  type DrawingTool,
} from "../lib/drawing";

interface ChartDrawingsProps {
  containerRef: React.RefObject<HTMLDivElement | null>;
  chartRef: React.RefObject<IChartApi | null>;
  candleRef: React.RefObject<ISeriesApi<"Candlestick"> | null>;
  tool: DrawingTool | null;
  onToolDone: () => void;
  drawings: Drawing[];
  onChangeDrawings: (next: Drawing[]) => void;
}

interface PendingState {
  tool: DrawingTool;
  points: AnchorPoint[];
  cursor: AnchorPoint | null;
}

export function ChartDrawings({
  containerRef,
  chartRef,
  candleRef,
  tool,
  onToolDone,
  drawings,
  onChangeDrawings,
}: ChartDrawingsProps) {
  const [pending, setPending] = useState<PendingState | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [, bump] = useState(0);
  const rafRef = useRef<number | null>(null);

  // Gambar ulang saat pan/zoom (rAF throttle, bukan tiap frame mentah).
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const handler = () => {
      if (rafRef.current !== null) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        bump((n) => n + 1);
      });
    };
    chart.timeScale().subscribeVisibleLogicalRangeChange(handler);
    return () => {
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(handler);
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, [chartRef]);

  // Ikuti ukuran container (tinggi berubah saat RSI pane toggle).
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const e = entries[0];
      if (e) setSize({ w: Math.round(e.contentRect.width), h: Math.round(e.contentRect.height) });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [containerRef]);

  // Tool berganti (termasuk null) -> reset draft.
  useEffect(() => {
    setPending(null);
  }, [tool]);

  function toAnchor(e: React.PointerEvent): AnchorPoint | null {
    const chart = chartRef.current;
    const series = candleRef.current;
    const el = containerRef.current;
    if (!chart || !series || !el) return null;
    const rect = el.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const logical = chart.timeScale().coordinateToLogical(x);
    if (logical === null) return null;
    const price = series.coordinateToPrice(y);
    if (price === null || !Number.isFinite(price)) return null;
    return { time: logical, price };
  }

  function toScreen(p: AnchorPoint): { x: number; y: number } | null {
    const chart = chartRef.current;
    const series = candleRef.current;
    if (!chart || !series) return null;
    // p.time = logis bar (number). v5 mem-brand tipe Logical (nominal),
    // jadi cast balik diperlukan — nilai runtime-nya memang number.
    const x = chart.timeScale().logicalToCoordinate(p.time as Logical);
    const y = series.priceToCoordinate(p.price);
    if (x === null || y === null) return null;
    return { x, y };
  }

  function finishPending(points: AnchorPoint[], t: DrawingTool) {
    if (points.length < (t === "hline" ? 1 : 2)) return;
    const next = drawings.length >= MAX_DRAWINGS ? drawings.slice(1) : [...drawings];
    next.push({ id: nextDrawingId(), tool: t, points });
    onChangeDrawings(next);
    setPending(null);
    onToolDone();
  }

  function handlePointerDown(e: React.PointerEvent) {
    if (!tool) return;
    e.preventDefault();
    const anchor = toAnchor(e);
    if (!anchor) return;

    if (tool === "hline") {
      finishPending([anchor], "hline");
      return;
    }

    // Klik pertama = titik awal; klik kedua = selesaikan. Closure `pending`
    // selalu segar: pointerdown diskrit diproses antar-re-render.
    const points = pending && pending.tool === tool ? [...pending.points, anchor] : [anchor];
    if (points.length >= 2) {
      finishPending(points, tool);
    } else {
      setPending({ tool, points, cursor: anchor });
    }
  }

  function handlePointerMove(e: React.PointerEvent) {
    if (!tool) return;
    const cursor = toAnchor(e);
    if (!cursor) return;
    setPending((prev) => (prev ? { ...prev, cursor } : prev));
  }

  const hlines: { key: string; y: number }[] = [];
  const segments: { key: string; a: { x: number; y: number }; b: { x: number; y: number }; tool: DrawingTool; label?: string }[] = [];

  const pushDrawing = (d: Drawing) => {
    if (d.tool === "hline" && d.points[0]) {
      const y = toScreen(d.points[0]!);
      if (y) hlines.push({ key: d.id, y: y.y });
      return;
    }
    if (d.points.length < 2) return;
    const a = toScreen(d.points[0]!);
    const b = toScreen(d.points[1]!);
    if (!a || !b) return;
    const label =
      d.tool === "measure" ? formatPriceDelta(d.points[1]!.price - d.points[0]!.price) : undefined;
    segments.push({ key: d.id, a, b, tool: d.tool, label });
  };
  drawings.forEach(pushDrawing);

  // Preview draft (titik awal -> kursor).
  if (pending && pending.points.length === 1) {
    const a = toScreen(pending.points[0]!);
    const b = pending.cursor ? toScreen(pending.cursor) : null;
    if (a && b) {
      if (pending.tool === "hline") hlines.push({ key: "pending", y: a.y });
      else segments.push({ key: "pending", a, b, tool: pending.tool });
    }
    if (a) segments.push({ key: "pending-dot", a, b: a, tool: pending.tool });
  }

  return (
    <svg
      width={size.w}
      height={size.h}
      className="absolute inset-0 z-10"
      // Tanpa tool aktif: overlay tembus (pointer-events none) supaya pan/zoom
      // chart tidak terhalang; dengan tool: menangkap klik untuk menggambar.
      style={{
        cursor: tool ? "crosshair" : "default",
        pointerEvents: tool ? "auto" : "none",
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
    >
      {hlines.map((l) => (
        <line
          key={l.key}
          x1={0}
          y1={l.y}
          x2={size.w}
          y2={l.y}
          stroke={DRAWING_COLORS.hline}
          strokeWidth={1}
          strokeDasharray="6 3"
          opacity={0.9}
        />
      ))}
      {segments.map((s) =>
        s.a.x === s.b.x && s.a.y === s.b.y ? (
          <circle
            key={s.key}
            cx={s.a.x}
            cy={s.a.y}
            r={3}
            fill={DRAWING_COLORS[s.tool]}
            stroke="#0E131A"
            strokeWidth={1}
          />
        ) : (
          <g key={s.key}>
            <line
              x1={s.a.x}
              y1={s.a.y}
              x2={s.b.x}
              y2={s.b.y}
              stroke={DRAWING_COLORS[s.tool]}
              strokeWidth={1.5}
              opacity={0.95}
            />
            {s.label && (
              <text
                x={(s.a.x + s.b.x) / 2 + 8}
                y={(s.a.y + s.b.y) / 2 - 6}
                fill={DRAWING_COLORS.measure}
                fontSize={11}
                fontFamily="monospace"
                stroke="#0E131A"
                strokeWidth={3}
                paintOrder="stroke"
              >
                {s.label}
              </text>
            )}
          </g>
        )
      )}
    </svg>
  );
}

export default ChartDrawings;
