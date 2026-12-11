"use client";

import React, { useEffect, useRef, useState } from "react";
import {
  createChart,
  createSeriesMarkers,
  CandlestickSeries,
  HistogramSeries,
  LineSeries,
  ColorType,
  CrosshairMode,
  ISeriesApi,
  IChartApi,
  IPriceLine,
  ISeriesMarkersPluginApi,
  SeriesMarker,
  Time,
  LineStyle,
} from "lightweight-charts";
import { ZoomIn, TrendingUp, Minus, Ruler, Undo2, Trash2 } from "lucide-react";
import { getChartThemePalette, type UiTheme } from "../lib/theme";
import ChartDrawings from "./chart-drawings";
import ChartPositionOverlay from "./chart-position-overlay";
import type { Drawing, DrawingTool } from "../lib/drawing";
import {
  buildChartMarkers,
  findNearestCandleTime,
  type CalendarMarkerEvent,
} from "../lib/chart-markers";
import {
  VIEWPORT_CONFIG,
  restoreRange,
  shouldPrepend,
} from "../lib/chart-viewport";
import {
  DEFAULT_CHART_VIEW,
  INDICATORS,
  type ChartViewSettings,
  type IndicatorKey,
  type IndicatorPoint,
  type IndicatorToggles,
  sma,
  bollinger,
  rsi,
} from "../lib/indicators";
import { dataAge, type DataAge } from "../lib/data-age";
import type { LiveTick } from "../lib/market-feed";
import {
  computeFloatingPositionMetrics,
  type ChartOpenPosition,
} from "../lib/trade-positions";

// Drawing per timeframe, memori saja (bukan localStorage — sengaja sederhana;
// refresh halaman mengosongkan, sesuai scope "alat bantu belajar").
const drawingsByTf = new Map<string, Drawing[]>();

interface CandleItem {
  time: Time;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

/**
 * Satu kosakata provenance dari kedua route (deriv-cfd/csv-historical/simulated).
 * "unknown" hanya state awal UI sebelum response tiba — bukan label API.
 */
type ChartDataSource = "deriv-cfd" | "csv-historical" | "simulated" | "unknown";

function sourceLabel(source: ChartDataSource): string {
  switch (source) {
    case "deriv-cfd":
      return "Deriv CFD";
    case "csv-historical":
      return "CSV historis";
    case "simulated":
      return "Simulasi";
    default:
      return "";
  }
}

function sourceTitle(source: ChartDataSource): string {
  switch (source) {
    case "deriv-cfd":
      return "Candle dari Deriv (CFD Gold/USD), bukan spot interbank.";
    case "csv-historical":
      return "Berasal dari dataset historis CSV (termasuk estimasi H1 untuk intraday).";
    case "simulated":
      return "Data sintetis — bukan harga pasar nyata.";
    default:
      return "";
  }
}

export interface MarketChartProps {
  timeframe: string;
  /** Toggle indikator (state di page.tsx — satu sumber, dipakai panel belajar). */
  indicators: IndicatorToggles;
  /** Pengaturan tampilan elemen opsional chart (marker makro, garis target, volume, RSI). */
  viewSettings?: ChartViewSettings;
  /** Tick SSE terpusat dari page.tsx agar hanya ada 1 koneksi SSE di halaman. */
  externalTick?: LiveTick | null;
  /** Bila true, chart tidak membuka EventSource internal sendiri. */
  useExternalStream?: boolean;
  /** Tema visual aktif dari toolbar atas. */
  theme?: UiTheme;
  /** Level sinyal TP / SL / Entry saat tab Signals Hermes aktif. */
  signalLevels?: {
    entry?: number | null;
    stopLoss?: number | null;
    takeProfit?: number | null;
  } | null;
  /** Posisi Deriv Demo berstatus open untuk digambar langsung di chart. */
  openPositions?: ChartOpenPosition[];
  /** Handler tutup posisi langsung dari Entry Order Tag pada chart. */
  onClosePosition?: (tradeId: string) => void;
  closingTradeId?: string | null;
  onPriceUpdate?: (price: { open: number; high: number; low: number; close: number; change: number }) => void;
}

function sanitizeChartCandles(rows: CandleItem[], tfSec: number): CandleItem[] {
  const byBucket = new Map<number, CandleItem>();
  for (const c of rows) {
    const rawTs = Number(c.time);
    if (!Number.isFinite(rawTs)) continue;
    const alignedTs = tfSec > 0 ? Math.floor(rawTs / tfSec) * tfSec : rawTs;
    const isExact = tfSec <= 0 || rawTs % tfSec === 0;
    const existing = byBucket.get(alignedTs);
    if (!existing || isExact) {
      byBucket.set(alignedTs, {
        ...c,
        time: alignedTs as Time,
      });
    }
  }
  return Array.from(byBucket.values()).sort(
    (a, b) => (a.time as number) - (b.time as number)
  );
}

function getTimeframeSeconds(tf: string): number {
  switch (tf) {
    case "5m":
      return 300;
    case "15m":
      return 900;
    case "30m":
      return 1800;
    case "4h":
      return 14400;
    case "1D":
      return 86400;
    case "1h":
    default:
      return 3600;
  }
}

export function MarketChart({
  timeframe,
  indicators,
  viewSettings = DEFAULT_CHART_VIEW,
  externalTick,
  useExternalStream = false,
  theme = "dark",
  signalLevels = null,
  openPositions = [],
  onClosePosition,
  closingTradeId = null,
  onPriceUpdate,
}: MarketChartProps) {
  const chartContainerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volumeSeriesRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const signalPriceLinesRef = useRef<IPriceLine[]>([]);
  const positionPriceLinesRef = useRef<IPriceLine[]>([]);
  const openPositionsRef = useRef<ChartOpenPosition[]>(openPositions);
  openPositionsRef.current = openPositions;
  const isCrosshairHoveredRef = useRef(false);
  const themeRef = useRef<UiTheme>(theme);
  themeRef.current = theme;
  // v5: marker series bukan method series — plugin terpisah, di-update setMarkers().
  const markersPluginRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);

  // Indikator teknikal: overlay MA/BB di pane harga, RSI di pane 1 (opsional).
  const maSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const bbUpperRef = useRef<ISeriesApi<"Line"> | null>(null);
  const bbMiddleRef = useRef<ISeriesApi<"Line"> | null>(null);
  const bbLowerRef = useRef<ISeriesApi<"Line"> | null>(null);
  const rsiSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  // Nilai terakhir tiap indikator aktif untuk legend chart.
  const [indicatorLegend, setIndicatorLegend] = useState<Partial<Record<IndicatorKey, number>>>({});
  // Ref sinkron: applyIndicators dipanggil dari closure effect [timeframe]
  // (candle load/prepend/tick) — harus membaca toggle TERKINI, bukan value
  // saat render mount.
  const indicatorsRef = useRef(indicators);
  indicatorsRef.current = indicators;
  const viewSettingsRef = useRef(viewSettings);
  viewSettingsRef.current = viewSettings;

  // Alat gambar: tool aktif + daftar drawing (init dari memori per-TF).
  const [drawingTool, setDrawingTool] = useState<DrawingTool | null>(null);
  const drawingToolRef = useRef<DrawingTool | null>(null);
  drawingToolRef.current = drawingTool;
  const [drawings, setDrawings] = useState<Drawing[]>(
    () => drawingsByTf.get(timeframe) ?? []
  );
  // Reset tool + muat drawing saat timeframe berganti.
  useEffect(() => {
    setDrawingTool(null);
    setDrawings(drawingsByTf.get(timeframe) ?? []);
  }, [timeframe]);
  const changeDrawings = (next: Drawing[]) => {
    setDrawings(next);
    drawingsByTf.set(timeframe, next);
  };
  const pickTool = (t: DrawingTool) => {
    setDrawingTool((cur) => (cur === t ? null : t));
  };
  // Esc membatalkan tool gambar aktif.
  useEffect(() => {
    if (!drawingTool) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrawingTool(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawingTool]);

  // Pane volume hanya tampil bila user mengaktifkannya di Tampilan dan ada volume > 0.
  function syncVolumePane(data: CandleItem[]) {
    const show =
      viewSettingsRef.current.showVolume && data.some((c) => (c.volume ?? 0) > 0);
    volumeSeriesRef.current?.applyOptions({ visible: show });
    chartRef.current?.priceScale("right").applyOptions({
      scaleMargins: show
        ? VIEWPORT_CONFIG.priceScaleMargins
        : VIEWPORT_CONFIG.priceScaleMarginsNoVolume,
    });
  }

  const [isLoading, setIsLoading] = useState(true);
  // Tanpa data nyata (DB + CSV kosong) -> state jujur, bukan chart sintetis.
  const [noData, setNoData] = useState(false);
  // Umur data chart = now - timestamp candle terakhir. Basi (worker/service
  // berhenti) langsung terlihat, bukan tertukar dengan "grafik berhenti bergerak".
  const [dataAgeInfo, setDataAgeInfo] = useState<DataAge | null>(null);
  // Provenance candle di layar — satu kosakata API (deriv-cfd/csv-historical/
  // simulated); "unknown" hanya state awal sebelum response tiba.
  const [dataSource, setDataSource] = useState<ChartDataSource>("unknown");
  const dataSourceRef = useRef<ChartDataSource>("unknown");
  const lastTailResyncAtRef = useRef<number>(0);
  const tailResyncPendingRef = useRef<boolean>(false);
  const resyncTailRef = useRef<() => Promise<void>>(async () => {});
  const processIncomingTickRef = useRef<(tick: { price?: number; timestampUtc?: number }) => void>(
    () => {}
  );
  const useExternalStreamRef = useRef(useExternalStream);
  useExternalStreamRef.current = useExternalStream;
  const calendarEventsRef = useRef<CalendarMarkerEvent[]>([]);
  const [markerCount, setMarkerCount] = useState(0);

  function applyMarkers(candles: CandleItem[]) {
    if (!markersPluginRef.current) return;
    const tfSec = getTimeframeSeconds(timeframeRef.current);
    const markers: SeriesMarker<Time>[] = [];
    let calendarCount = 0;

    if (viewSettingsRef.current.showMacroMarkers) {
      const built = buildChartMarkers(candles, calendarEventsRef.current, tfSec);
      markers.push(...built.markers);
      calendarCount = built.calendarCount;
    }

    if (candles.length > 0 && openPositionsRef.current.length > 0) {
      const palette = getChartThemePalette(themeRef.current);
      const minTs = candles[0]!.time as number;
      const maxTs = (candles[candles.length - 1]!.time as number) + tfSec;
      for (const pos of openPositionsRef.current) {
        if (pos.createdAt <= 0 || pos.createdAt < minTs || pos.createdAt > maxTs) continue;
        const nearest = findNearestCandleTime(candles, pos.createdAt);
        if (nearest === null) continue;
        markers.push({
          time: nearest,
          position: pos.side === "BUY" ? "belowBar" : "aboveBar",
          shape: pos.side === "BUY" ? "arrowUp" : "arrowDown",
          color: pos.side === "BUY" ? palette.upColor : palette.downColor,
          text: pos.side,
        });
      }
    }

    markers.sort((a, b) => (a.time as number) - (b.time as number));
    markersPluginRef.current.setMarkers(markers);
    setMarkerCount((prev) => (prev === calendarCount ? prev : calendarCount));
  }
  const lastPriceRef = useRef<number | null>(null);
  // Tick SSE Deriv terakhir (ms epoch). Umur data = now - max(candle ts, tick
  // terakhir): di TF 4h candle terakhir boleh berusia 3h (baru buka bucket)
  // selama tick masih masuk — data tetap fresh, tidak boleh tampil "stale".
  const lastTickAtRef = useRef(0);
  const timeframeRef = useRef(timeframe);

  // Toolbar drawing lama (activeTool/isMagnet/isLocked/showDrawings) dihapus:
  // deletion test membuktikan state-nya tidak pernah memengaruhi chart —
  // cuma styling tombol + localStorage, tanpa implementasi drawing nyata.
  // Satu-satunya tool fungsional (ZoomIn -> fitContent) dipertahankan.

  const [hoveredCandle, setHoveredCandle] = useState<{
    open: number;
    high: number;
    low: number;
    close: number;
    change: number;
  } | null>(null);

  const onPriceUpdateRef = useRef(onPriceUpdate);
  onPriceUpdateRef.current = onPriceUpdate;

  const currentCandlesRef = useRef<CandleItem[]>([]);
  const isFetchingOlderRef = useRef(false);
  const hasMoreHistoryRef = useRef(true);
  const isReadyRef = useRef(false);
  const userHasInteractedRef = useRef(false);

  // Initialize Lightweight Charts canvas with active Aurum theme
  useEffect(() => {
    if (!chartContainerRef.current) return;
    const palette = getChartThemePalette(themeRef.current);

    const chart = createChart(chartContainerRef.current, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: palette.background },
        textColor: palette.textColor,
      },
      grid: {
        vertLines: { color: palette.gridColor },
        horzLines: { color: palette.gridColor },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: {
          color: "rgba(155, 163, 180, 0.28)",
          width: 1,
          style: 3,
          labelBackgroundColor: palette.crosshairBg,
        },
        horzLine: {
          color: "rgba(155, 163, 180, 0.28)",
          width: 1,
          style: 3,
          labelBackgroundColor: palette.downColor,
        },
      },
      rightPriceScale: {
        borderColor: palette.borderColor,
        scaleMargins: VIEWPORT_CONFIG.priceScaleMargins,
      },
      timeScale: {
        borderColor: palette.borderColor,
        timeVisible: true,
        secondsVisible: false,
        barSpacing: VIEWPORT_CONFIG.barSpacing,
        minBarSpacing: VIEWPORT_CONFIG.minBarSpacing,
        rightOffset: VIEWPORT_CONFIG.rightOffset,
        lockVisibleTimeRangeOnResize: true,
      },
      handleScale: {
        mouseWheel: true,
        pinch: true,
        axisPressedMouseMove: true,
      },
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: true,
        horzTouchDrag: true,
        vertTouchDrag: true,
      },
    });

    // Candlestick Theme: Emerald Bullish, Rose Bearish (active Aurum mode)
    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: palette.upColor,
      downColor: palette.downColor,
      borderVisible: true,
      borderUpColor: palette.upColor,
      borderDownColor: palette.downColor,
      wickUpColor: palette.upColor,
      wickDownColor: palette.downColor,
    });

    const volumeSeries = chart.addSeries(HistogramSeries, {
      visible: false,
      color: "#2962FF",
      priceFormat: {
        type: "volume",
      },
      priceScaleId: "",
      lastValueVisible: false,
      priceLineVisible: false,
    });

    chart.priceScale("right").applyOptions({
      scaleMargins: VIEWPORT_CONFIG.priceScaleMarginsNoVolume,
    });

    // Marker event ekonomi (CPI/NFP/FOMC) di atas candle.
    const markersPlugin = createSeriesMarkers(candleSeries, []);
    markersPluginRef.current = markersPlugin;

    // --- Indikator teknikal -------------------------------------------------
    // MA/BB = overlay LineSeries di pane harga (pane 0). RSI = LineSeries
    // di pane terpisah (v5) dengan garis acuan 30/70 + skala 0-100.
    const maSeries = chart.addSeries(LineSeries, {
      color: INDICATORS.ma.color,
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    });
    const bbStyle = {
      lineWidth: 1 as const,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    };
    const bbUpper = chart.addSeries(LineSeries, { ...bbStyle, color: INDICATORS.bb.color, lineStyle: LineStyle.Dotted });
    const bbMiddle = chart.addSeries(LineSeries, { ...bbStyle, color: INDICATORS.bb.color, lineStyle: LineStyle.Dotted });
    const bbLower = chart.addSeries(LineSeries, { ...bbStyle, color: INDICATORS.bb.color, lineStyle: LineStyle.Dotted });
    maSeriesRef.current = maSeries;
    bbUpperRef.current = bbUpper;
    bbMiddleRef.current = bbMiddle;
    bbLowerRef.current = bbLower;
    // Pane RSI dibuat dinamis hanya saat indikator RSI 14 diaktifkan user,
    // agar tidak ada pane kecil kosong di bawah candle utama.
    rsiSeriesRef.current = null;

    chartRef.current = chart;
    candleSeriesRef.current = candleSeries;
    volumeSeriesRef.current = volumeSeries;

    // Crosshair listener to update OHLC live
    chart.subscribeCrosshairMove((param) => {
      if (
        param.point === undefined ||
        !param.time ||
        param.point.x < 0 ||
        param.point.y < 0
      ) {
        isCrosshairHoveredRef.current = false;
        return;
      }

      isCrosshairHoveredRef.current = true;
      const data = param.seriesData.get(candleSeries) as CandleItem | undefined;
      if (data && data.open !== undefined) {
        const change = Number((((data.close - data.open) / data.open) * 100).toFixed(2));
        const val = {
          open: data.open,
          high: data.high,
          low: data.low,
          close: data.close,
          change,
        };
        setHoveredCandle(val);
        onPriceUpdateRef.current?.(val);
      }
    });

    // User interaction tracking (capture phase so stopPropagation by chart canvas cannot block it)
    const onUserTouch = () => {
      userHasInteractedRef.current = true;
    };
    const chartContainerEl = chartContainerRef.current;
    if (chartContainerEl) {
      chartContainerEl.addEventListener("wheel", onUserTouch, { capture: true, passive: true });
      chartContainerEl.addEventListener("pointerdown", onUserTouch, { capture: true, passive: true });
      chartContainerEl.addEventListener("mousedown", onUserTouch, { capture: true, passive: true });
      chartContainerEl.addEventListener("touchstart", onUserTouch, { capture: true, passive: true });
    }
    window.addEventListener("wheel", onUserTouch, { capture: true, passive: true });
    window.addEventListener("pointerdown", onUserTouch, { capture: true, passive: true });
    window.addEventListener("mousedown", onUserTouch, { capture: true, passive: true });
    window.addEventListener("touchstart", onUserTouch, { capture: true, passive: true });

    // Dynamic historical scroll & user view persistence
    let saveRangeTimer: NodeJS.Timeout | null = null;
    chart.timeScale().subscribeVisibleLogicalRangeChange(async (newRange) => {
      if (!newRange) return;

      // Persist visible view ONLY after real user interaction (wheel/pointer/touch).
      // Programmatic range changes (setData awal, restore, prepend history) tidak
      // boleh menimpa posisi tersimpan di localStorage.
      if (userHasInteractedRef.current && isReadyRef.current) {
        if (saveRangeTimer) clearTimeout(saveRangeTimer);
        saveRangeTimer = setTimeout(() => {
          try {
            localStorage.setItem(
              `xau_chart_range_${timeframe}`,
              JSON.stringify({
                from: newRange.from,
                to: newRange.to,
              })
            );
          } catch {}
        }, VIEWPORT_CONFIG.saveRangeDebounceMs);
      }

      if (isFetchingOlderRef.current || !hasMoreHistoryRef.current) return;

      // Prepend history lama saat user scroll mendekati batas kiri
      // (ambang bar dari VIEWPORT_CONFIG, pure shouldPrepend).
      if (shouldPrepend(newRange) && currentCandlesRef.current.length > 0) {
        isFetchingOlderRef.current = true;
        const earliestTs = currentCandlesRef.current[0]!.time as number;

        try {
          let olderCandles: CandleItem[] = [];

          // 1. Candle dari apps/api (DB Deriv -> CSV historis), retry 1x agar
          //    tidak jatuh palsu ke CSV futures yang berselisih basis ~$70.
          let res = await fetch(`/api/market/xauusd-candles?tf=${timeframe}&limit=200&to=${earliestTs - 1}`, {
            cache: "no-store",
            signal: AbortSignal.timeout(12000),
          }).catch(() => null);

          if (!res || !res.ok) {
            res = await fetch(`/api/market/xauusd-candles?tf=${timeframe}&limit=200&to=${earliestTs - 1}`, {
              cache: "no-store",
              signal: AbortSignal.timeout(12000),
            }).catch(() => null);
          }

          // 2. Fallback candle-cache hanya jika chart tidak sedang memakai Deriv CFD
          //    (mencegah pencampuran spot Deriv dengan futures CSV).
          if ((!res || !res.ok) && dataSourceRef.current !== "deriv-cfd") {
            res = await fetch(`/api/market/candles?tf=${timeframe}&limit=200&to=${earliestTs - 1}`, {
              cache: "no-store",
              signal: AbortSignal.timeout(8000),
            }).catch(() => null);
          }

          if (res && res.ok) {
            const json = await res.json();
            const tfSec = getTimeframeSeconds(timeframe);
            olderCandles = sanitizeChartCandles(
              (json.data || []).map((c: any) => ({
                time: c.timestampUtc as Time,
                open: c.open,
                high: c.high,
                low: c.low,
                close: c.close,
                volume: c.volume,
              })),
              tfSec
            );

            if (olderCandles.length === 0) {
              hasMoreHistoryRef.current = false;
            } else {
              const existingMap = new Set(currentCandlesRef.current.map((c) => c.time));
              const freshOlder = olderCandles.filter((c) => !existingMap.has(c.time));

              if (freshOlder.length > 0) {
                // Tangkap view user SEBELUM setData: setData(merged) mereset
                // visible logical range, dan index bar bergeser sebanyak bar
                // lama yang di-prepend. Tanpa re-apply shift, view loncat ke
                // default (ini bug "refresh kembali ke default bukan chart
                // terakhir" — restore view lama memicu prepend lalu reset).
                const prevRange = chartRef.current?.timeScale().getVisibleLogicalRange() ?? null;
                const merged = sanitizeChartCandles(
                  [...freshOlder, ...currentCandlesRef.current],
                  tfSec
                );
                currentCandlesRef.current = merged;
                candleSeries.setData(merged);

                const volumeData = merged.map((c) => ({
                  time: c.time,
                  value: c.volume ?? 0,
                  color: c.close >= c.open ? "rgba(41, 98, 255, 0.35)" : "rgba(242, 54, 69, 0.35)",
                }));
                volumeSeries.setData(volumeData);
                syncVolumePane(merged);
                applyIndicators();
                applyMarkers(merged);

                // Pertahankan view user: geser logical range sebanyak bar yang
                // di-prepend supaya candle yang sama tetap terlihat (bukan reset).
                if (prevRange) {
                  const shift = freshOlder.length;
                  chartRef.current?.timeScale().setVisibleLogicalRange({
                    from: prevRange.from + shift,
                    to: prevRange.to + shift,
                  });
                }
              } else {
                hasMoreHistoryRef.current = false;
              }
            }
          }
        } catch {
          // Quiet network retry
        } finally {
          isFetchingOlderRef.current = false;
        }
      }
    });

    // Tarik bebas naik-turun di area candle (geser sumbu harga vertikal 1:1
    // saat autoScale aktif; setelah lepas ke manual, Lightweight Charts ambil alih).
    let vertDrag: {
      startY: number;
      startRange: { from: number; to: number };
      plotHeight: number;
      unlocked: boolean;
    } | null = null;

    const onPlotPointerDown = (e: PointerEvent) => {
      if (e.button !== 0 || drawingToolRef.current) return;
      const el = chartContainerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const axisW = chart.priceScale("right").width() || 64;
      if (x >= rect.width - axisW) return;

      const ps = chart.priceScale("right");
      if (!ps.options().autoScale) return;

      const plotHeight = Math.max(1, el.clientHeight - 28);
      let startRange = ps.getVisibleRange();
      if (!startRange) {
        const pTop = candleSeries.coordinateToPrice(0);
        const pBot = candleSeries.coordinateToPrice(plotHeight);
        if (pTop !== null && pBot !== null && Number.isFinite(pTop) && Number.isFinite(pBot)) {
          startRange = { from: Math.min(pTop, pBot), to: Math.max(pTop, pBot) };
        }
      }
      if (!startRange) return;
      vertDrag = { startY: e.clientY, startRange, plotHeight, unlocked: false };
    };

    const onPlotPointerMove = (e: PointerEvent) => {
      if (!vertDrag) return;
      const dy = e.clientY - vertDrag.startY;
      if (!vertDrag.unlocked && Math.abs(dy) < 6) return;
      vertDrag.unlocked = true;

      const ps = chart.priceScale("right");
      ps.applyOptions({ autoScale: false });
      const span = Math.max(0.01, vertDrag.startRange.to - vertDrag.startRange.from);
      const deltaPrice = (dy / vertDrag.plotHeight) * span;
      ps.setVisibleRange({
        from: vertDrag.startRange.from + deltaPrice,
        to: vertDrag.startRange.to + deltaPrice,
      });
    };

    const onPlotPointerUp = () => {
      vertDrag = null;
    };

    if (chartContainerEl) {
      chartContainerEl.addEventListener("pointerdown", onPlotPointerDown);
      window.addEventListener("pointermove", onPlotPointerMove);
      window.addEventListener("pointerup", onPlotPointerUp);
      window.addEventListener("pointercancel", onPlotPointerUp);
    }

    // Real-Time Server-Sent Events (SSE) for low-overhead live tick updates
    const INTERNAL_STREAM_URL = "/api/market/stream";
    const FALLBACK_STREAM_URL = "/api/v1/market/xauusd/stream";
    const MAX_RECONNECT_DELAY_MS = 30_000;
    const FALLBACK_PROBE_INTERVAL = 10;

    let eventSource: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectAttempt = 0;
    let useFallback = false;
    let fallbackAttempts = 0;
    let isStreamDisposed = false;

    let rolloverTimer: ReturnType<typeof setTimeout> | null = null;

    const applyTickSample = (tick: { price?: number; timestampUtc?: number }) => {
      try {
        if (
          typeof tick.price !== "number" ||
          !Number.isFinite(tick.price) ||
          !candleSeriesRef.current ||
          currentCandlesRef.current.length === 0 ||
          dataSourceRef.current === "csv-historical"
        ) {
          return;
        }
        const price = tick.price;
        lastPriceRef.current = price;

        const tfSec = getTimeframeSeconds(timeframe);
        const tickTs = tick.timestampUtc || Math.floor(Date.now() / 1000);
        lastTickAtRef.current = tickTs * 1000;
        const currentBucketTime = Math.floor(tickTs / tfSec) * tfSec;
        const lastCandle = currentCandlesRef.current[currentCandlesRef.current.length - 1]!;
        const lastCandleTs = Number(lastCandle.time);

        if (currentBucketTime > lastCandleTs + tfSec) {
          void resyncTailRef.current();
          return;
        }

        let targetCandle: CandleItem;

        if (currentBucketTime > lastCandleTs) {
          targetCandle = {
            time: currentBucketTime as Time,
            open: price,
            high: price,
            low: price,
            close: price,
            volume: 0,
          };
          currentCandlesRef.current.push(targetCandle);
          if (rolloverTimer) clearTimeout(rolloverTimer);
          rolloverTimer = setTimeout(() => {
            if (!isStreamDisposed) void resyncTailRef.current();
          }, 2_500);
        } else {
          targetCandle = {
            time: lastCandle.time,
            open: lastCandle.open,
            high: Math.max(lastCandle.high, price),
            low: Math.min(lastCandle.low, price),
            close: price,
            volume: lastCandle.volume ?? 0,
          };
          lastCandle.high = targetCandle.high;
          lastCandle.low = targetCandle.low;
          lastCandle.close = targetCandle.close;
          lastCandle.volume = targetCandle.volume;
        }

        candleSeriesRef.current.update(targetCandle);
        if (
          indicatorsRef.current.ma ||
          indicatorsRef.current.bb ||
          indicatorsRef.current.rsi
        ) {
          applyIndicators();
        }
        volumeSeriesRef.current?.update({
          time: targetCandle.time,
          value: targetCandle.volume ?? 0,
          color: targetCandle.close >= targetCandle.open ? "rgba(41, 98, 255, 0.35)" : "rgba(242, 54, 69, 0.35)",
        });

        const change = Number((((targetCandle.close - targetCandle.open) / targetCandle.open) * 100).toFixed(2));
        const val = {
          open: targetCandle.open,
          high: targetCandle.high,
          low: targetCandle.low,
          close: targetCandle.close,
          change,
        };
        if (!isCrosshairHoveredRef.current) {
          setHoveredCandle(val);
        }
        onPriceUpdateRef.current?.(val);
        refreshDataAge();
      } catch {
        // Ignore malformed tick
      }
    };

    processIncomingTickRef.current = applyTickSample;

    const handleTick = (event: MessageEvent) => {
      try {
        const tick = JSON.parse(event.data as string) as { price?: number; timestampUtc?: number };
        applyTickSample(tick);
      } catch {
        // Ignore malformed tick
      }
    };

    // Attach identical handlers to every connection attempt (internal + fallback).
    const attachHandlers = (connection: EventSource) => {
      connection.onmessage = handleTick;
      connection.onopen = () => {
        reconnectAttempt = 0;
      };
      connection.onerror = () => {
        // EventSource would auto-reconnect on its own; close it so we own the
        // backoff and can move to the fallback endpoint.
        connection.close();
        if (isStreamDisposed) return;
        scheduleReconnect();
      };
    };

    const scheduleReconnect = () => {
      if (isStreamDisposed) return;
      if (reconnectTimer) clearTimeout(reconnectTimer);

      // First failure -> switch to the fallback endpoint. Afterwards stay on the
      // fallback, probing the internal route every 10th attempt so a recovered
      // route is picked up again.
      if (!useFallback) {
        useFallback = true;
        fallbackAttempts = 0;
      } else {
        fallbackAttempts += 1;
        if (fallbackAttempts >= FALLBACK_PROBE_INTERVAL) {
          useFallback = false;
          fallbackAttempts = 0;
        }
      }

      reconnectAttempt += 1;
      const delay = Math.min(MAX_RECONNECT_DELAY_MS, 1000 * 2 ** Math.min(reconnectAttempt - 1, 5));

      reconnectTimer = setTimeout(() => {
        if (isStreamDisposed) return;
        try {
          eventSource = new EventSource(useFallback ? FALLBACK_STREAM_URL : INTERNAL_STREAM_URL);
          attachHandlers(eventSource);
        } catch {
          scheduleReconnect();
        }
      }, delay);
    };

    const connectSSE = () => {
      try {
        // Connect to internal route first
        eventSource = new EventSource(INTERNAL_STREAM_URL);
        attachHandlers(eventSource);
      } catch {
        // Silent fallback — scheduleReconnect retries the fallback endpoint.
        scheduleReconnect();
      }
    };

    if (!useExternalStreamRef.current) {
      connectSSE();
    }

    return () => {
      processIncomingTickRef.current = () => {};
      if (chartContainerEl) {
        chartContainerEl.removeEventListener("wheel", onUserTouch);
        chartContainerEl.removeEventListener("pointerdown", onUserTouch);
        chartContainerEl.removeEventListener("mousedown", onUserTouch);
        chartContainerEl.removeEventListener("touchstart", onUserTouch);
        chartContainerEl.removeEventListener("pointerdown", onPlotPointerDown);
      }
      window.removeEventListener("wheel", onUserTouch);
      window.removeEventListener("pointerdown", onUserTouch);
      window.removeEventListener("mousedown", onUserTouch);
      window.removeEventListener("touchstart", onUserTouch);
      window.removeEventListener("pointermove", onPlotPointerMove);
      window.removeEventListener("pointerup", onPlotPointerUp);
      window.removeEventListener("pointercancel", onPlotPointerUp);
      if (saveRangeTimer) clearTimeout(saveRangeTimer);
      isStreamDisposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (rolloverTimer) clearTimeout(rolloverTimer);
      eventSource?.close();
      // Plugin marker ikut dibongkar bersama chart.remove().
      markersPluginRef.current = null;
      signalPriceLinesRef.current = [];
      positionPriceLinesRef.current = [];
      candleSeriesRef.current = null;
      volumeSeriesRef.current = null;
      chart.remove();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timeframe]);

  // Teruskan tick SSE tunggal dari page.tsx ke seri candle chart saat useExternalStream aktif.
  useEffect(() => {
    if (useExternalStream && externalTick) {
      processIncomingTickRef.current(externalTick);
    }
  }, [useExternalStream, externalTick]);

  // Fetch initial windowed candles when timeframe changes
  useEffect(() => {
    let isCancelled = false;
    isReadyRef.current = false;
    hasMoreHistoryRef.current = true;
    setIsLoading(true);
    timeframeRef.current = timeframe;

    const resyncTail = async () => {
      if (
        isCancelled ||
        tailResyncPendingRef.current ||
        Date.now() - lastTailResyncAtRef.current < 4_000
      ) {
        return;
      }
      if (dataSourceRef.current === "csv-historical") return;
      tailResyncPendingRef.current = true;
      lastTailResyncAtRef.current = Date.now();
      try {
        const res = await fetch(`/api/market/xauusd-candles?tf=${timeframe}&limit=24`, {
          cache: "no-store",
          signal: AbortSignal.timeout(10_000),
        }).catch(() => null);
        if (isCancelled || !res || !res.ok || !candleSeriesRef.current) return;
        const json = await res.json();
        const freshList = (json.data || []) as Array<{
          timestampUtc: number;
          open: number;
          high: number;
          low: number;
          close: number;
          volume?: number;
        }>;
        if (freshList.length === 0) return;

        const prevRange = chartRef.current?.timeScale().getVisibleLogicalRange() ?? null;
        const tfSec = getTimeframeSeconds(timeframe);
        const sanitizedFresh = sanitizeChartCandles(
          freshList.map((c) => ({
            time: c.timestampUtc as Time,
            open: c.open,
            high: c.high,
            low: c.low,
            close: c.close,
            volume: c.volume,
          })),
          tfSec
        );
        const mapByTs = new Map<number, CandleItem>();
        for (const bar of currentCandlesRef.current) {
          mapByTs.set(Number(bar.time), bar);
        }
        let added = 0;
        for (const c of sanitizedFresh) {
          const ts = Number(c.time);
          if (!mapByTs.has(ts)) added++;
          mapByTs.set(ts, c);
        }
        const merged = sanitizeChartCandles(Array.from(mapByTs.values()), tfSec);
        currentCandlesRef.current = merged;
        candleSeriesRef.current.setData(merged);
        syncVolumePane(merged);
        applyIndicators();
        applyMarkers(merged);
        if (prevRange) {
          chartRef.current?.timeScale().setVisibleLogicalRange({
            from: prevRange.from,
            to: prevRange.to + added,
          });
        }
        refreshDataAge();
      } catch {
        // Coba lagi di rollover/siklus berikutnya
      } finally {
        tailResyncPendingRef.current = false;
      }
    };
    resyncTailRef.current = resyncTail;

    async function loadInitialWindow() {
      try {
        let candles: CandleItem[] = [];
        dataSourceRef.current = "unknown";
        setDataSource("unknown");

        // 1. Candle dari apps/api: DB (Deriv) + live Deriv tail sync (retry 1x bila timeout).
        let res = await fetch(`/api/market/xauusd-candles?tf=${timeframe}&limit=250`, {
          cache: "no-store",
          signal: AbortSignal.timeout(12000),
        }).catch(() => null);
        if (!res || !res.ok) {
          await new Promise((r) => setTimeout(r, 500));
          res = await fetch(`/api/market/xauusd-candles?tf=${timeframe}&limit=250`, {
            cache: "no-store",
            signal: AbortSignal.timeout(12000),
          }).catch(() => null);
        }
        // 2. Fallback candle-cache hanya jika API utama tidak tersedia setelah retry.
        if (!res || !res.ok) {
          res = await fetch(`/api/market/candles?tf=${timeframe}&limit=250`, {
            cache: "no-store",
            signal: AbortSignal.timeout(8000),
          }).catch(() => null);
        }

        if (res && res.ok) {
          const json = await res.json();
          const tfSec = getTimeframeSeconds(timeframe);
          candles = sanitizeChartCandles(
            (json.data || []).map((c: any) => ({
              time: c.timestampUtc as Time,
              open: c.open,
              high: c.high,
              low: c.low,
              close: c.close,
              volume: c.volume,
            })),
            tfSec
          );

          // Satu kosakata provenance: kedua route melaporkan langsung
          // deriv-cfd / csv-historical / simulated — tidak ada lagi
          // terjemahan kosakata lama (real/estimated) di sini.
          const reportedSource = json.source as ChartDataSource;
          if (
            reportedSource === "deriv-cfd" ||
            reportedSource === "csv-historical" ||
            reportedSource === "simulated"
          ) {
            dataSourceRef.current = reportedSource;
            setDataSource(reportedSource);
          } else if (json.isSimulated === true) {
            dataSourceRef.current = "simulated";
            setDataSource("simulated");
          }
        }

        if (isCancelled || !candleSeriesRef.current || !volumeSeriesRef.current) return;

        if (candles.length === 0) {
          // Kontrak unavailable: tidak ada generator acak lagi. Chart kosong
          // + pesan jujur; sumber tetap dilaporkan apa adanya.
          setNoData(true);
          return;
        }

        setNoData(false);
        if (candles.length > 0) {
          currentCandlesRef.current = candles;
          candleSeriesRef.current.setData(candles);

          const volumeData = candles.map((c) => ({
            time: c.time,
            value: c.volume ?? 0,
            color: c.close >= c.open ? "rgba(41, 98, 255, 0.35)" : "rgba(242, 54, 69, 0.35)",
          }));
          volumeSeriesRef.current.setData(volumeData);
          syncVolumePane(candles);
          applyIndicators();

          // Penanda rilis berita ekonomi berdampak tinggi (CPI, NFP, FOMC, PCE) di bawah candle
          try {
            let calJson: any = null;
            const calRes = await fetch("/api/market/calendar?days=90", {
              cache: "no-store",
            }).catch(() => null);
            if (calRes && calRes.ok) {
              calJson = await calRes.json().catch(() => null);
            }
            if (!calJson || calJson.status !== "ok" || !Array.isArray(calJson.events) || calJson.events.length === 0) {
              const fallbackRes = await fetch("/api/v1/calendar/upcoming", {
                cache: "no-store",
              }).catch(() => null);
              if (fallbackRes && fallbackRes.ok) {
                calJson = await fallbackRes.json().catch(() => null);
              }
            }

            if (!isCancelled && calJson && Array.isArray(calJson.events)) {
              calendarEventsRef.current = calJson.events as CalendarMarkerEvent[];
              applyMarkers(candles);
            }
          } catch {
            // Quiet calendar marker failure
          }

          const latest = candles[candles.length - 1];
          if (latest) {
            const change = Number((((latest.close - latest.open) / latest.open) * 100).toFixed(2));
            const val = {
              open: latest.open,
              high: latest.high,
              low: latest.low,
              close: latest.close,
              change,
            };
            setHoveredCandle(val);
            onPriceUpdateRef.current?.(val);
          }
          refreshDataAge();

          // Restore view tersimpan: clamp + preservasi span dikerjakan module
          // chart-viewport (maxTo = candleCount-1+rightOffset, satu sumber
          // config — saved-view tidak reintroduce gep margin kanan).
          let restored = false;
          try {
            const savedRangeStr = localStorage.getItem(`xau_chart_range_${timeframe}`);
            if (savedRangeStr) {
              const range = restoreRange(JSON.parse(savedRangeStr), candles.length);
              if (range) {
                // rAF: tunggu koordinat layout series settle pasca setData().
                requestAnimationFrame(() => {
                  chartRef.current?.timeScale().setVisibleLogicalRange(range);
                });
                restored = true;
              }
            }
          } catch {}

          if (!restored) {
            // View default nyaman: candle terbaca, margin kanan 3 bar (config).
            chartRef.current?.timeScale().applyOptions({
              barSpacing: VIEWPORT_CONFIG.barSpacing,
              rightOffset: VIEWPORT_CONFIG.rightOffset,
            });
            chartRef.current?.timeScale().scrollToRealTime();
          }
        }

        lastPriceRef.current = candles[candles.length - 1]?.close ?? lastPriceRef.current;
      } catch {
        // Handle error gracefully
      } finally {
        if (!isCancelled) {
          setIsLoading(false);
          setTimeout(() => {
            if (!isCancelled) {
              isReadyRef.current = true;
            }
          }, VIEWPORT_CONFIG.readyDelayMs);
        }
      }
    }

    loadInitialWindow();

    return () => {
      isCancelled = true;
      isReadyRef.current = false;
      userHasInteractedRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timeframe]);

  // --- Indikator ------------------------------------------------------------
  // Pemetaan IndicatorPoint -> data series (null sebelum periode terpenuhi
  // dibuang: chart v5 menggambar gap whitespace hanya untuk data yang hilang
  // di tengah, null awal = tidak digambar).
  // Umur data = now - timestamp data paling baru (candle terakhir ATAU tick
  // Deriv terakhir, mana yang lebih segar). Di TF 4h candle terakhir boleh
  // masih terbuka (berusia <4h) selama tick Deriv masuk — data tetap fresh.
  const refreshDataAge = () => {
    const lastCandleTs = currentCandlesRef.current[currentCandlesRef.current.length - 1]?.time;
    const newestMs = Math.max(
      lastCandleTs ? (lastCandleTs as number) * 1000 : 0,
      lastTickAtRef.current
    );
    if (!newestMs) {
      setDataAgeInfo((prev) => (prev === null ? prev : null));
      return;
    }
    const nextAge = dataAge(new Date(newestMs).toISOString(), Date.now());
    setDataAgeInfo((prev) =>
      prev && prev.tone === nextAge.tone && prev.label === nextAge.label ? prev : nextAge
    );
  };

  function toSeriesData(candles: CandleItem[], points: IndicatorPoint[]) {
    return candles
      .map((c, i) => ({ time: c.time, value: points[i]?.value ?? null }))
      .filter((p): p is { time: Time; value: number } => p.value !== null);
  }

  /**
   * (Re)hitung + terapkan hanya indikator yang sedang aktif dari currentCandlesRef.
   */
  function applyIndicators() {
    const active = indicatorsRef.current;
    const candles = currentCandlesRef.current;
    const chart = chartRef.current;
    const hasAnyActive = active.ma || active.bb || active.rsi;
    const closes = hasAnyActive && candles.length > 0 ? candles.map((c) => c.close) : [];

    const maPts = active.ma && closes.length > 0 ? sma(closes, 20) : undefined;
    const bb = active.bb && closes.length > 0 ? bollinger(closes, 20, 2) : null;
    const rsiPts = active.rsi && closes.length > 0 ? rsi(closes, 14) : undefined;

    maSeriesRef.current?.applyOptions({ visible: active.ma });
    if (active.ma && maPts) {
      maSeriesRef.current?.setData(toSeriesData(candles, maPts));
    }

    for (const [ref, points] of [
      [bbUpperRef, bb?.upper],
      [bbMiddleRef, bb?.middle],
      [bbLowerRef, bb?.lower],
    ] as const) {
      ref.current?.applyOptions({ visible: active.bb });
      if (active.bb && points) {
        ref.current?.setData(toSeriesData(candles, points));
      }
    }

    if (chart) {
      if (active.rsi) {
        if (!rsiSeriesRef.current) {
          const rsiSeries = chart.addSeries(
            LineSeries,
            {
              color: INDICATORS.rsi.color,
              lineWidth: 1,
              priceLineVisible: false,
              lastValueVisible: false,
              crosshairMarkerVisible: false,
              priceFormat: { type: "price", precision: 1, minMove: 0.1 },
            },
            1
          );
          rsiSeries.createPriceLine({
            price: 70,
            color: "rgba(242, 54, 69, 0.4)",
            lineWidth: 1,
            lineStyle: LineStyle.Dashed,
            axisLabelVisible: false,
            title: "",
          });
          rsiSeries.createPriceLine({
            price: 30,
            color: "rgba(41, 98, 255, 0.4)",
            lineWidth: 1,
            lineStyle: LineStyle.Dashed,
            axisLabelVisible: false,
            title: "",
          });
          rsiSeries.priceScale().applyOptions({
            scaleMargins: { top: 0.08, bottom: 0.08 },
            autoScale: true,
          });
          rsiSeriesRef.current = rsiSeries;
        }
        rsiSeriesRef.current.applyOptions({ visible: true });
        rsiSeriesRef.current.setData(rsiPts ? toSeriesData(candles, rsiPts) : []);
        const rsiPane = chart.panes()[1];
        if (rsiPane) rsiPane.setHeight(110);
      } else {
        if (rsiSeriesRef.current) {
          try {
            chart.removeSeries(rsiSeriesRef.current);
          } catch {}
          rsiSeriesRef.current = null;
        }
        if (chart.panes().length > 1) {
          try {
            chart.removePane(1);
          } catch {}
        }
      }
    }

    // Legend: nilai terakhir tiap indikator aktif (undefined = periode belum terpenuhi).
    const last = (points: IndicatorPoint[] | undefined): number | undefined => {
      for (let i = (points?.length ?? 0) - 1; i >= 0; i--) {
        const v = points![i]!.value;
        if (v !== null) return v;
      }
      return undefined;
    };
    const nextMa = active.ma ? last(maPts) : undefined;
    const nextBb = active.bb ? last(bb?.middle) : undefined;
    const nextRsi = active.rsi ? last(rsiPts) : undefined;
    setIndicatorLegend((prev) =>
      prev.ma === nextMa && prev.bb === nextBb && prev.rsi === nextRsi
        ? prev
        : { ma: nextMa, bb: nextBb, rsi: nextRsi }
    );
  }

  useEffect(() => {
    applyIndicators();
    syncVolumePane(currentCandlesRef.current);
    applyMarkers(currentCandlesRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [indicators, viewSettings]);

  // Sinkronkan palet Lightweight Charts ketika user mengganti tema UI.
  useEffect(() => {
    const palette = getChartThemePalette(theme);
    chartRef.current?.applyOptions({
      layout: {
        background: { type: ColorType.Solid, color: palette.background },
        textColor: palette.textColor,
      },
      grid: {
        vertLines: { color: palette.gridColor },
        horzLines: { color: palette.gridColor },
      },
      crosshair: {
        vertLine: { labelBackgroundColor: palette.crosshairBg },
        horzLine: { labelBackgroundColor: palette.downColor },
      },
      rightPriceScale: { borderColor: palette.borderColor },
      timeScale: { borderColor: palette.borderColor },
    });
    candleSeriesRef.current?.applyOptions({
      upColor: palette.upColor,
      downColor: palette.downColor,
      borderUpColor: palette.upColor,
      borderDownColor: palette.downColor,
      wickUpColor: palette.upColor,
      wickDownColor: palette.downColor,
    });
  }, [theme]);

  // Gambar garis horizontal TP / SL / Entry ketika Hermes Signals aktif (jika belum ada posisi open).
  useEffect(() => {
    const series = candleSeriesRef.current;
    if (!series) return;

    for (const line of signalPriceLinesRef.current) {
      try {
        series.removePriceLine(line);
      } catch {}
    }
    signalPriceLinesRef.current = [];

    if (!signalLevels || openPositions.length > 0) return;
    const palette = getChartThemePalette(theme);

    if (typeof signalLevels.takeProfit === "number" && Number.isFinite(signalLevels.takeProfit)) {
      signalPriceLinesRef.current.push(
        series.createPriceLine({
          price: signalLevels.takeProfit,
          color: palette.upColor,
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          axisLabelColor: palette.bullBg,
          axisLabelTextColor: palette.upColor,
          title: "TP",
        })
      );
    }
    if (typeof signalLevels.stopLoss === "number" && Number.isFinite(signalLevels.stopLoss)) {
      signalPriceLinesRef.current.push(
        series.createPriceLine({
          price: signalLevels.stopLoss,
          color: palette.downColor,
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          axisLabelColor: palette.bearBg,
          axisLabelTextColor: palette.downColor,
          title: "SL",
        })
      );
    }
  }, [signalLevels, openPositions.length, theme, timeframe]);

  // Gambar garis posisi aktif (Entry, TP, SL) & marker entry sesuai desain OpenPencil Page 1.
  useEffect(() => {
    const series = candleSeriesRef.current;
    if (!series) return;

    for (const line of positionPriceLinesRef.current) {
      try {
        series.removePriceLine(line);
      } catch {}
    }
    positionPriceLinesRef.current = [];

    applyMarkers(currentCandlesRef.current);

    if (openPositions.length === 0) return;
    const palette = getChartThemePalette(theme);

    for (const pos of openPositions) {
      positionPriceLinesRef.current.push(
        series.createPriceLine({
          price: pos.entryPrice,
          color: palette.entryLineColor,
          lineWidth: 1,
          lineStyle: LineStyle.Solid,
          axisLabelVisible: true,
          axisLabelColor: palette.elevatedBg,
          axisLabelTextColor: palette.inkPrimary,
          title: "",
        })
      );
      if (typeof pos.takeProfitPrice === "number" && Number.isFinite(pos.takeProfitPrice)) {
        positionPriceLinesRef.current.push(
          series.createPriceLine({
            price: pos.takeProfitPrice,
            color: palette.upColor,
            lineWidth: 1,
            lineStyle: LineStyle.Dashed,
            axisLabelVisible: true,
            axisLabelColor: palette.bullBg,
            axisLabelTextColor: palette.upColor,
            title: "",
          })
        );
      }
      if (typeof pos.stopLossPrice === "number" && Number.isFinite(pos.stopLossPrice)) {
        positionPriceLinesRef.current.push(
          series.createPriceLine({
            price: pos.stopLossPrice,
            color: palette.downColor,
            lineWidth: 1,
            lineStyle: LineStyle.Dashed,
            axisLabelVisible: true,
            axisLabelColor: palette.bearBg,
            axisLabelTextColor: palette.downColor,
            title: "",
          })
        );
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openPositions, theme, timeframe]);

  const srcText = sourceLabel(dataSource);

  return (
    <div className="relative w-full h-full flex bg-ui-canvas overflow-hidden select-none">
      {/* Toolbar vertikal sisi kiri — khusus alat zoom & gambar dengan ikon seragam. */}
      <aside className="w-10 border-r border-ui-border-subtle bg-ui-surface flex flex-col items-center py-2.5 gap-1.5 z-20 shrink-0 select-none">
        <button
          type="button"
          onClick={() => {
            chartRef.current?.priceScale("right").applyOptions({ autoScale: true });
            chartRef.current?.timeScale().fitContent();
          }}
          title="Sesuaikan rentang chart & auto-scale harga"
          className="w-7 h-7 flex items-center justify-center rounded-md text-ui-ink-secondary hover:text-ui-ink hover:bg-ui-hover transition-colors"
        >
          <ZoomIn className="w-4 h-4" strokeWidth={1.6} />
        </button>
        <div className="w-5 border-t border-ui-border my-0.5" />
        {([
          ["trendline", TrendingUp, "Trendline — klik 2 titik"],
          ["hline", Minus, "Garis horizontal — klik 1 titik"],
          ["measure", Ruler, "Ukur jarak harga — klik 2 titik"],
        ] as [DrawingTool, React.ComponentType<{ className?: string; strokeWidth?: number }>, string][]).map(
          ([t, Icon, title]) => (
            <button
              key={t}
              type="button"
              onClick={() => pickTool(t)}
              title={`${title} (Esc = batal)`}
              className={`w-7 h-7 flex items-center justify-center rounded-md transition-colors ${
                drawingTool === t
                  ? "text-ui-accent-ink bg-ui-accent-bg"
                  : "text-ui-ink-secondary hover:text-ui-ink hover:bg-ui-hover"
              }`}
            >
              <Icon className="w-4 h-4" strokeWidth={1.6} />
            </button>
          )
        )}
        {drawings.length > 0 && (
          <>
            <div className="w-5 border-t border-ui-border my-0.5" />
            <button
              type="button"
              onClick={() => changeDrawings(drawings.slice(0, -1))}
              title="Urungkan gambar terakhir"
              className="w-7 h-7 flex items-center justify-center rounded-md text-ui-ink-secondary hover:text-ui-ink hover:bg-ui-hover transition-colors"
            >
              <Undo2 className="w-4 h-4" strokeWidth={1.6} />
            </button>
            <button
              type="button"
              onClick={() => changeDrawings([])}
              title="Hapus semua gambar"
              className="w-7 h-7 flex items-center justify-center rounded-md text-ui-ink-secondary hover:text-ui-ink hover:bg-ui-hover transition-colors"
            >
              <Trash2 className="w-4 h-4" strokeWidth={1.6} />
            </button>
          </>
        )}
      </aside>

      {/* Area kanvas chart */}
      <div className="relative flex-1 h-full min-w-0 min-h-0 flex flex-col">
        {/* Overlay informasi ringkas: pasangan, OHLC aktif, indikator aktif, & level TP/SL */}
        <div className="absolute top-2.5 left-3.5 right-3.5 z-10 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] text-ui-ink-secondary pointer-events-none select-none font-mono tabular-nums">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0">
            <span className="font-semibold text-ui-ink font-sans">
              XAU/USD <span className="text-ui-ink-secondary font-mono font-normal">{timeframe}</span>
            </span>
            {srcText && (
              <span title={sourceTitle(dataSource)} className="pointer-events-auto hidden md:inline text-ui-ink-muted">
                {srcText}
              </span>
            )}
            {hoveredCandle ? (
              <div className="flex items-center gap-2.5">
                <span className="hidden sm:inline">
                  O <span className="text-ui-ink">{hoveredCandle.open.toFixed(2)}</span>
                </span>
                <span className="hidden sm:inline">
                  H <span className="text-ui-ink">{hoveredCandle.high.toFixed(2)}</span>
                </span>
                <span className="hidden sm:inline">
                  L <span className="text-ui-ink">{hoveredCandle.low.toFixed(2)}</span>
                </span>
                <span>
                  C{" "}
                  <span className={hoveredCandle.close >= hoveredCandle.open ? "text-ui-bull" : "text-ui-bear"}>
                    {hoveredCandle.close.toFixed(2)}
                  </span>
                </span>
                <span className={hoveredCandle.change >= 0 ? "text-ui-bull" : "text-ui-bear"}>
                  {hoveredCandle.change >= 0 ? `+${hoveredCandle.change}%` : `${hoveredCandle.change}%`}
                </span>
              </div>
            ) : null}
            {(Object.keys(indicatorLegend) as IndicatorKey[]).length > 0 && (
              <div className="flex items-center gap-2.5">
                {(Object.entries(indicatorLegend) as [IndicatorKey, number | undefined][]).map(
                  ([key, value]) =>
                    value !== undefined &&
                    value !== null && (
                      <span key={key} className="hidden sm:inline" style={{ color: INDICATORS[key].color }}>
                        {INDICATORS[key].label.split(" ")[0]}{" "}
                        <span>{key === "rsi" ? value.toFixed(1) : value.toFixed(2)}</span>
                      </span>
                    )
                )}
              </div>
            )}
            {markerCount > 0 && (
              <span
                title="Penanda rilis makro (CPI, NFP, FOMC, PCE) tampil di bawah candle."
                className="pointer-events-auto hidden lg:inline text-ui-ink-muted"
              >
                {markerCount} rilis makro
              </span>
            )}
            {dataAgeInfo && dataAgeInfo.tone !== "fresh" && dataAgeInfo.tone !== "unknown" && (
              <span
                title={`Data terakhir ${dataAgeInfo.hours?.toFixed(1)} jam lalu.`}
                className={`pointer-events-auto rounded px-1.5 py-0.5 text-[10px] ${
                  dataAgeInfo.tone === "warn"
                    ? "bg-ui-warn-bg border border-ui-warn-border text-ui-warn"
                    : "bg-ui-bear-bg border border-ui-bear-border text-ui-bear"
                }`}
              >
                Data {dataAgeInfo.label} lalu
              </span>
            )}
            {timeframe === "30m" && dataSource === "csv-historical" && (
              <span
                title="Timeframe 30m diturunkan dari candle H1 (estimasi)."
                className="pointer-events-auto rounded bg-ui-warn-bg border border-ui-warn-border text-ui-warn px-1.5 py-0.5 text-[10px]"
              >
                Estimasi H1
              </span>
            )}
          </div>

          {openPositions.length > 0 ? (
            <div className="pointer-events-auto inline-flex items-center gap-1.5 text-[10px] font-mono tabular-nums bg-ui-elevated px-2 py-0.5 rounded-[4px] border border-ui-border-subtle text-ui-ink">
              {(() => {
                const pos = openPositions[0]!;
                const spot = externalTick?.price ?? lastPriceRef.current ?? hoveredCandle?.close ?? null;
                const floating = computeFloatingPositionMetrics(pos, spot);
                return (
                  <>
                    <span
                      className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                        pos.side === "BUY" ? "bg-ui-bull" : "bg-ui-bear"
                      }`}
                    />
                    <span className="whitespace-nowrap">
                      {pos.side === "BUY" ? "LONG" : "SHORT"} ${pos.stakeUsd}
                      {floating.pipsDelta !== null
                        ? ` · ${floating.pipsDelta >= 0 ? "+" : ""}${floating.pipsDelta.toFixed(1)}p`
                        : ` · x${pos.multiplier}`}
                      {pos.riskReward !== null ? ` · R:R 1:${pos.riskReward.toFixed(2)}` : ""}
                    </span>
                    {openPositions.length > 1 && (
                      <span className="text-ui-ink-muted">+{openPositions.length - 1}</span>
                    )}
                  </>
                );
              })()}
            </div>
          ) : (
            signalLevels &&
            (signalLevels.takeProfit != null || signalLevels.stopLoss != null) && (
              <div className="hidden sm:flex items-center gap-2.5 text-[11px] font-mono tabular-nums bg-ui-canvas/80 px-2 py-0.5 rounded border border-ui-border-subtle">
                {typeof signalLevels.takeProfit === "number" && (
                  <span className="text-ui-bull">TP ${signalLevels.takeProfit.toFixed(2)}</span>
                )}
                {typeof signalLevels.stopLoss === "number" && (
                  <span className="text-ui-bear">SL ${signalLevels.stopLoss.toFixed(2)}</span>
                )}
              </div>
            )
          )}
        </div>

        {/* Loading state indicator */}
        {isLoading && (
          <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-1.5 bg-ui-canvas/85 text-ui-ink-secondary text-xs">
            <span>Memuat grafik XAU/USD...</span>
          </div>
        )}

        {/* State jujur tanpa data */}
        {noData && !isLoading && (
          <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-1.5 text-center px-4">
            <span className="text-xs font-medium text-ui-ink">Data belum tersedia untuk timeframe ini</span>
            <span className="text-xs text-ui-ink-secondary max-w-xs">
              Sumber harga kosong. Coba timeframe lain atau tunggu sinkronisasi worker selesai.
            </span>
          </div>
        )}

        {/* Canvas DOM container: min-h-0 + overflow-hidden supaya flex bisa
            menyusut & autoSize mengikuti halus saat viewport/dock/sidebar digeser. */}
        <div ref={chartContainerRef} className="relative w-full flex-1 min-h-0 overflow-hidden">
          <ChartDrawings
            containerRef={chartContainerRef}
            chartRef={chartRef}
            candleRef={candleSeriesRef}
            tool={drawingTool}
            onToolDone={() => setDrawingTool(null)}
            drawings={drawings}
            onChangeDrawings={changeDrawings}
          />
          <ChartPositionOverlay
            containerRef={chartContainerRef}
            chartRef={chartRef}
            candleRef={candleSeriesRef}
            timeframeSeconds={getTimeframeSeconds(timeframe)}
            positions={openPositions}
            liveSpot={externalTick?.price ?? lastPriceRef.current ?? hoveredCandle?.close ?? null}
            onClosePosition={onClosePosition}
            closingTradeId={closingTradeId}
          />
        </div>
      </div>
    </div>
  );
}

export default MarketChart;
