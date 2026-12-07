"use client";

import React, { useState, useEffect, useRef, useCallback } from "react";
import {
  CHART_VIEW_STORAGE_KEY,
  DEFAULT_CHART_VIEW,
  DEFAULT_INDICATORS,
  INDICATORS_STORAGE_KEY,
  type ChartViewSettings,
  type IndicatorToggles,
} from "../lib/indicators";
import {
  computeAnchoredTargetPrice,
  computeDayChangePct,
  createSseFeedController,
  type LiveTick,
} from "../lib/market-feed";
import ChartViewPicker from "../components/chart-view-picker";
import IndicatorLearnPanel from "../components/indicator-learn";
import IndicatorPicker from "../components/indicator-picker";
import ModelExplainPanel from "../components/model-explain";
import NewsPanel from "../components/news-panel";
import AgentPanel from "../components/agent-panel";
import EventForecastPanel from "../components/event-forecast-panel";
import type { EventForecastBundleResponse } from "@repo/types";
import { activeSessions } from "../lib/sessions";
import dynamic from "next/dynamic";
import {
  Bot,
  Copy,
  Check,
  ChevronDown,
  Download,
  FileSpreadsheet,
  FileText,
  RefreshCw,
} from "lucide-react";
import {
  Badge,
  TabToolbar,
  DockBody,
  Section,
  DataRow,
  Stat,
  EmptyNote,
  Footnote,
  ActionButton,
  ProvenanceTag,
  toneText,
  type Tone,
} from "../components/dock-ui";

// Dynamically import chart canvas with SSR disabled
const MarketChart = dynamic(
  () => import("../components/market-chart").then((mod) => mod.MarketChart),
  {
    ssr: false,
    loading: () => (
      <div className="flex-1 flex items-center justify-center text-ex-muted font-mono text-xs bg-ex-bg">
        Loading Market Canvas Engine...
      </div>
    ),
  }
);

const DOCK_MIN = 150;
const DOCK_DEFAULT = 310;
const DOCK_STORAGE_KEY = "xau_terminal_dock_height";
const CHART_MIN = 280;
const CHROME_H = 48;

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

function fmtP(p: number | null | undefined): string {
  if (p === null || p === undefined || !Number.isFinite(p)) return "n/a";
  return p < 0.001 ? "<0,001" : p.toFixed(3).replace(".", ",");
}

function formatDateId(dateStr: string | null | undefined, dateUtc?: number): string {
  if (dateUtc && Number.isFinite(dateUtc)) {
    const d = new Date(dateUtc * 1000);
    const day = String(d.getUTCDate()).padStart(2, "0");
    const mon = BULAN_ID[d.getUTCMonth()] ?? "";
    const yr = d.getUTCFullYear();
    return `${day} ${mon} ${yr}`;
  }
  if (!dateStr) return "n/a";
  const d = new Date(`${dateStr.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  return `${String(d.getUTCDate()).padStart(2, "0")} ${BULAN_ID[d.getUTCMonth()] ?? ""} ${d.getUTCFullYear()}`;
}

function formatIsoShortUtc(raw: string | null | undefined): string {
  if (!raw) return "--";
  const normalized = raw.includes("T") ? raw : raw.replace(" UTC", "Z").replace(" ", "T");
  const d = new Date(normalized.endsWith("Z") || normalized.includes("+") ? normalized : `${normalized}Z`);
  if (Number.isNaN(d.getTime())) return raw;
  const day = String(d.getUTCDate()).padStart(2, "0");
  const mon = BULAN_ID[d.getUTCMonth()] ?? "";
  return `${day} ${mon} · ${d.toISOString().slice(11, 16)} UTC`;
}

function eventUnitFor(codeOrName: string | null | undefined): { suffix: string; decimals: number } {
  const s = (codeOrName ?? "").toUpperCase();
  if (s.includes("NFP") || s.includes("NON-FARM") || s.includes("NONFARM")) {
    return { suffix: " jt", decimals: 2 };
  }
  if (s.includes("FOMC") || s.includes("CPI") || s.includes("PCE")) {
    return { suffix: "%", decimals: 2 };
  }
  return { suffix: "", decimals: 2 };
}

function formatMacroMetric(val: number | null | undefined, codeOrName: string | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return "--";
  const { suffix, decimals } = eventUnitFor(codeOrName);
  return `${val.toFixed(decimals)}${suffix}`;
}

function clampDock(h: number, max: number) {
  return Math.min(Math.max(Math.round(h), DOCK_MIN), Math.max(DOCK_MIN, max));
}

export default function MarketTradingTerminal() {
  const [mounted, setMounted] = useState(false);
  const [activeBottomTab, setActiveBottomTab] = useState<
    "ai-intel" | "news" | "event-study" | "calendar" | "daily-digest" | "belajar"
  >("ai-intel");
  const [agentOpen, setAgentOpen] = useState(false);
  const [dockCollapsed, setDockCollapsed] = useState(false);
  const [activeTf, setActiveTf] = useState("1h");
  const [copied, setCopied] = useState(false);
  const [currentTimeUtc, setCurrentTimeUtc] = useState("");

  // Dock resizable (drag-to-resize seam di border atas dock).
  const [dockHeight, setDockHeight] = useState(DOCK_DEFAULT);
  const [isDragging, setIsDragging] = useState(false);
  const dockHeightRef = useRef(DOCK_DEFAULT);
  const dragStateRef = useRef<{ startY: number; startH: number } | null>(null);
  dockHeightRef.current = dockHeight;

  const dockMax = useCallback(
    () =>
      Math.max(
        DOCK_MIN,
        (typeof window !== "undefined" ? window.innerHeight : 900) - CHROME_H - CHART_MIN
      ),
    []
  );

  // Live API States
  // Tick SSE: Deriv mengirim field `price` (bid/ask selalu null — spread
  // nyata tidak tersedia di sumber, tidak dikarang). Header menampilkan
  // `price`; baris bid/ask sengaja tidak ditampilkan.
  const [liveTick, setLiveTick] = useState<LiveTick | null>(null);
  const [livePrice, setLivePrice] = useState<{
    price: number;
    isSimulated: boolean;
  } | null>(null);
  // Perubahan intraday: open candle pertama hari UTC vs close terakhir (data real).
  const [dayChange, setDayChange] = useState<{ pct: number } | null>(null);
  const [calendarEvents, setCalendarEvents] = useState<any[]>([]);
  const [calendarFilter, setCalendarFilter] = useState<"all" | "upcoming" | "released">("all");
  const [selectedEventCode, setSelectedEventCode] = useState<
    "cpi" | "nfp" | "fomc" | "pce"
  >("nfp");
  const userPickedEventRef = useRef(false);
  const [eventStudyData, setEventStudyData] = useState<any>(null);
  const [dailyDigestData, setDailyDigestData] = useState<any>(null);
  const [dailyDigestContent, setDailyDigestContent] = useState<string>("");
  const [cotData, setCotData] = useState<any>(null);
  const [macroPrediction, setMacroPrediction] = useState<any>(null);
  const [significance, setSignificance] = useState<any>(null);
  const [eventForecasts, setEventForecasts] = useState<EventForecastBundleResponse | null>(null);
  const [refreshingForecasts, setRefreshingForecasts] = useState(false);
  const lastSseAtRef = useRef<number>(0);
  // Toggle indikator teknikal — satu sumber untuk chart + panel belajar
  // (persist localStorage; dibaca ulang setelah mount).
  const [chartIndicators, setChartIndicators] = useState<IndicatorToggles>(DEFAULT_INDICATORS);
  const [chartView, setChartView] = useState<ChartViewSettings>(DEFAULT_CHART_VIEW);

  const handleIndicatorsChange = useCallback((next: IndicatorToggles) => {
    setChartIndicators(next);
    try {
      localStorage.setItem(INDICATORS_STORAGE_KEY, JSON.stringify(next));
    } catch {}
  }, []);

  const handleChartViewChange = useCallback((next: ChartViewSettings) => {
    setChartView(next);
    try {
      localStorage.setItem(CHART_VIEW_STORAGE_KEY, JSON.stringify(next));
    } catch {}
  }, []);

  useEffect(() => {
    try {
      // Hapus key lama agar toggle RSI usang tidak terus memunculkan sub-chart bawah.
      localStorage.removeItem("xau_indicators");
      const raw = localStorage.getItem(INDICATORS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<IndicatorToggles>;
        setChartIndicators({
          ma: typeof parsed.ma === "boolean" ? parsed.ma : DEFAULT_INDICATORS.ma,
          bb: typeof parsed.bb === "boolean" ? parsed.bb : DEFAULT_INDICATORS.bb,
          rsi: false,
        });
      }
      const rawView = localStorage.getItem(CHART_VIEW_STORAGE_KEY);
      if (rawView) {
        const parsedView = JSON.parse(rawView) as Partial<ChartViewSettings>;
        setChartView({
          showMacroMarkers:
            typeof parsedView.showMacroMarkers === "boolean"
              ? parsedView.showMacroMarkers
              : DEFAULT_CHART_VIEW.showMacroMarkers,
          showTargetLine:
            typeof parsedView.showTargetLine === "boolean"
              ? parsedView.showTargetLine
              : DEFAULT_CHART_VIEW.showTargetLine,
          showVolume:
            typeof parsedView.showVolume === "boolean"
              ? parsedView.showVolume
              : DEFAULT_CHART_VIEW.showVolume,
          showRsi:
            typeof parsedView.showRsi === "boolean"
              ? parsedView.showRsi
              : DEFAULT_CHART_VIEW.showRsi,
        });
      }
      if (localStorage.getItem("xau_terminal_agent_open") === "true") {
        setAgentOpen(true);
      }
    } catch {}
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && agentOpen) {
        setAgentOpen(false);
        try {
          localStorage.setItem("xau_terminal_agent_open", "false");
        } catch {}
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [agentOpen]);

  const toggleAgentDrawer = useCallback(() => {
    setAgentOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("xau_terminal_agent_open", String(next));
      } catch {}
      return next;
    });
  }, []);

  // File download helper
  const handleDownloadFile = (
    filename: string,
    content: string,
    mimeType: string
  ) => {
    try {
      const blob = new Blob([content], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch {}
  };

  const handleDownloadEventStudyCsv = () => {
    if (!eventStudyData || !eventStudyData.historicalLogs) return;
    const headers =
      "Date,Event,Actual,Previous,Forecast,Surprise,ReactionPips,ReactionUsd,Direction,IsPending\n";
    const rows = eventStudyData.historicalLogs
      .map(
        (log: any) =>
          `"${log.date}","${eventStudyData.eventName ?? eventStudyData.eventCode}","${
            log.actual ?? ""
          }","${log.previous ?? ""}","${log.forecast ?? ""}","${log.surprise ?? ""}","${
            log.pips ?? ""
          }","${
            log.pips !== null && log.pips !== undefined ? (log.pips / 10).toFixed(2) : ""
          }","${log.direction ?? ""}","${log.isSimulated === true ? "true" : "false"}"`
      )
      .join("\n");
    handleDownloadFile(
      `event_study_${selectedEventCode}_reactions.csv`,
      headers + rows,
      "text/csv;charset=utf-8;"
    );
  };

  const handleDownloadDigestMd = () => {
    handleDownloadFile(
      `daily_market_digest_${new Date().toISOString().slice(0, 10)}.md`,
      dailyDigestContent || "# Ringkasan Harian Pasar Emas\n",
      "text/markdown;charset=utf-8;"
    );
  };

  const handleDownloadCotCsv = () => {
    if (!cotData) return;
    const content = `ReportDate,NonCommercialLong,NonCommercialShort,NetPosition,WeeklyChange\n${cotData.reportDate},${cotData.nonCommercialLong},${cotData.nonCommercialShort},${cotData.netPosition},${cotData.changeNet}\n`;
    handleDownloadFile("cftc_cot_gold_report.csv", content, "text/csv;charset=utf-8;");
  };

  useEffect(() => {
    setMounted(true);

    // Restore user UI preferences from localStorage
    try {
      const savedTf = localStorage.getItem("xau_terminal_tf");
      if (savedTf) setActiveTf(savedTf);
      const savedTab = localStorage.getItem("xau_terminal_bottom_tab");
      if (savedTab) setActiveBottomTab(savedTab as any);
      const savedDock = localStorage.getItem("xau_terminal_dock_collapsed");
      if (savedDock !== null) {
        setDockCollapsed(savedDock === "true");
      } else if (window.matchMedia("(max-width: 767px)").matches) {
        // Default mobile: dock tertutup supaya chart dominan; user bisa buka
        // via chevron. Preferensi eksplisit user (di atas) selalu menang.
        setDockCollapsed(true);
      }
      const savedHeight = localStorage.getItem(DOCK_STORAGE_KEY);
      if (savedHeight) {
        const parsed = Number(savedHeight);
        if (Number.isFinite(parsed)) {
          const max = Math.max(DOCK_MIN, window.innerHeight - CHROME_H - CHART_MIN);
          setDockHeight(clampDock(parsed, max));
        }
      }
    } catch {}

    // Live clock ticker
    const clockInterval = setInterval(() => {
      const now = new Date();
      const timeStr = now.toISOString().split("T")[1]?.split(".")[0] || "";
      setCurrentTimeUtc(`${timeStr} UTC`);
    }, 1000);

    // Live SSE ticker tunggal untuk header & MarketChart (tanpa koneksi SSE ganda)
    const feedController = createSseFeedController({
      onTick: (tick) => {
        lastSseAtRef.current = tick.receivedAtMs;
        setLiveTick(tick);
        setLivePrice({
          price: tick.price,
          isSimulated: tick.isSimulated,
        });
      },
    });
    feedController.start();

    // Fetch initial API data
    async function fetchApiData() {
      try {
        // 1. Fallback harga terkini dari Deriv CFD DB — hanya dipakai jika SSE
        //    belum mengirim tick dalam 15 detik terakhir (cegah harga loncat ke CSV lama).
        if (Date.now() - lastSseAtRef.current > 15_000) {
          const candleLatestRes = await fetch(
            "/api/market/xauusd-candles?tf=15m&limit=2",
            { cache: "no-store", signal: AbortSignal.timeout(8000) }
          ).catch(() => null);
          if (candleLatestRes && candleLatestRes.ok) {
            const cJson = await candleLatestRes.json();
            const rows = cJson.data || [];
            const last = rows[rows.length - 1];
            if (last && typeof last.close === "number" && Number.isFinite(last.close)) {
              setLivePrice({
                price: last.close,
                isSimulated: cJson.isSimulated === true,
              });
            }
          }
        }

        // 1b. Perubahan intraday: open candle 1h pertama hari UTC vs close terakhir
        //     dari sumber Deriv CFD DB (selaras dengan chart).
        const dhRes = await fetch("/api/market/xauusd-candles?tf=1h&limit=48", {
          cache: "no-store",
          signal: AbortSignal.timeout(8000),
        }).catch(() => null);
        if (dhRes && dhRes.ok) {
          const dh = await dhRes.json();
          const dayPct = computeDayChangePct(dh.data || []);
          if (dayPct) setDayChange(dayPct);
        }

        // 2. Economic Calendar (rilis terbaru 90 hari + mendatang, sumber CSV terverifikasi)
        let calRes = await fetch("/api/market/calendar?days=90", {
          cache: "no-store",
        }).catch(() => null);
        if (!calRes || !calRes.ok) {
          calRes = await fetch(
            "/api/v1/calendar/upcoming",
            { signal: AbortSignal.timeout(2000) }
          ).catch(() => null);
        }
        if (calRes && calRes.ok) {
          const c = await calRes.json();
          const evs = c.events || [];
          setCalendarEvents(evs);
          if (!userPickedEventRef.current && Array.isArray(evs) && evs.length > 0) {
            const validCodes = new Set(["cpi", "nfp", "fomc", "pce"]);
            const nextUpcoming = evs
              .filter(
                (e: any) =>
                  (e.isFuture === true || e.actual == null) &&
                  validCodes.has(String(e.eventCode || "").toLowerCase())
              )
              .sort((a: any, b: any) => (a.dateUtc ?? 0) - (b.dateUtc ?? 0))[0];
            if (nextUpcoming) {
              setSelectedEventCode(
                String(nextUpcoming.eventCode).toLowerCase() as "cpi" | "nfp" | "fomc" | "pce"
              );
            }
          }
        }

        // 3. Daily digest & COT terpadu (pakai harga Deriv live + kalender + COT)
        const digestRes = await fetch("/api/market/daily-digest", {
          cache: "no-store",
          signal: AbortSignal.timeout(8000),
        }).catch(() => null);
        if (digestRes && digestRes.ok) {
          const d = await digestRes.json();
          setDailyDigestData(d.status === "ok" ? d : null);
          setDailyDigestContent(d.markdownContent || "");
          if (d.cotReport) {
            setCotData(d.cotReport);
          }
        } else {
          // 5. Fallback COT langsung bila daily-digest gagal
          const cotRes = await fetch(
            "/api/v1/reports/cot/latest",
            { signal: AbortSignal.timeout(4000) }
          ).catch(() => null);
          if (cotRes && cotRes.ok) {
            const cot = await cotRes.json();
            setCotData(cot.status === "ok" && cot.report ? cot.report : null);
          }
        }

        // 6. AI Macro-Sentiment Prediction
        let macroRes = await fetch("/api/market/macro-sentiment").catch(
          () => null
        );
        if (!macroRes || !macroRes.ok) {
          macroRes = await fetch(
            "/api/v1/analytics/macro-sentiment/latest",
            { signal: AbortSignal.timeout(4000) }
          ).catch(() => null);
        }
        if (macroRes && macroRes.ok) {
          const m = await macroRes.json();
          setMacroPrediction(m.status === "unavailable" ? null : m);
        }

        // 7. Signifikansi statistik model (reports/significance.json)
        const sigRes = await fetch("/api/market/significance").catch(() => null);
        if (sigRes && sigRes.ok) {
          const s = await sigRes.json();
          setSignificance(s.status === "ok" ? s.significance : null);
        }

        // 8. Pre-Event Macro Forecaster & Direct XAU/USD Release Impact
        const evFcRes = await fetch("/api/v1/analytics/event-forecasts", {
          cache: "no-store",
          signal: AbortSignal.timeout(5000),
        }).catch(() => null);
        if (evFcRes && evFcRes.ok) {
          const ef = (await evFcRes.json()) as EventForecastBundleResponse;
          setEventForecasts(ef.status === "ok" ? ef : null);
        }
      } catch {
        // Quiet network retry
      }
    }

    fetchApiData();
    const interval = setInterval(fetchApiData, 10000); // 10s poll

    return () => {
      feedController.stop();
      clearInterval(interval);
      clearInterval(clockInterval);
    };
  }, []);

  // Fetch Event Study whenever selected event code changes
  useEffect(() => {
    async function loadEventStudy() {
      try {
        let res = await fetch(
          `/api/market/event-study?code=${selectedEventCode}`
        ).catch(() => null);
        if (!res || !res.ok) {
          res = await fetch(
            `/api/v1/analytics/event-study/${selectedEventCode}`,
            { signal: AbortSignal.timeout(4000) }
          ).catch(() => null);
        }
        if (res && res.ok) {
          const json = await res.json();
          setEventStudyData(json.status === "unavailable" ? null : json);
        }
      } catch {}
    }
    loadEventStudy();
  }, [selectedEventCode]);

  // Clamp dock height bila viewport berubah (jangan sampai chart habis).
  useEffect(() => {
    const onResize = () =>
      setDockHeight((h) => clampDock(h, dockMax()));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [dockMax]);

  // Drag-to-resize: pointermove/up di window selama dragging.
  useEffect(() => {
    if (!isDragging) return;
    const onMove = (e: PointerEvent) => {
      const st = dragStateRef.current;
      if (!st) return;
      const delta = st.startY - e.clientY;
      setDockHeight(clampDock(st.startH + delta, dockMax()));
    };
    const onUp = () => {
      setIsDragging(false);
      dragStateRef.current = null;
      try {
        localStorage.setItem(DOCK_STORAGE_KEY, String(dockHeightRef.current));
      } catch {}
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [isDragging, dockMax]);

  const onResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dockCollapsed) return;
    e.preventDefault();
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch {}
    dragStateRef.current = { startY: e.clientY, startH: dockHeightRef.current };
    setIsDragging(true);
  };

  const handleCopy = () => {
    navigator.clipboard?.writeText(
      dailyDigestContent || "Ringkasan Pasar Emas XAUUSD"
    );
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleRefreshEventForecasts = useCallback(async () => {
    setRefreshingForecasts(true);
    try {
      const res = await fetch("/api/v1/analytics/event-forecasts/refresh", {
        method: "POST",
        signal: AbortSignal.timeout(120_000),
      });
      if (res.ok) {
        const ef = (await res.json()) as EventForecastBundleResponse;
        if (ef.status === "ok") setEventForecasts(ef);
      }
    } catch {
      // Quietly handle transient refresh errors
    } finally {
      setRefreshingForecasts(false);
    }
  }, []);

  const selectTab = (tab: typeof activeBottomTab) => {
    setActiveBottomTab(tab);
    try {
      localStorage.setItem("xau_terminal_bottom_tab", tab);
    } catch {}
  };

  if (!mounted) {
    return <div className="h-screen bg-ex-bg" suppressHydrationWarning />;
  }

  // Derived event-study helpers (bentuk response API analitik).
  const reactionFor = (minutes: number) =>
    eventStudyData?.reactions?.find?.(
      (r: any) => r.windowMinutes === minutes
    ) ?? null;
  const reaction5 = reactionFor(5);
  const reaction15 = reactionFor(15);
  const reaction60 = reactionFor(60);
  const reactionUsdText = (pips: number | null | undefined) => {
    if (pips === undefined || pips === null || !Number.isFinite(pips)) return "--";
    const usd = pips / 10;
    return `${usd > 0 ? "+" : usd < 0 ? "-" : ""}$${Math.abs(usd).toFixed(2)}`;
  };
  const reactionPipsText = (pips: number | null | undefined) =>
    pips !== undefined && pips !== null && Number.isFinite(pips)
      ? `${pips > 0 ? "+" : ""}${pips} pips`
      : "--";
  const reactionDir = (reaction: any): Tone => {
    if (
      !reaction ||
      reaction.deltaPips === undefined ||
      reaction.deltaPips === null
    )
      return "muted";
    return reaction.deltaPips > 0
      ? "blue"
      : reaction.deltaPips < 0
      ? "red"
      : "muted";
  };
  const latestLog =
    eventStudyData?.historicalLogs?.find(
      (log: any) => log.actual !== null && log.actual !== undefined
    ) ??
    null;

  // Jangkarkan target harga proyeksi ke harga live Deriv Spot bila tersedia,
  // supaya target & selisih $ tetap konsisten dengan grafik.
  const {
    refPrice: predRefPrice,
    targetPrice: anchoredTargetPrice,
    deltaUsd: anchoredDeltaUsd,
    deltaPips: anchoredDeltaPips,
  } = computeAnchoredTargetPrice(
    livePrice?.price,
    macroPrediction?.current_price,
    macroPrediction?.predicted_return_pct,
    macroPrediction?.predicted_target_price
  );
  const predReturnPct =
    typeof macroPrediction?.predicted_return_pct === "number"
      ? macroPrediction.predicted_return_pct
      : null;

  const signalTone: Tone =
    macroPrediction?.signal === "BULLISH"
      ? "blue"
      : macroPrediction?.signal === "BEARISH"
      ? "red"
      : "yellow";

  const tabs: { id: typeof activeBottomTab; full: string; short: string }[] = [
    { id: "ai-intel", full: "Ringkasan", short: "Ringkasan" },
    { id: "news", full: "Berita & Dampak", short: "Berita" },
    { id: "event-study", full: "Studi Event", short: "Event" },
    { id: "calendar", full: "Kalender Ekonomi", short: "Kalender" },
    { id: "daily-digest", full: "Laporan Harian", short: "Laporan" },
    { id: "belajar", full: "Panduan Indikator", short: "Panduan" },
  ];

  const isUpcomingEvent = (e: any) =>
    e.isFuture === true || e.isSimulated === true || e.actual == null;

  const upcomingEvents = [...calendarEvents]
    .filter(isUpcomingEvent)
    .sort((a, b) => (a.dateUtc ?? 0) - (b.dateUtc ?? 0));
  const releasedEvents = [...calendarEvents]
    .filter((e) => !isUpcomingEvent(e))
    .sort((a, b) => (b.dateUtc ?? 0) - (a.dateUtc ?? 0));
  const visibleCalendarEvents =
    calendarFilter === "upcoming"
      ? upcomingEvents
      : calendarFilter === "released"
      ? releasedEvents
      : [...upcomingEvents, ...releasedEvents];

  // Urutkan tombol jenis event (NFP, CPI, FOMC, PCE) berdasarkan jadwal terdekat.
  const eventCodeOptions = (
    [
      { code: "nfp", label: "NFP" },
      { code: "cpi", label: "CPI" },
      { code: "fomc", label: "FOMC" },
      { code: "pce", label: "PCE" },
    ] as const
  )
    .map((item) => {
      const nextEv = upcomingEvents.find(
        (e) => String(e.eventCode || "").toLowerCase() === item.code
      );
      const lastEv = releasedEvents.find(
        (e) => String(e.eventCode || "").toLowerCase() === item.code
      );
      return {
        ...item,
        nextDateUtc: nextEv?.dateUtc ?? Number.MAX_SAFE_INTEGER,
        nextDateLabel: nextEv
          ? `${String(new Date(nextEv.dateUtc * 1000).getUTCDate()).padStart(2, "0")} ${
              BULAN_ID[new Date(nextEv.dateUtc * 1000).getUTCMonth()] ?? ""
            }`
          : null,
        lastDateUtc: lastEv?.dateUtc ?? 0,
      };
    })
    .sort((a, b) =>
      a.nextDateUtc !== b.nextDateUtc
        ? a.nextDateUtc - b.nextDateUtc
        : b.lastDateUtc - a.lastDateUtc
    );

  const sortedHistoricalLogs = Array.isArray(eventStudyData?.historicalLogs)
    ? [...eventStudyData.historicalLogs].sort((a: any, b: any) =>
        String(b.date ?? "").localeCompare(String(a.date ?? ""))
      )
    : [];

  const effectiveIndicators: IndicatorToggles = {
    ...chartIndicators,
    rsi: chartView.showRsi,
  };

  const scheduledCount = upcomingEvents.length;
  const currentSessions = activeSessions(new Date().getUTCHours()).filter((s) => s.active);

  return (
    <div
      className={`flex flex-col h-screen select-none bg-ex-bg text-ex-text font-sans overflow-hidden ${
        isDragging ? "cursor-row-resize" : ""
      }`}
      suppressHydrationWarning
    >
      {/* Top Bar terpadu: instrumen, timeframe, pemilih indikator, harga live, dan proyeksi 4H */}
      <header className="h-12 shrink-0 border-b border-ex-border bg-ex-surface flex items-center justify-between gap-3 px-4 text-xs z-30">
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex items-center gap-2 shrink-0">
            <span className="w-2 h-2 rounded-full bg-ex-yellow inline-block" />
            <span className="font-semibold text-ex-text text-sm tracking-tight whitespace-nowrap">
              XAU/USD
            </span>
          </div>

          <div className="flex items-center bg-ex-bg border border-ex-border rounded-md p-0.5">
            {["15m", "30m", "1h", "4h"].map((tf) => (
              <button
                key={tf}
                onClick={() => {
                  setActiveTf(tf);
                  try {
                    localStorage.setItem("xau_terminal_tf", tf);
                  } catch {}
                }}
                className={`px-2.5 py-0.5 text-xs font-medium rounded transition-colors ${
                  activeTf === tf
                    ? "bg-ex-blue text-white"
                    : "text-ex-muted hover:text-ex-text"
                }`}
              >
                {tf}
              </button>
            ))}
          </div>

          <IndicatorPicker value={chartIndicators} onChange={handleIndicatorsChange} />
          <ChartViewPicker value={chartView} onChange={handleChartViewChange} />
        </div>

        <div className="flex items-center gap-4 shrink-0">
          {macroPrediction && (
            <button
              type="button"
              onClick={() => {
                setActiveBottomTab("ai-intel");
                setDockCollapsed(false);
              }}
              title="Buka ringkasan proyeksi 4 jam"
              className="hidden md:inline-flex items-center gap-2 px-2.5 py-1 rounded-md bg-ex-bg border border-ex-border text-xs hover:border-ex-muted/40 transition-colors"
            >
              <span className="text-ex-muted">Proyeksi 4H</span>
              <span className={`font-semibold tabular-nums ${toneText[signalTone]}`}>
                {macroPrediction.signal === "BULLISH"
                  ? "Menguat"
                  : macroPrediction.signal === "BEARISH"
                  ? "Melemah"
                  : "Netral"}{" "}
                ${anchoredTargetPrice != null ? anchoredTargetPrice.toFixed(2) : "--"}
              </span>
            </button>
          )}

          <button
            type="button"
            onClick={toggleAgentDrawer}
            aria-expanded={agentOpen}
            title="Buka/Tutup slide panel kanan Hermes XAUUSD AI Agent"
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-xs font-medium transition-colors ${
              agentOpen
                ? "bg-ex-blue text-white border-ex-blue"
                : "bg-ex-blue/10 border-ex-blue/30 text-ex-blue hover:bg-ex-blue/20"
            }`}
          >
            <Bot className="w-3.5 h-3.5" />
            <span>AI Agent</span>
          </button>

          <div className="flex items-baseline gap-2 tabular-nums">
            <span className="text-sm font-semibold text-ex-text">
              {livePrice ? livePrice.price.toFixed(2) : "--"}
            </span>
            {dayChange && (
              <span
                className={`text-xs font-medium ${
                  dayChange.pct >= 0 ? "text-ex-blue" : "text-ex-red"
                }`}
                title="Perubahan intraday sejak pembukaan hari UTC"
              >
                {dayChange.pct >= 0 ? "+" : ""}
                {dayChange.pct.toFixed(2)}%
              </span>
            )}
          </div>

          {currentSessions.length > 0 && (
            <span
              title={`Sesi aktif: ${currentSessions.map((s) => `${s.label} (${s.rangeUtc})`).join(", ")}`}
              className="hidden lg:inline-flex items-center gap-1.5 text-xs text-ex-muted"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-ex-blue" />
              <span>{currentSessions.map((s) => s.label).join(" · ")}</span>
            </span>
          )}

          {livePrice?.isSimulated && (
            <Badge tone="red" title="Simulasi mikro di sekitar harga nyata terakhir.">
              Simulasi
            </Badge>
          )}

          <span className="hidden sm:inline text-xs text-ex-muted tabular-nums whitespace-nowrap">
            {currentTimeUtc || "--:--:-- UTC"}
          </span>
        </div>
      </header>

      {/* Area kerja utama: kolom kiri (chart + dock) dan right slide drawer AI Agent */}
      <div className="flex-1 flex min-w-0 min-h-0 relative overflow-hidden">
        <div className="flex-1 flex flex-col min-w-0 min-h-0 bg-ex-bg relative overflow-hidden">
        <div className="flex-1 relative min-h-0">
          <MarketChart
            timeframe={activeTf}
            indicators={effectiveIndicators}
            viewSettings={chartView}
            externalTick={liveTick}
            useExternalStream
          />
        </div>

        {/* 4. BOTTOM DOCK — tinggi user-controlled (drag seam), persist
            localStorage. Chevron collapse tetap ada. */}
        <div
          className="relative shrink-0 min-h-0 border-t border-ex-border bg-[#141A22] flex flex-col z-20"
          style={{ height: dockCollapsed ? undefined : dockHeight }}
        >
          {/* Resize seam: hairline yang bisa di-drag (cursor row-resize).
            Menggantikan pendekatan max-h fixed. */}
          {!dockCollapsed && (
            <div
              onPointerDown={onResizePointerDown}
              role="separator"
              aria-orientation="horizontal"
              aria-label="Resize dock"
              aria-valuenow={dockHeight}
              aria-valuemin={DOCK_MIN}
              title="Drag untuk memperbesar / memperkecil dock"
              className="absolute -top-[3px] left-0 right-0 h-[7px] cursor-row-resize z-30 group flex items-center justify-center touch-none"
            >
              <div
                className={`h-[2px] w-full transition-colors ${
                  isDragging ? "bg-ex-blue" : "bg-transparent group-hover:bg-ex-blue/60"
                }`}
              />
              <div
                className={`absolute h-[3px] w-10 transition-colors ${
                  isDragging ? "bg-ex-blue" : "bg-ex-border group-hover:bg-ex-blue"
                }`}
              />
            </div>
          )}

          {/* Navigasi tab dock */}
          <div className="min-h-10 shrink-0 border-b border-ex-border flex flex-wrap items-center gap-x-5 gap-y-1 px-5 py-1 text-xs bg-ex-surface">
            <div className="flex items-center gap-4 sm:gap-6 order-1 overflow-x-auto dock-scroll">
              {tabs.map((t) => (
                <button
                  key={t.id}
                  onClick={() => selectTab(t.id)}
                  className={`py-2 font-medium text-xs border-b-2 transition-colors whitespace-nowrap ${
                    activeBottomTab === t.id
                      ? "text-ex-text border-ex-yellow"
                      : "text-ex-muted border-transparent hover:text-ex-text"
                  }`}
                >
                  <span className="hidden xl:inline">{t.full}</span>
                  <span className="xl:hidden">{t.short}</span>
                </button>
              ))}
            </div>

            <button
              onClick={() =>
                setDockCollapsed((prev) => {
                  const next = !prev;
                  try {
                    localStorage.setItem(
                      "xau_terminal_dock_collapsed",
                      String(next)
                    );
                  } catch {}
                  return next;
                })
              }
              title={dockCollapsed ? "Tampilkan panel" : "Sembunyikan panel"}
              aria-expanded={!dockCollapsed}
              className="order-2 md:order-3 ml-auto md:ml-0 p-1 rounded text-ex-muted hover:text-ex-text transition-colors"
            >
              <ChevronDown
                className={`w-4 h-4 transition-transform ${
                  dockCollapsed ? "rotate-180" : ""
                }`}
              />
            </button>

            <div className="order-3 md:order-2 w-full md:w-auto md:ml-auto flex items-center gap-3 text-[11px] text-ex-muted tabular-nums">
              {eventForecasts?.next_primary_event ? (
                <>
                  <span>
                    Prediksi Event:{" "}
                    <strong className="font-medium text-ex-text">
                      {eventForecasts.next_primary_event.event_code.toUpperCase()} (
                      {eventForecasts.next_primary_event.event_code === "nfp"
                        ? `${Math.round(eventForecasts.next_primary_event.predicted_p50)}K`
                        : eventForecasts.next_primary_event.event_code === "fomc"
                        ? eventForecasts.next_primary_event.fomc_predicted_action ?? "HOLD"
                        : `${eventForecasts.next_primary_event.predicted_p50.toFixed(2)}%`}
                      )
                    </strong>
                  </span>
                  {eventForecasts.next_primary_event.oos_evaluation.direction_hit_rate_pct != null && (
                    <span className="hidden sm:inline">
                      Hit OOS{" "}
                      <strong className="font-medium text-ex-blue">
                        {eventForecasts.next_primary_event.oos_evaluation.direction_hit_rate_pct.toFixed(1)}%
                      </strong>
                    </span>
                  )}
                </>
              ) : (
                <>
                  <span>
                    Model:{" "}
                    <strong className="font-medium text-ex-text">
                      {significance?.champion_name || "Belum tersedia"}
                    </strong>
                  </span>
                  {significance && (
                    <span className="hidden sm:inline">
                      Akurasi arah{" "}
                      <strong className="font-medium text-ex-blue">
                        {(significance.hit_ratio_sig * 100).toFixed(1)}%
                      </strong>
                    </span>
                  )}
                </>
              )}
              <span className="hidden lg:inline text-ex-muted/70">
                Riset &amp; edukasi (FR-10)
              </span>
            </div>
          </div>

          {!dockCollapsed && (
            <div className="flex-1 min-h-0 overflow-y-auto dock-scroll">
              {/* TAB 1: RINGKASAN & PRE-EVENT FORECASTER */}
              {activeBottomTab === "ai-intel" && (
                <>
                  <TabToolbar
                    title="Prediksi Event Makro & Dampak XAU/USD"
                    meta={
                      eventForecasts?.next_primary_event ? (
                        <Badge
                          tone={
                            (eventForecasts.next_primary_event.xau_impact.predicted_pips_p50 ??
                              eventForecasts.next_primary_event.xau_impact.expected_median_pips) > 5
                              ? "blue"
                              : (eventForecasts.next_primary_event.xau_impact.predicted_pips_p50 ??
                                  eventForecasts.next_primary_event.xau_impact.expected_median_pips) < -5
                              ? "red"
                              : "yellow"
                          }
                        >
                          Berikutnya: {eventForecasts.next_primary_event.event_code.toUpperCase()} · ΔXAU{" "}
                          {(eventForecasts.next_primary_event.xau_impact.predicted_pips_p50 ??
                            eventForecasts.next_primary_event.xau_impact.expected_median_pips) >= 0
                            ? "+"
                            : ""}
                          {(
                            eventForecasts.next_primary_event.xau_impact.predicted_pips_p50 ??
                            eventForecasts.next_primary_event.xau_impact.expected_median_pips
                          ).toFixed(1)}
                          p
                        </Badge>
                      ) : macroPrediction ? (
                        <Badge tone={signalTone}>
                          {macroPrediction.prediction_horizon || "4 Jam"}
                        </Badge>
                      ) : null
                    }
                    actions={
                      <div className="flex items-center gap-2">
                        {eventForecasts?.generated_at_utc ? (
                          <span className="text-[11px] text-ex-muted tabular-nums hidden sm:inline">
                            Model: {formatIsoShortUtc(eventForecasts.generated_at_utc)}
                          </span>
                        ) : null}
                        <ActionButton
                          onClick={handleRefreshEventForecasts}
                          disabled={refreshingForecasts}
                          title="Hitung ulang prediksi event makro & skenario XAU/USD"
                        >
                          <RefreshCw
                            className={`w-3.5 h-3.5 ${refreshingForecasts ? "animate-spin" : ""}`}
                          />
                          <span>{refreshingForecasts ? "Memproses..." : "Refresh Prediksi"}</span>
                        </ActionButton>
                      </div>
                    }
                  />
                  <DockBody>
                    <EventForecastPanel
                      bundle={eventForecasts}
                      livePrice={livePrice?.price ?? null}
                    />

                    <Section label="Model 4H Sekunder (Intraday Regime)">
                      {macroPrediction ? (
                        <details className="group">
                          <summary className="cursor-pointer text-xs text-ex-muted hover:text-ex-text flex items-center justify-between py-1">
                            <span>
                              Sinyal 4H saat ini:{" "}
                              <strong className={toneText[signalTone]}>
                                {macroPrediction.signal === "BULLISH"
                                  ? "Menguat (Bullish)"
                                  : macroPrediction.signal === "BEARISH"
                                  ? "Melemah (Bearish)"
                                  : "Datar (Netral)"}
                              </strong>{" "}
                              {predReturnPct != null &&
                                `(${predReturnPct >= 0 ? "+" : ""}${predReturnPct.toFixed(2)}% · Keyakinan ${
                                  macroPrediction.confidence_pct ?? "n/a"
                                }%)`}
                            </span>
                            <span className="text-[11px] text-ex-muted group-open:hidden">
                              Lihat detail 4H
                            </span>
                            <span className="text-[11px] text-ex-muted hidden group-open:inline">
                              Tutup detail
                            </span>
                          </summary>
                          <div className="pt-3 space-y-4">
                            <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.45fr)] gap-6">
                              <Section first label="Proyeksi arah 4 jam (sekunder)">
                                <Stat
                                  label="Kesimpulan model 4H"
                                  value={
                                    macroPrediction.signal === "BULLISH"
                                      ? "Menguat (Bullish)"
                                      : macroPrediction.signal === "BEARISH"
                                      ? "Melemah (Bearish)"
                                      : "Datar (Netral)"
                                  }
                                  tone={signalTone}
                                  size="xl"
                                  sub={
                                    <div className="space-y-1">
                                      <div>
                                        Target{" "}
                                        <strong className="text-ex-text font-medium">
                                          ${anchoredTargetPrice != null ? anchoredTargetPrice.toFixed(2) : "--"}
                                        </strong>{" "}
                                        {predReturnPct != null && (
                                          <span>
                                            ({predReturnPct >= 0 ? "+" : ""}
                                            {predReturnPct.toFixed(2)}%
                                            {anchoredDeltaUsd != null && anchoredDeltaPips != null
                                              ? ` · ${anchoredDeltaUsd >= 0 ? "+" : "-"}$${Math.abs(
                                                  anchoredDeltaUsd
                                                ).toFixed(2)} / ${anchoredDeltaPips >= 0 ? "+" : ""}${anchoredDeltaPips} pips`
                                              : ""}
                                            )
                                          </span>
                                        )}
                                      </div>
                                      <div className="text-[11px] text-ex-muted">
                                        Keyakinan {macroPrediction.confidence_pct ?? "n/a"}%
                                        {typeof macroPrediction.threshold_pct === "number"
                                          ? ` · Ambang sinyal ±${macroPrediction.threshold_pct.toFixed(2)}%`
                                          : ""}
                                        {predRefPrice != null
                                          ? ` · Acuan $${predRefPrice.toFixed(2)}`
                                          : ""}
                                      </div>
                                    </div>
                                  }
                                />
                              </Section>

                              <div className="min-w-0">
                                <Section first label="Faktor penggerak 4H">
                                  {macroPrediction.macro_drivers?.length > 0 ? (
                                    <div>
                                      {macroPrediction.macro_drivers.map(
                                        (d: any, idx: number) => {
                                          const impactStr = String(d.impact_on_gold ?? "");
                                          const driverTone: Tone = impactStr.includes("Bearish")
                                            ? "red"
                                            : impactStr.includes("Bullish")
                                            ? "blue"
                                            : "text";
                                          return (
                                            <DataRow
                                              key={idx}
                                              label={d.driver}
                                              tone={driverTone}
                                              bold
                                            >
                                              {d.value}{" "}
                                              <span className="text-ex-muted font-normal">
                                                · {impactStr}
                                              </span>
                                            </DataRow>
                                          );
                                        }
                                      )}
                                    </div>
                                  ) : (
                                    <EmptyNote>Data penggerak makro belum tersedia.</EmptyNote>
                                  )}
                                </Section>
                              </div>
                            </div>
                            <ModelExplainPanel
                              significance={significance}
                              currentSignal={macroPrediction?.signal ?? null}
                            />
                          </div>
                        </details>
                      ) : (
                        <EmptyNote>
                          Prediksi 4H sekunder belum tersedia.
                        </EmptyNote>
                      )}
                    </Section>
                  </DockBody>
                </>
              )}

              {/* TAB 2: BERITA & DAMPAK */}
              {activeBottomTab === "news" && (
                <NewsPanel livePrice={livePrice?.price ?? null} />
              )}

              {/* TAB 3: STUDI EVENT */}
              {activeBottomTab === "event-study" && (
                <>
                  <TabToolbar
                    title="Studi Dampak Rilis Ekonomi"
                    meta={
                      <div className="flex flex-wrap items-center gap-1">
                        {eventCodeOptions.map((ev, idx) => (
                          <button
                            key={ev.code}
                            onClick={() => {
                              userPickedEventRef.current = true;
                              setSelectedEventCode(ev.code);
                            }}
                            title={
                              ev.nextDateLabel
                                ? `Jadwal rilis berikutnya: ${ev.nextDateLabel}`
                                : undefined
                            }
                            className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors ${
                              selectedEventCode === ev.code
                                ? "bg-ex-blue text-white"
                                : "text-ex-muted hover:text-ex-text hover:bg-ex-panel"
                            }`}
                          >
                            {ev.label}
                            {ev.nextDateLabel && (
                              <span
                                className={`ml-1 text-[10px] ${
                                  selectedEventCode === ev.code
                                    ? "text-white/80"
                                    : idx === 0
                                    ? "text-ex-yellow"
                                    : "text-ex-muted/75"
                                }`}
                              >
                                {ev.nextDateLabel}
                              </span>
                            )}
                          </button>
                        ))}
                      </div>
                    }
                    actions={
                      <ActionButton
                        onClick={handleDownloadEventStudyCsv}
                        title="Unduh tabel studi event sebagai CSV"
                      >
                        <FileSpreadsheet className="w-3.5 h-3.5 text-ex-muted" />
                        <span className="hidden sm:inline">Ekspor CSV</span>
                      </ActionButton>
                    }
                  />
                  <DockBody>
                    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                      <Section
                        first
                        label={`Reaksi rilis terakhir · ${
                          latestLog ? formatDateId(latestLog.date) : selectedEventCode.toUpperCase()
                        }`}
                        aside={
                          eventStudyData?.surprise ? (
                            <Badge tone="yellow">
                              Kejutan {eventStudyData.surprise.zScore > 0 ? "+" : ""}
                              {eventStudyData.surprise.zScore.toFixed(2)}σ
                            </Badge>
                          ) : null
                        }
                      >
                        <div className="grid grid-cols-3 gap-4">
                          {[
                            { label: "Setelah 5 menit", reaction: reaction5 },
                            { label: "Setelah 15 menit", reaction: reaction15 },
                            { label: "Setelah 60 menit", reaction: reaction60 },
                          ].map(({ label, reaction }) => (
                            <Stat
                              key={label}
                              label={label}
                              value={reactionUsdText(reaction?.deltaPips)}
                              tone={reactionDir(reaction)}
                              size="xl"
                              sub={reactionPipsText(reaction?.deltaPips)}
                            />
                          ))}
                        </div>
                        {latestLog ? (
                          <div className="mt-3 text-xs text-ex-muted tabular-nums flex flex-wrap gap-x-4 gap-y-1">
                            <span>
                              Aktual:{" "}
                              <strong className="font-medium text-ex-text">
                                {formatMacroMetric(latestLog.actual, selectedEventCode)}
                              </strong>
                            </span>
                            <span>
                              Sebelumnya:{" "}
                              <strong className="font-medium text-ex-text">
                                {formatMacroMetric(latestLog.previous, selectedEventCode)}
                              </strong>
                            </span>
                            {latestLog.forecast != null ? (
                              <span>Perkiraan: {formatMacroMetric(latestLog.forecast, selectedEventCode)}</span>
                            ) : (
                              <span className="text-ex-muted/80">
                                (Pembanding: rilis sebelumnya)
                              </span>
                            )}
                          </div>
                        ) : (
                          <EmptyNote>Data rilis terakhir belum tersedia.</EmptyNote>
                        )}
                      </Section>

                      <Section
                        first
                        label={`Ringkasan historis (${
                          eventStudyData?.aggregatedStats?.totalReleases ?? 0
                        } rilis · Jendela 15 menit)`}
                        className="lg:border-t-0 lg:mt-0 lg:pt-0 lg:border-l lg:border-ex-border lg:pl-6"
                      >
                        {eventStudyData?.aggregatedStats ? (
                          <>
                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                              <Stat
                                label="Rata-rata 15m"
                                value={reactionUsdText(eventStudyData.aggregatedStats.meanDeltaPips)}
                                tone={
                                  eventStudyData.aggregatedStats.meanDeltaPips > 0
                                    ? "blue"
                                    : eventStudyData.aggregatedStats.meanDeltaPips < 0
                                    ? "red"
                                    : "muted"
                                }
                                size="lg"
                                sub={reactionPipsText(eventStudyData.aggregatedStats.meanDeltaPips)}
                              />
                              <Stat
                                label="Median 15m"
                                value={reactionUsdText(eventStudyData.aggregatedStats.medianDeltaPips)}
                                tone={
                                  eventStudyData.aggregatedStats.medianDeltaPips > 0
                                    ? "blue"
                                    : eventStudyData.aggregatedStats.medianDeltaPips < 0
                                    ? "red"
                                    : "muted"
                                }
                                size="lg"
                                sub={reactionPipsText(eventStudyData.aggregatedStats.medianDeltaPips)}
                              />
                              <Stat
                                label="Konsistensi arah"
                                value={`${eventStudyData.aggregatedStats.directionalConsistency}%`}
                                tone="yellow"
                                size="lg"
                                sub={`${eventStudyData.aggregatedStats.positiveReactionsPct}% naik · ${eventStudyData.aggregatedStats.negativeReactionsPct}% turun`}
                              />
                              <Stat
                                label="Rata-rata balik arah"
                                value={
                                  eventStudyData.aggregatedStats.avgRetraceMinutes != null
                                    ? `${eventStudyData.aggregatedStats.avgRetraceMinutes} mnt`
                                    : "--"
                                }
                                size="lg"
                                sub="Sejak waktu rilis"
                              />
                            </div>
                            <Footnote>
                              Kejutan dihitung dari selisih nilai aktual terhadap rilis sebelumnya (dibagi deviasi historis).
                            </Footnote>
                          </>
                        ) : (
                          <EmptyNote>Statistik agregat belum tersedia.</EmptyNote>
                        )}
                      </Section>
                    </div>

                    <Section label={`Riwayat rilis ${eventStudyData?.eventCode || selectedEventCode.toUpperCase()}`}>
                      <div className="text-xs tabular-nums">
                        <div className="grid grid-cols-[1.1fr_0.85fr_0.85fr_1.2fr_1fr_auto] gap-3 text-ex-muted font-medium pb-2 border-b border-ex-border">
                          <span>Tanggal</span>
                          <span>Aktual</span>
                          <span>Sebelumnya</span>
                          <span>Kejutan</span>
                          <span className="text-right">Reaksi 15m</span>
                          <span className="text-right">Status</span>
                        </div>
                        {sortedHistoricalLogs.length > 0 ? (
                          sortedHistoricalLogs.map((log: any, i: number) => {
                            const isPending = log.actual == null && log.pips == null;
                            return (
                              <div
                                key={i}
                                className="grid grid-cols-[1.1fr_0.85fr_0.85fr_1.2fr_1fr_auto] gap-3 py-1.5 border-b border-ex-border/40 hover:bg-ex-surface/60 items-center"
                              >
                                <span className="text-ex-text">{formatDateId(log.date)}</span>
                                <span className="text-ex-text font-medium">
                                  {formatMacroMetric(log.actual, selectedEventCode)}
                                </span>
                                <span className="text-ex-muted">
                                  {formatMacroMetric(log.previous, selectedEventCode)}
                                </span>
                                <span className="text-ex-yellow">
                                  {log.surprise ?? (isPending ? "Menunggu rilis" : "--")}
                                </span>
                                <span
                                  className={`text-right font-medium ${
                                    log.direction === "bullish"
                                      ? "text-ex-blue"
                                      : log.direction === "bearish"
                                      ? "text-ex-red"
                                      : "text-ex-muted"
                                  }`}
                                >
                                  {log.pips !== null && log.pips !== undefined
                                    ? `${reactionUsdText(log.pips)} (${log.pips > 0 ? "+" : ""}${log.pips}p)`
                                    : "--"}
                                </span>
                                <span className="text-right">
                                  {isPending ? (
                                    <Badge tone="muted">Terjadwal</Badge>
                                  ) : (
                                    <Badge tone="blue">Terverifikasi</Badge>
                                  )}
                                </span>
                              </div>
                            );
                          })
                        ) : (
                          <EmptyNote>Data studi event belum tersedia.</EmptyNote>
                        )}
                      </div>
                    </Section>
                  </DockBody>
                </>
              )}

              {/* TAB 4: KALENDER EKONOMI */}
              {activeBottomTab === "calendar" && (
                <>
                  <TabToolbar
                    title="Kalender Ekonomi (Dampak Tinggi USD)"
                    meta={
                      <div className="flex flex-wrap items-center gap-1">
                        {[
                          { id: "all", label: `Semua (${calendarEvents.length})` },
                          { id: "upcoming", label: `Mendatang (${upcomingEvents.length})` },
                          { id: "released", label: `Sudah rilis (${releasedEvents.length})` },
                        ].map((f) => (
                          <button
                            key={f.id}
                            onClick={() => setCalendarFilter(f.id as any)}
                            className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors ${
                              calendarFilter === f.id
                                ? "bg-ex-blue text-white"
                                : "text-ex-muted hover:text-ex-text hover:bg-ex-panel"
                            }`}
                          >
                            {f.label}
                          </button>
                        ))}
                      </div>
                    }
                    actions={
                      scheduledCount > 0 ? (
                        <Badge tone="yellow">{scheduledCount} menunggu rilis</Badge>
                      ) : null
                    }
                  />
                  <DockBody>
                    {visibleCalendarEvents.length > 0 ? (
                      <div className="text-xs tabular-nums">
                        <div className="grid grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_auto_auto_auto_auto] gap-3 text-ex-muted font-medium pb-2 border-b border-ex-border">
                          <span>Agenda Rilis</span>
                          <span>Waktu (UTC)</span>
                          <span className="text-right">Aktual</span>
                          <span className="text-right hidden md:block">Prediksi Model</span>
                          <span className="text-right hidden sm:block">Sebelumnya</span>
                          <span className="text-right">Status</span>
                        </div>
                        {visibleCalendarEvents.slice(0, 14).map((ev, i) => {
                          const pending = isUpcomingEvent(ev);
                          const evCodeNorm = String(ev.eventCode || ev.eventName || "").toLowerCase();
                          const matchedFc =
                            pending && eventForecasts?.forecasts
                              ? eventForecasts.forecasts.find((fc) =>
                                  evCodeNorm.includes(fc.event_code.toLowerCase()) ||
                                  (fc.event_code === "pce" && evCodeNorm.includes("pce"))
                                )
                              : null;
                          return (
                            <div
                              key={`${ev.eventName}-${ev.dateUtc}-${i}`}
                              className="grid grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_auto_auto_auto_auto] gap-3 py-2 border-b border-ex-border/40 hover:bg-ex-surface/60 items-center"
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                <span
                                  className="w-1.5 h-1.5 rounded-full bg-ex-red shrink-0"
                                  title="Dampak tinggi terhadap XAU/USD"
                                />
                                <span className="font-medium text-ex-text truncate">
                                  {ev.eventName}
                                </span>
                              </div>
                              <span className="text-ex-muted whitespace-nowrap">
                                {formatDateId(ev.dateStr, ev.dateUtc)} ·{" "}
                                {ev.timeUtcStr ??
                                  (ev.dateUtc
                                    ? `${new Date(ev.dateUtc * 1000).toISOString().slice(11, 16)} UTC`
                                    : "")}
                              </span>
                              <span className="text-right text-ex-text font-medium min-w-[68px]">
                                {ev.actual != null
                                  ? formatMacroMetric(ev.actual, ev.eventCode || ev.eventName)
                                  : "--"}
                              </span>
                              <span className="text-right hidden md:inline min-w-[110px]">
                                {matchedFc ? (
                                  <span
                                    className={`font-medium ${
                                      matchedFc.xau_impact.expected_bias === "BULLISH"
                                        ? "text-ex-blue"
                                        : matchedFc.xau_impact.expected_bias === "BEARISH"
                                        ? "text-ex-red"
                                        : "text-ex-yellow"
                                    }`}
                                    title={`XAU ${matchedFc.xau_impact.expected_bias} (${matchedFc.xau_impact.expected_median_pips >= 0 ? "+" : ""}${matchedFc.xau_impact.expected_median_pips}p)`}
                                  >
                                    {matchedFc.event_code === "nfp"
                                      ? `${Math.round(matchedFc.predicted_p50)}K`
                                      : matchedFc.event_code === "fomc"
                                      ? `${matchedFc.fomc_predicted_action ?? "HOLD"}`
                                      : `${matchedFc.predicted_p50.toFixed(2)}%`}{" "}
                                    <span className="text-[10px] text-ex-muted">
                                      (
                                      {(matchedFc.xau_impact.predicted_pips_p50 ??
                                        matchedFc.xau_impact.expected_median_pips) >= 0
                                        ? "+"
                                        : ""}
                                      {(
                                        matchedFc.xau_impact.predicted_pips_p50 ??
                                        matchedFc.xau_impact.expected_median_pips
                                      ).toFixed(1)}
                                      p)
                                    </span>
                                  </span>
                                ) : (
                                  <span className="text-ex-muted">--</span>
                                )}
                              </span>
                              <span className="text-right text-ex-muted hidden sm:inline min-w-[68px]">
                                {ev.previous != null
                                  ? formatMacroMetric(ev.previous, ev.eventCode || ev.eventName)
                                  : "--"}
                              </span>
                              <span className="text-right">
                                {pending ? (
                                  <Badge tone="yellow">Menunggu rilis</Badge>
                                ) : (
                                  <ProvenanceTag source={ev.source} isSimulated={false} />
                                )}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <EmptyNote>Tidak ada jadwal kalender pada filter ini.</EmptyNote>
                    )}
                    <Footnote>
                      Data aktual diambil dari publikasi resmi BLS dan FRED setelah jadwal rilis lewat. Untuk NFP, angka menunjukkan total tenaga kerja AS (dalam juta) dari seri BLS CES0000000001.
                    </Footnote>
                  </DockBody>
                </>
              )}

              {/* TAB 5: LAPORAN HARIAN & COT */}
              {activeBottomTab === "daily-digest" && (
                <>
                  <TabToolbar
                    title="Laporan Harian & Posisi COT"
                    meta={
                      dailyDigestData?.date ? (
                        <Badge tone="muted">{formatDateId(dailyDigestData.date)}</Badge>
                      ) : null
                    }
                    actions={
                      <>
                        <ActionButton onClick={handleCopy} title="Salin ringkasan markdown">
                          {copied ? (
                            <Check className="w-3.5 h-3.5 text-ex-blue" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                          <span className="hidden sm:inline">
                            {copied ? "Tersalin" : "Salin MD"}
                          </span>
                        </ActionButton>
                        <ActionButton
                          onClick={handleDownloadDigestMd}
                          variant="primary"
                          title="Unduh markdown"
                        >
                          <Download className="w-3.5 h-3.5" />
                          <span className="hidden sm:inline">Unduh .md</span>
                        </ActionButton>
                      </>
                    }
                  />
                  <DockBody>
                    <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,19rem)_minmax(0,1fr)] gap-6">
                      <Section first label="Posisi institusional CFTC COT">
                        {cotData ? (
                          (() => {
                            const longCount = Number(cotData.nonCommercialLong ?? 0);
                            const shortCount = Number(cotData.nonCommercialShort ?? 0);
                            const totalSide = longCount + shortCount;
                            const longShare =
                              totalSide > 0 ? Math.round((longCount / totalSide) * 100) : 50;
                            return (
                              <div>
                                <DataRow
                                  label="Net non-komersial"
                                  tone={cotData.netPosition >= 0 ? "blue" : "red"}
                                  bold
                                >
                                  {cotData.netPosition > 0 ? "+" : ""}
                                  {cotData.netPosition.toLocaleString("id-ID")} kontrak
                                </DataRow>
                                <DataRow
                                  label="Perubahan mingguan"
                                  tone={cotData.changeNet >= 0 ? "blue" : "red"}
                                  bold
                                >
                                  {cotData.changeNet > 0 ? "+" : ""}
                                  {cotData.changeNet.toLocaleString("id-ID")}
                                </DataRow>
                                {totalSide > 0 && (
                                  <div className="py-2 border-b border-ex-border/40 space-y-1.5">
                                    <div className="flex items-center justify-between text-[11px] tabular-nums">
                                      <span className="text-ex-blue">
                                        Long {longCount.toLocaleString("id-ID")} ({longShare}%)
                                      </span>
                                      <span className="text-ex-red">
                                        Short {shortCount.toLocaleString("id-ID")} ({100 - longShare}%)
                                      </span>
                                    </div>
                                    <div className="h-1.5 rounded-full bg-ex-red/40 overflow-hidden">
                                      <div
                                        className="h-full bg-ex-blue rounded-full"
                                        style={{ width: `${longShare}%` }}
                                      />
                                    </div>
                                  </div>
                                )}
                                <DataRow label="Tanggal laporan">
                                  {formatDateId(cotData.reportDate)}
                                </DataRow>
                                <Footnote>
                                  Laporan mingguan CFTC Commitments of Traders (Futures Only).
                                </Footnote>
                                <div className="mt-3">
                                  <ActionButton onClick={handleDownloadCotCsv}>
                                    <FileSpreadsheet className="w-3.5 h-3.5 text-ex-muted" />
                                    Ekspor CSV COT
                                  </ActionButton>
                                </div>
                              </div>
                            );
                          })()
                        ) : (
                          <EmptyNote>Laporan CFTC belum tersedia saat ini.</EmptyNote>
                        )}
                      </Section>

                      <Section
                        first
                        label="Ringkasan pasar harian (7 hari)"
                        className="lg:border-t-0 lg:mt-0 lg:pt-0 lg:border-l lg:border-ex-border lg:pl-6"
                        aside={
                          dailyDigestData?.priceSummary?.sourceLabel ? (
                            <Badge tone={dailyDigestData.priceSummary.source === "deriv-cfd" ? "blue" : "muted"}>
                              {dailyDigestData.priceSummary.sourceLabel}
                            </Badge>
                          ) : (
                            <FileText className="w-3.5 h-3.5 text-ex-muted" />
                          )
                        }
                      >
                        {dailyDigestData?.priceSummary ? (
                          <div className="space-y-4">
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                              <Stat
                                label="Close H1 terakhir"
                                value={`$${dailyDigestData.priceSummary.latestClose.toFixed(2)}`}
                                size="lg"
                                sub={formatIsoShortUtc(dailyDigestData.priceSummary.latestTimeUtc)}
                              />
                              <Stat
                                label="Perubahan 7 hari"
                                value={`${dailyDigestData.priceSummary.changePct7d >= 0 ? "+" : ""}${dailyDigestData.priceSummary.changePct7d.toFixed(2)}%`}
                                tone={dailyDigestData.priceSummary.changePct7d >= 0 ? "blue" : "red"}
                                size="lg"
                                sub={`Dari $${dailyDigestData.priceSummary.open7d.toFixed(2)}`}
                              />
                              <Stat
                                label="Rentang 7 hari"
                                value={`$${dailyDigestData.priceSummary.low7d.toFixed(0)}–$${dailyDigestData.priceSummary.high7d.toFixed(0)}`}
                                size="lg"
                                sub={`$${dailyDigestData.priceSummary.low7d.toFixed(2)} s.d. $${dailyDigestData.priceSummary.high7d.toFixed(2)}`}
                              />
                            </div>

                            {Array.isArray(dailyDigestData.calendarEvents) &&
                              dailyDigestData.calendarEvents.length > 0 && (
                                <div className="pt-3 border-t border-ex-border/60">
                                  <div className="text-xs font-medium text-ex-text mb-2">
                                    Agenda &amp; rilis makro terdekat
                                  </div>
                                  <div className="space-y-1">
                                    {dailyDigestData.calendarEvents.slice(0, 6).map((ev: any, idx: number) => (
                                      <DataRow
                                        key={idx}
                                        label={`${formatDateId(ev.dateStr, ev.dateUtc)} · ${ev.eventName}`}
                                        tone={ev.isFuture || ev.actual == null ? "yellow" : "text"}
                                      >
                                        {ev.isFuture || ev.actual == null
                                          ? `Terjadwal (${ev.timeUtcStr ?? ""})`
                                          : `Aktual ${formatMacroMetric(ev.actual, ev.eventCode || ev.eventName)}${
                                              ev.previous != null
                                                ? ` (sblm ${formatMacroMetric(ev.previous, ev.eventCode || ev.eventName)})`
                                                : ""
                                            }`}
                                      </DataRow>
                                    ))}
                                  </div>
                                </div>
                              )}
                          </div>
                        ) : dailyDigestContent ? (
                          <div className="text-xs whitespace-pre-wrap break-words leading-relaxed text-ex-text/90">
                            {dailyDigestContent}
                          </div>
                        ) : (
                          <EmptyNote>Menunggu laporan harian dari API...</EmptyNote>
                        )}
                      </Section>
                    </div>
                  </DockBody>
                </>
              )}

              {/* TAB 6: PANDUAN INDIKATOR */}
              {activeBottomTab === "belajar" && (
                <>
                  <TabToolbar title="Panduan Indikator Teknikal" />
                  <DockBody>
                    <IndicatorLearnPanel active={effectiveIndicators} />
                    <Footnote>
                      Materi edukatif ini membantu memahami indikator pada grafik dan bukan merupakan saran transaksi.
                    </Footnote>
                  </DockBody>
                </>
              )}
            </div>
          )}
        </div>
        </div>

        {agentOpen && (
          <div
            onClick={() => setAgentOpen(false)}
            className="fixed inset-0 top-12 bg-black/45 z-30 md:hidden"
          />
        )}

        <aside
          className={`fixed md:static top-12 bottom-0 right-0 z-40 shrink-0 bg-ex-surface border-l border-ex-border overflow-hidden transition-[width,transform,opacity] duration-200 ease-out select-text ${
            agentOpen
              ? "w-full sm:w-[420px] xl:w-[450px] translate-x-0 opacity-100"
              : "w-full sm:w-[420px] md:w-0 translate-x-full md:translate-x-0 opacity-0 pointer-events-none border-l-0"
          }`}
          aria-hidden={!agentOpen}
        >
          <div className="w-full sm:w-[420px] xl:w-[450px] h-full flex flex-col">
            <AgentPanel
              onClose={() => {
                setAgentOpen(false);
                try {
                  localStorage.setItem("xau_terminal_agent_open", "false");
                } catch {}
              }}
            />
          </div>
        </aside>
      </div>
    </div>
  );
}
