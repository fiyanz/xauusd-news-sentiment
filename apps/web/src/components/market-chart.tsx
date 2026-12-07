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
  ISeriesMarkersPluginApi,
  Time,
  LineStyle,
} from "lightweight-charts";
import { ZoomIn, TrendingUp, Minus, Ruler, Undo2, Trash2 } from "lucide-react";
import ChartDrawings from "./chart-drawings";
import type { Drawing, DrawingTool } from "../lib/drawing";
import {
  buildChartMarkers,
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

interface PredictionSnapshot {
  status: string;
  signal: string | null;
  confidence_pct: number | null;
  predicted_return_pct: number | null;
  predicted_target_price: number | null;
  predicted_pips_delta: string | null;
  sentiment_label: string | null;
  bucket_time_utc: string | null;
  timestamp_utc: string | null;
}

function signalTone(signal: string | null): "bullish" | "bearish" | "neutral" {
  const value = (signal ?? "").toUpperCase();
  if (value.includes("BULL") || value.includes("BUY") || value.includes("NAIK")) return "bullish";
  if (value.includes("BEAR") || value.includes("SELL") || value.includes("TURUN")) return "bearish";
  return "neutral";
}

const SIGNAL_COLOR: Record<"bullish" | "bearish" | "neutral", string> = {
  bullish: "#3B82F6",
  bearish: "#E5484D",
  neutral: "#E5A93B",
};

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
  onPriceUpdate?: (price: { open: number; high: number; low: number; close: number; change: number }) => void;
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
  onPriceUpdate,
}: MarketChartProps) {
  const chartContainerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volumeSeriesRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const targetLineRef = useRef<ISeriesApi<"Line"> | null>(null);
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
  const predictionRef = useRef<PredictionSnapshot | null>(null);
  const calendarEventsRef = useRef<CalendarMarkerEvent[]>([]);
  const [markerCount, setMarkerCount] = useState(0);

  function applyMarkers(candles: CandleItem[]) {
    if (!viewSettingsRef.current.showMacroMarkers) {
      markersPluginRef.current?.setMarkers([]);
      setMarkerCount(0);
      return;
    }
    const built = buildChartMarkers(
      candles,
      calendarEventsRef.current,
      getTimeframeSeconds(timeframeRef.current)
    );
    markersPluginRef.current?.setMarkers(built.markers);
    setMarkerCount(built.calendarCount);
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

  // Initialize Lightweight Charts canvas with institutional dark theme
  useEffect(() => {
    if (!chartContainerRef.current) return;

    const chart = createChart(chartContainerRef.current, {
      layout: {
        background: { type: ColorType.Solid, color: "#0B0E13" },
        textColor: "#8A94A6",
      },
      grid: {
        vertLines: { color: "#131822" },
        horzLines: { color: "#131822" },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: {
          color: "rgba(138, 148, 166, 0.3)",
          width: 1,
          style: 3,
          labelBackgroundColor: "#191F2C",
        },
        horzLine: {
          color: "rgba(138, 148, 166, 0.3)",
          width: 1,
          style: 3,
          labelBackgroundColor: "#E5484D",
        },
      },
      rightPriceScale: {
        borderColor: "#1E2533",
        scaleMargins: VIEWPORT_CONFIG.priceScaleMargins,
      },
      timeScale: {
        borderColor: "#1E2533",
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

    // Candlestick Theme: Blue Bullish, Muted Crimson Bearish
    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: "#3B82F6",
      downColor: "#E5484D",
      borderVisible: true,
      borderUpColor: "#3B82F6",
      borderDownColor: "#E5484D",
      wickUpColor: "#3B82F6",
      wickDownColor: "#E5484D",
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

    // Garis target prediksi (horizontal); di-update saat prediksi/candle berubah.
    // autoscaleInfoProvider null: garis target TIDAK ikut menarik skala harga,
    // supaya candle tidak gepeng saat target jauh dari harga berjalan.
    const targetLine = chart.addSeries(LineSeries, {
      color: SIGNAL_COLOR.neutral,
      lineStyle: LineStyle.Dashed,
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
      autoscaleInfoProvider: () => null,
    });
    targetLineRef.current = targetLine;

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
        return;
      }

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
            olderCandles = (json.data || []).map((c: any) => ({
              time: c.timestampUtc as Time,
              open: c.open,
              high: c.high,
              low: c.low,
              close: c.close,
              volume: c.volume,
            }));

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
                const merged = [...freshOlder, ...currentCandlesRef.current].sort(
                  (a, b) => (a.time as number) - (b.time as number)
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

    // ResizeObserver ensures instant responsive adjustment without jank.
    // Container flex-1 + min-h-0 di semua ancestor membuat ukuran container
    // benar-benar menyusut/membesar mengikuti layout; chart mengikuti via resize().
    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.round(entry.contentRect.width);
        const h = Math.round(entry.contentRect.height);
        if (w > 0 && h > 0 && chartRef.current) {
          chartRef.current.resize(w, h);
        }
      }
    });

    if (chartContainerRef.current) {
      resizeObserver.observe(chartContainerRef.current);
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
        applyTargetLine(predictionRef.current);
        applyIndicators();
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
        setHoveredCandle(val);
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
      }
      window.removeEventListener("wheel", onUserTouch);
      window.removeEventListener("pointerdown", onUserTouch);
      window.removeEventListener("mousedown", onUserTouch);
      window.removeEventListener("touchstart", onUserTouch);
      if (saveRangeTimer) clearTimeout(saveRangeTimer);
      resizeObserver.disconnect();
      isStreamDisposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (rolloverTimer) clearTimeout(rolloverTimer);
      eventSource?.close();
      // Plugin marker ikut dibongkar bersama chart.remove().
      markersPluginRef.current = null;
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

    const loadPrediction = async () => {
      try {
        let res = await fetch("/api/market/macro-sentiment", {
          cache: "no-store",
          signal: AbortSignal.timeout(8000),
        }).catch(() => null);

        if (!res || !res.ok) {
          res = await fetch("/api/v1/analytics/macro-sentiment/latest", {
            cache: "no-store",
            signal: AbortSignal.timeout(8000),
          }).catch(() => null);
        }

        if (res && res.ok) {
          const json = await res.json();
          const snapshot: PredictionSnapshot = {
            status: json.status ?? "unavailable",
            signal: json.signal ?? null,
            confidence_pct: json.confidence_pct ?? null,
            predicted_return_pct:
              typeof json.predicted_return_pct === "number" ? json.predicted_return_pct : null,
            predicted_target_price: json.predicted_target_price ?? null,
            predicted_pips_delta: json.predicted_pips_delta ?? null,
            sentiment_label: json.sentiment_label ?? null,
            bucket_time_utc: json.bucket_time_utc ?? null,
            timestamp_utc: json.timestamp_utc ?? null,
          };
          predictionRef.current = snapshot;
          applyTargetLine(snapshot);
        }
      } catch {
        // Prediksi opsional: chart tetap jalan tanpa garis target.
      }
    };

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
        const mapByTs = new Map<number, CandleItem>();
        for (const bar of currentCandlesRef.current) {
          mapByTs.set(Number(bar.time), bar);
        }
        let added = 0;
        for (const c of freshList) {
          if (!mapByTs.has(c.timestampUtc)) added++;
          mapByTs.set(c.timestampUtc, {
            time: c.timestampUtc as Time,
            open: c.open,
            high: c.high,
            low: c.low,
            close: c.close,
            volume: c.volume,
          });
        }
        const merged = Array.from(mapByTs.values()).sort(
          (a, b) => (a.time as number) - (b.time as number)
        );
        currentCandlesRef.current = merged;
        candleSeriesRef.current.setData(merged);
        syncVolumePane(merged);
        applyIndicators();
        applyTargetLine(predictionRef.current);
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
          candles = (json.data || []).map((c: any) => ({
            time: c.timestampUtc as Time,
            open: c.open,
            high: c.high,
            low: c.low,
            close: c.close,
            volume: c.volume,
          }));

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
          applyTargetLine(predictionRef.current);

          // Penanda rilis berita ekonomi berdampak tinggi (CPI, NFP, FOMC, PCE) di bawah candle
          try {
            let calRes = await fetch("/api/market/calendar?days=90", {
              cache: "no-store",
            }).catch(() => null);
            if (!calRes || !calRes.ok) {
              calRes = await fetch("/api/v1/calendar/upcoming").catch(() => null);
            }

            if (!isCancelled && calRes && calRes.ok) {
              const calJson = await calRes.json();
              calendarEventsRef.current = Array.isArray(calJson.events)
                ? (calJson.events as CalendarMarkerEvent[])
                : [];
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
        loadPrediction();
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

    // Poll berkala agar prediksi 4H otomatis (NewsWatcher) langsung memperbarui
    // garis target dan badge sinyal di chart tanpa perlu reload halaman.
    const pollTimer = setInterval(() => {
      if (!isCancelled) loadPrediction();
    }, 60_000);

    return () => {
      isCancelled = true;
      clearInterval(pollTimer);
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
      setDataAgeInfo(null);
      return;
    }
    setDataAgeInfo(dataAge(new Date(newestMs).toISOString(), Date.now()));
  };

  function toSeriesData(candles: CandleItem[], points: IndicatorPoint[]) {
    return candles
      .map((c, i) => ({ time: c.time, value: points[i]?.value ?? null }))
      .filter((p): p is { time: Time; value: number } => p.value !== null);
  }

  /**
   * (Re)hitung + terapkan semua indikator dari currentCandlesRef. Dipanggil
   * setelah setData awal, prepend history, dan tick SSE — satu pintu.
   */
  function applyIndicators() {
    const active = indicatorsRef.current;
    const candles = currentCandlesRef.current;
    const chart = chartRef.current;
    const closes = candles.map((c) => c.close);

    const maPts = candles.length > 0 ? sma(closes, 20) : [];
    const bb = candles.length > 0 ? bollinger(closes, 20, 2) : null;
    const rsiPts = candles.length > 0 ? rsi(closes, 14) : [];
    const maData = toSeriesData(candles, maPts);
    const rsiData = toSeriesData(candles, rsiPts);

    maSeriesRef.current?.applyOptions({ visible: active.ma });
    maSeriesRef.current?.setData(maData);
    for (const [ref, points] of [
      [bbUpperRef, bb?.upper],
      [bbMiddleRef, bb?.middle],
      [bbLowerRef, bb?.lower],
    ] as const) {
      ref.current?.applyOptions({ visible: active.bb });
      ref.current?.setData(points ? toSeriesData(candles, points) : []);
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
        rsiSeriesRef.current.setData(rsiData);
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
    setIndicatorLegend({
      ma: active.ma ? last(maPts) : undefined,
      bb: active.bb ? last(bb?.middle) : undefined,
      rsi: active.rsi ? last(rsiPts) : undefined,
    });
  }

  useEffect(() => {
    applyIndicators();
    syncVolumePane(currentCandlesRef.current);
    applyMarkers(currentCandlesRef.current);
    applyTargetLine(predictionRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [indicators, viewSettings]);

  // Garis target prediksi: horizontal di harga target, membentang di atas
  // rentang candle yang tampil. Bila model memiliki predicted_return_pct,
  // jangkarkan ke close candle terakhir agar selaras dengan harga chart (Deriv Spot).
  const applyTargetLine = (pred: PredictionSnapshot | null) => {
    const series = targetLineRef.current;
    if (!series) return;

    const bars = currentCandlesRef.current;
    if (!viewSettingsRef.current.showTargetLine || !pred || bars.length === 0) {
      series.setData([]);
      return;
    }

    const lastClose = bars[bars.length - 1]!.close;
    const price =
      typeof pred.predicted_return_pct === "number" && Number.isFinite(lastClose)
        ? Number((lastClose * (1 + pred.predicted_return_pct / 100)).toFixed(2))
        : pred.predicted_target_price;

    if (!price || !Number.isFinite(price)) {
      series.setData([]);
      return;
    }

    const from = bars[0]!.time as number;
    const to =
      (bars[bars.length - 1]!.time as number) + getTimeframeSeconds(timeframeRef.current);
    series.applyOptions({ color: SIGNAL_COLOR[signalTone(pred.signal ?? null)] });
    series.setData([
      { time: from as Time, value: price },
      { time: to as Time, value: price },
    ]);
  };

  const srcText = sourceLabel(dataSource);

  return (
    <div className="relative w-full h-full flex bg-ex-bg overflow-hidden select-none">
      {/* Toolbar vertikal sisi kiri — khusus alat zoom & gambar dengan ikon seragam. */}
      <aside className="w-10 border-r border-ex-border bg-ex-surface flex flex-col items-center py-2.5 gap-1.5 z-20 shrink-0 select-none">
        <button
          type="button"
          onClick={() => chartRef.current?.timeScale().fitContent()}
          title="Sesuaikan rentang chart"
          className="w-7 h-7 flex items-center justify-center rounded-md text-ex-muted hover:text-ex-text hover:bg-ex-panel transition-colors"
        >
          <ZoomIn className="w-4 h-4" strokeWidth={1.6} />
        </button>
        <div className="w-5 border-t border-ex-border my-0.5" />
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
                  ? "text-ex-bg bg-ex-yellow"
                  : "text-ex-muted hover:text-ex-text hover:bg-ex-panel"
              }`}
            >
              <Icon className="w-4 h-4" strokeWidth={1.6} />
            </button>
          )
        )}
        {drawings.length > 0 && (
          <>
            <div className="w-5 border-t border-ex-border my-0.5" />
            <button
              type="button"
              onClick={() => changeDrawings(drawings.slice(0, -1))}
              title="Urungkan gambar terakhir"
              className="w-7 h-7 flex items-center justify-center rounded-md text-ex-muted hover:text-ex-text hover:bg-ex-panel transition-colors"
            >
              <Undo2 className="w-4 h-4" strokeWidth={1.6} />
            </button>
            <button
              type="button"
              onClick={() => changeDrawings([])}
              title="Hapus semua gambar"
              className="w-7 h-7 flex items-center justify-center rounded-md text-ex-muted hover:text-ex-text hover:bg-ex-panel transition-colors"
            >
              <Trash2 className="w-4 h-4" strokeWidth={1.6} />
            </button>
          </>
        )}
      </aside>

      {/* Area kanvas chart */}
      <div className="relative flex-1 h-full min-w-0 min-h-0 flex flex-col">
        {/* Overlay informasi ringkas: pasangan, OHLC aktif, dan indikator aktif */}
        <div className="absolute top-2.5 left-3.5 right-3.5 z-10 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-ex-muted pointer-events-none select-none tabular-nums">
          <span className="font-medium text-ex-text">
            XAU/USD <span className="text-ex-muted font-normal">{timeframe}</span>
          </span>
          {srcText && (
            <span title={sourceTitle(dataSource)} className="pointer-events-auto hidden md:inline text-ex-muted/80">
              {srcText}
            </span>
          )}
          {hoveredCandle ? (
            <div className="flex items-center gap-2.5">
              <span className="hidden sm:inline">
                O <span className="text-ex-text">{hoveredCandle.open.toFixed(2)}</span>
              </span>
              <span className="hidden sm:inline">
                H <span className="text-ex-text">{hoveredCandle.high.toFixed(2)}</span>
              </span>
              <span className="hidden sm:inline">
                L <span className="text-ex-text">{hoveredCandle.low.toFixed(2)}</span>
              </span>
              <span>
                C{" "}
                <span className={hoveredCandle.close >= hoveredCandle.open ? "text-ex-blue" : "text-ex-red"}>
                  {hoveredCandle.close.toFixed(2)}
                </span>
              </span>
              <span className={hoveredCandle.change >= 0 ? "text-ex-blue" : "text-ex-red"}>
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
              className="pointer-events-auto hidden lg:inline text-ex-muted/80"
            >
              {markerCount} rilis makro
            </span>
          )}
          {dataAgeInfo && dataAgeInfo.tone !== "fresh" && dataAgeInfo.tone !== "unknown" && (
            <span
              title={`Data terakhir ${dataAgeInfo.hours?.toFixed(1)} jam lalu.`}
              className={`pointer-events-auto rounded px-1.5 py-0.5 text-[10px] ${
                dataAgeInfo.tone === "warn"
                  ? "bg-ex-yellow/10 text-ex-yellow"
                  : "bg-ex-red/10 text-ex-red"
              }`}
            >
              Data {dataAgeInfo.label} lalu
            </span>
          )}
          {timeframe === "30m" && dataSource === "csv-historical" && (
            <span
              title="Timeframe 30m diturunkan dari candle H1 (estimasi)."
              className="pointer-events-auto rounded bg-ex-yellow/10 text-ex-yellow px-1.5 py-0.5 text-[10px]"
            >
              Estimasi H1
            </span>
          )}
        </div>

        {/* Loading state indicator */}
        {isLoading && (
          <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-1.5 bg-ex-bg/85 text-ex-muted text-xs">
            <span>Memuat grafik XAU/USD...</span>
          </div>
        )}

        {/* State jujur tanpa data */}
        {noData && !isLoading && (
          <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-1.5 text-center px-4">
            <span className="text-xs font-medium text-ex-text">Data belum tersedia untuk timeframe ini</span>
            <span className="text-xs text-ex-muted max-w-xs">
              Sumber harga kosong. Coba timeframe lain atau tunggu sinkronisasi worker selesai.
            </span>
          </div>
        )}

        {/* Canvas DOM container: min-h-0 (bukan min-h tetap) supaya flex bisa
            menyusut saat viewport/dock berubah — chart tidak pernah overflow. */}
        <div ref={chartContainerRef} className="relative w-full flex-1 min-h-0">
          <ChartDrawings
            containerRef={chartContainerRef}
            chartRef={chartRef}
            candleRef={candleSeriesRef}
            tool={drawingTool}
            onToolDone={() => setDrawingTool(null)}
            drawings={drawings}
            onChangeDrawings={changeDrawings}
          />
        </div>
      </div>
    </div>
  );
}

export default MarketChart;
