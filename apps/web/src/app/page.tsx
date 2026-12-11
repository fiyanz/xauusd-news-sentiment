"use client";

import React, { useState, useEffect, useRef, useCallback, useMemo } from "react";
import {
  CHART_VIEW_STORAGE_KEY,
  DEFAULT_CHART_VIEW,
  DEFAULT_INDICATORS,
  INDICATORS_STORAGE_KEY,
  type ChartViewSettings,
  type IndicatorToggles,
} from "../lib/indicators";
import {
  computeDayChangePct,
  createSseFeedController,
  type LiveTick,
} from "../lib/market-feed";
import {
  UI_THEME_STORAGE_KEY,
  isUiTheme,
  type UiTheme,
} from "../lib/theme";
import ChartViewPicker from "../components/chart-view-picker";
import IndicatorLearnPanel from "../components/indicator-learn";
import IndicatorPicker from "../components/indicator-picker";
import ThemePicker from "../components/theme-picker";
import NewsPanel from "../components/news-panel";
import AgentPanel, { type AgentSidebarView } from "../components/agent-panel";
import EventForecastPanel from "../components/event-forecast-panel";
import EventStudyPanel from "../components/event-study-panel";
import MacroCalendarPanel from "../components/macro-calendar-panel";
import DailyReportPanel from "../components/daily-report-panel";
import TradeHistoryPanel from "../components/trade-history-panel";
import AgendaImpactPill from "../components/agenda-impact-pill";
import type { EVDecisionReport, EventForecastBundleResponse, TradeProposal } from "@repo/types";
import { activeSessions } from "../lib/sessions";
import { buildTradeHistoryCsv, deriveOpenPositions } from "../lib/trade-positions";
import dynamic from "next/dynamic";
import { Activity, Bot, ChevronDown, RefreshCw } from "lucide-react";
import { Badge } from "../components/dock-ui";

// Dynamically import chart canvas with SSR disabled
const MarketChart = dynamic(
  () => import("../components/market-chart").then((mod) => mod.MarketChart),
  {
    ssr: false,
    loading: () => (
      <div className="flex-1 flex items-center justify-center text-ui-ink-secondary font-mono text-xs bg-ui-canvas">
        Loading Market Canvas Engine...
      </div>
    ),
  }
);

const DOCK_MIN = 110;
const DOCK_DEFAULT = 320;
const DOCK_STORAGE_KEY = "xau_terminal_dock_height";
const CHART_MIN = 180;
const CHROME_H = 48;

const AGENT_WIDTH_MIN = 280;
const AGENT_WIDTH_DEFAULT = 360;
const AGENT_WIDTH_MAX = 640;
const AGENT_WIDTH_STORAGE_KEY = "xau_terminal_agent_width";

function clampAgentWidth(w: number, max: number) {
  return Math.min(Math.max(Math.round(w), AGENT_WIDTH_MIN), Math.max(AGENT_WIDTH_MIN, max));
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

function shortForecastLabel(code: string): string {
  if (code === "pce") return "Core PCE";
  return code.toUpperCase();
}

function formatModelClock(raw: string | null | undefined): string {
  if (!raw) return "--";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return "--";
  const diffMin = Math.max(0, Math.floor((Date.now() - d.getTime()) / 60_000));
  if (diffMin < 1) return "now";
  if (diffMin < 60) return `${diffMin}m ago`;
  const wib = new Date(d.getTime() + 7 * 3600_000);
  return `${wib.toISOString().slice(11, 16)} WIB`;
}

function clampDock(h: number, max: number) {
  return Math.min(Math.max(Math.round(h), DOCK_MIN), Math.max(DOCK_MIN, max));
}

export default function MarketTradingTerminal() {
  const [mounted, setMounted] = useState(false);
  const [uiTheme, setUiTheme] = useState<UiTheme>("dark");
  const [activeBottomTab, setActiveBottomTab] = useState<
    | "ai-intel"
    | "news"
    | "event-study"
    | "calendar"
    | "daily-digest"
    | "trade-history"
    | "belajar"
  >("ai-intel");
  const [agentOpen, setAgentOpen] = useState(false);
  const [agentView, setAgentView] = useState<AgentSidebarView>("chat");
  const [evDecision, setEvDecision] = useState<EVDecisionReport | null>(null);
  const [dockCollapsed, setDockCollapsed] = useState(false);
  const [activeTf, setActiveTf] = useState("1h");
  const [copied, setCopied] = useState(false);

  // Dock resizable
  const [dockHeight, setDockHeight] = useState(DOCK_DEFAULT);
  const [isDragging, setIsDragging] = useState(false);
  const dockHeightRef = useRef(DOCK_DEFAULT);
  const dragStateRef = useRef<{ startY: number; startH: number } | null>(null);
  dockHeightRef.current = dockHeight;

  const dockMax = useCallback(() => {
    if (typeof window === "undefined") return 900 - CHROME_H - CHART_MIN;
    const effChrome = window.innerWidth < 1536 ? 76 : CHROME_H;
    return Math.max(DOCK_MIN, window.innerHeight - effChrome - CHART_MIN);
  }, []);

  // Agent sidebar resizable
  const [agentWidth, setAgentWidth] = useState(AGENT_WIDTH_DEFAULT);
  const [isDraggingAgent, setIsDraggingAgent] = useState(false);
  const agentWidthRef = useRef(AGENT_WIDTH_DEFAULT);
  const agentDragRef = useRef<{ startX: number; startW: number } | null>(null);
  agentWidthRef.current = agentWidth;

  const agentWidthMax = useCallback(() => {
    if (typeof window === "undefined") return AGENT_WIDTH_MAX;
    return Math.min(
      AGENT_WIDTH_MAX,
      Math.max(AGENT_WIDTH_MIN, window.innerWidth - 340)
    );
  }, []);

  // Live API States
  const [liveTick, setLiveTick] = useState<LiveTick | null>(null);
  const [livePrice, setLivePrice] = useState<{
    price: number;
    isSimulated: boolean;
  } | null>(null);
  const [dayChange, setDayChange] = useState<{ pct: number; deltaUsd: number | null } | null>(null);
  const [calendarEvents, setCalendarEvents] = useState<any[]>([]);
  const [calendarFilter, setCalendarFilter] = useState<"all" | "upcoming" | "released">("all");
  const [selectedEventCode, setSelectedEventCode] = useState<
    "cpi" | "nfp" | "fomc" | "pce"
  >("fomc");
  const selectedEventCodeRef = useRef(selectedEventCode);
  selectedEventCodeRef.current = selectedEventCode;
  const [forecastEventCode, setForecastEventCode] = useState<string>("");
  const userPickedEventRef = useRef(false);
  const [eventStudyData, setEventStudyData] = useState<any>(null);
  const [dailyDigestData, setDailyDigestData] = useState<any>(null);
  const [dailyDigestContent, setDailyDigestContent] = useState<string>("");
  const [cotData, setCotData] = useState<any>(null);
  const [eventForecasts, setEventForecasts] = useState<EventForecastBundleResponse | null>(null);
  const [refreshingForecasts, setRefreshingForecasts] = useState(false);
  const [trades, setTrades] = useState<TradeProposal[]>([]);
  const [closingTradeId, setClosingTradeId] = useState<string | null>(null);
  const [syncingTrades, setSyncingTrades] = useState(false);
  const lastSseAtRef = useRef<number>(0);

  const [chartIndicators, setChartIndicators] = useState<IndicatorToggles>(DEFAULT_INDICATORS);
  const [chartView, setChartView] = useState<ChartViewSettings>(DEFAULT_CHART_VIEW);

  const handleThemeChange = useCallback((next: UiTheme) => {
    setUiTheme(next);
    document.documentElement.dataset.ui = next;
    try {
      localStorage.setItem(UI_THEME_STORAGE_KEY, next);
    } catch {}
  }, []);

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
      localStorage.removeItem("xau_indicators");
      const savedTheme = localStorage.getItem(UI_THEME_STORAGE_KEY);
      if (isUiTheme(savedTheme)) {
        setUiTheme(savedTheme);
        document.documentElement.dataset.ui = savedTheme;
      } else {
        document.documentElement.dataset.ui = "dark";
      }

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

      const savedAgent = localStorage.getItem("xau_terminal_agent_open");
      if (savedAgent !== null) {
        setAgentOpen(savedAgent === "true");
      } else if (window.matchMedia("(min-width: 1280px)").matches) {
        setAgentOpen(true);
      }

      const savedAgentW = localStorage.getItem(AGENT_WIDTH_STORAGE_KEY);
      if (savedAgentW) {
        const parsedW = Number(savedAgentW);
        if (Number.isFinite(parsedW)) {
          const maxW = Math.min(
            AGENT_WIDTH_MAX,
            Math.max(AGENT_WIDTH_MIN, window.innerWidth - 340)
          );
          setAgentWidth(clampAgentWidth(parsedW, maxW));
        }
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

  const fetchEventStudy = useCallback(async (code: string) => {
    try {
      let res = await fetch(`/api/market/event-study?code=${encodeURIComponent(code)}`, {
        cache: "no-store",
        signal: AbortSignal.timeout(12_000),
      }).catch(() => null);
      if (!res || !res.ok) {
        res = await fetch(`/api/v1/analytics/event-study/${encodeURIComponent(code)}`, {
          cache: "no-store",
          signal: AbortSignal.timeout(6_000),
        }).catch(() => null);
      }
      if (res && res.ok) {
        const json = await res.json();
        setEventStudyData(json.status === "unavailable" ? null : json);
      }
    } catch {}
  }, []);

  const handleDownloadFile = (filename: string, content: string, mimeType: string) => {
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

  const handleDownloadTradesCsv = () => {
    if (trades.length === 0) return;
    const content = buildTradeHistoryCsv(trades);
    handleDownloadFile(
      `deriv_demo_trade_history_${new Date().toISOString().slice(0, 10)}.csv`,
      content,
      "text/csv;charset=utf-8;"
    );
  };

  useEffect(() => {
    setMounted(true);

    try {
      const savedTf = localStorage.getItem("xau_terminal_tf");
      if (savedTf) setActiveTf(savedTf);
      const savedTab = localStorage.getItem("xau_terminal_bottom_tab");
      if (savedTab) setActiveBottomTab(savedTab as any);
      const savedDock = localStorage.getItem("xau_terminal_dock_collapsed");
      if (savedDock !== null) {
        setDockCollapsed(savedDock === "true");
      } else if (window.matchMedia("(max-width: 767px)").matches) {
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

    let apiFetchInFlight = false;

    async function fetchApiData() {
      if (apiFetchInFlight) return;
      apiFetchInFlight = true;
      try {
        const fetchLatestPriceFallback = async () => {
          if (Date.now() - lastSseAtRef.current <= 15_000) return;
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
        };

        const fetchDayChange = async () => {
          const dhRes = await fetch("/api/market/xauusd-candles?tf=1h&limit=48", {
            cache: "no-store",
            signal: AbortSignal.timeout(8000),
          }).catch(() => null);
          if (dhRes && dhRes.ok) {
            const dh = await dhRes.json();
            const rows: Array<{ timestampUtc: number; open: number; close: number }> = dh.data || [];
            const dayPct = computeDayChangePct(rows);
            if (dayPct) {
              const nowSec = Math.floor(Date.now() / 1000);
              const dayStartSec = Math.floor(nowSec / 86400) * 86400;
              const openRow = rows.find((r) => r.timestampUtc >= dayStartSec) ?? rows[0];
              const lastRow = rows[rows.length - 1];
              const deltaUsd =
                openRow && lastRow && Number.isFinite(openRow.open) && Number.isFinite(lastRow.close)
                  ? lastRow.close - openRow.open
                  : null;
              setDayChange({ pct: dayPct.pct, deltaUsd });
            }
          }
        };

        const fetchCalendar = async () => {
          let calData: any = null;
          const calRes = await fetch("/api/market/calendar?days=90", {
            cache: "no-store",
          }).catch(() => null);
          if (calRes && calRes.ok) {
            calData = await calRes.json().catch(() => null);
          }
          if (!calData || calData.status !== "ok" || !Array.isArray(calData.events) || calData.events.length === 0) {
            const fallbackRes = await fetch("/api/v1/calendar/upcoming", {
              cache: "no-store",
              signal: AbortSignal.timeout(8000),
            }).catch(() => null);
            if (fallbackRes && fallbackRes.ok) {
              calData = await fallbackRes.json().catch(() => null);
            }
          }
          if (calData && Array.isArray(calData.events) && calData.events.length > 0) {
            const evs = calData.events;
            setCalendarEvents(evs);
            if (!userPickedEventRef.current) {
              const validCodes = new Set(["cpi", "nfp", "fomc", "pce"]);
              const nowSecSel = Math.floor(Date.now() / 1000);
              const recentReleased = evs
                .filter(
                  (e: any) =>
                    validCodes.has(String(e.eventCode || "").toLowerCase()) &&
                    (e.dateUtc ?? 0) <= nowSecSel &&
                    (e.dateUtc ?? 0) >= nowSecSel - 36 * 3600
                )
                .sort((a: any, b: any) => (b.dateUtc ?? 0) - (a.dateUtc ?? 0))[0];
              const nextUpcoming = evs
                .filter(
                  (e: any) =>
                    (e.isFuture === true || (e.actual == null && (e.dateUtc ?? 0) >= nowSecSel - 7200)) &&
                    validCodes.has(String(e.eventCode || "").toLowerCase())
                )
                .sort((a: any, b: any) => (a.dateUtc ?? 0) - (b.dateUtc ?? 0))[0];
              const autoTarget = recentReleased ?? nextUpcoming;
              if (autoTarget) {
                setSelectedEventCode(
                  String(autoTarget.eventCode).toLowerCase() as "cpi" | "nfp" | "fomc" | "pce"
                );
              }
            }
          }
        };

        const fetchDigest = async () => {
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
            const cotRes = await fetch("/api/v1/reports/cot/latest", {
              signal: AbortSignal.timeout(4000),
            }).catch(() => null);
            if (cotRes && cotRes.ok) {
              const cot = await cotRes.json();
              setCotData(cot.status === "ok" && cot.report ? cot.report : null);
            }
          }
        };

        const fetchForecasts = async () => {
          const evFcRes = await fetch("/api/v1/analytics/event-forecasts", {
            cache: "no-store",
            signal: AbortSignal.timeout(12_000),
          }).catch(() => null);
          if (evFcRes && evFcRes.ok) {
            const ef = (await evFcRes.json()) as EventForecastBundleResponse;
            if (ef.status === "ok") {
              setEventForecasts(ef);
              setForecastEventCode((prev) =>
                prev && ef.forecasts.some((f) => f.event_code === prev)
                  ? prev
                  : ef.forecasts[0]?.event_code ?? ""
              );
            } else {
              setEventForecasts(null);
            }
          }
        };

        const fetchTrades = async () => {
          const tradesRes = await fetch("/api/agent/trades?limit=50", {
            cache: "no-store",
            signal: AbortSignal.timeout(6000),
          }).catch(() => null);
          if (tradesRes && tradesRes.ok) {
            const tJson = await tradesRes.json();
            if (Array.isArray(tJson?.trades)) {
              const list = tJson.trades as TradeProposal[];
              setTrades(list);
              if (list.some((t) => t.status === "open")) {
                void fetch("/api/agent/trades/sync", {
                  method: "POST",
                  signal: AbortSignal.timeout(15_000),
                })
                  .then((r) => (r.ok ? r.json() : null))
                  .then((syncJson) => {
                    if (Array.isArray(syncJson?.trades)) {
                      setTrades(syncJson.trades as TradeProposal[]);
                    }
                  })
                  .catch(() => null);
              }
            }
          }
        };

        await Promise.allSettled([
          fetchLatestPriceFallback(),
          fetchDayChange(),
          fetchCalendar(),
          fetchDigest(),
          fetchForecasts(),
          fetchTrades(),
          fetchEventStudy(selectedEventCodeRef.current),
        ]);
      } catch {
        // Quiet network retry
      } finally {
        apiFetchInFlight = false;
      }
    }

    void fetchApiData();
    const interval = setInterval(fetchApiData, 60_000);

    return () => {
      feedController.stop();
      clearInterval(interval);
    };
  }, [fetchEventStudy]);

  useEffect(() => {
    void fetchEventStudy(selectedEventCode);
  }, [selectedEventCode, fetchEventStudy]);

  useEffect(() => {
    const onResize = () => {
      setDockHeight((h) => clampDock(h, dockMax()));
      setAgentWidth((w) => clampAgentWidth(w, agentWidthMax()));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [dockMax, agentWidthMax]);

  useEffect(() => {
    if (!isDraggingAgent) return;
    const onMove = (e: PointerEvent) => {
      const st = agentDragRef.current;
      if (!st) return;
      const delta = st.startX - e.clientX;
      setAgentWidth(clampAgentWidth(st.startW + delta, agentWidthMax()));
    };
    const onUp = () => {
      setIsDraggingAgent(false);
      agentDragRef.current = null;
      try {
        localStorage.setItem(AGENT_WIDTH_STORAGE_KEY, String(agentWidthRef.current));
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
  }, [isDraggingAgent, agentWidthMax]);

  const onAgentResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!agentOpen) return;
    e.preventDefault();
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch {}
    agentDragRef.current = { startX: e.clientX, startW: agentWidthRef.current };
    setIsDraggingAgent(true);
  };

  const resetAgentWidth = () => {
    const clamped = clampAgentWidth(AGENT_WIDTH_DEFAULT, agentWidthMax());
    setAgentWidth(clamped);
    try {
      localStorage.setItem(AGENT_WIDTH_STORAGE_KEY, String(clamped));
    } catch {}
  };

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

  const resetDockHeight = () => {
    const clamped = clampDock(DOCK_DEFAULT, dockMax());
    setDockHeight(clamped);
    try {
      localStorage.setItem(DOCK_STORAGE_KEY, String(clamped));
    } catch {}
  };

  const handleCopy = () => {
    navigator.clipboard?.writeText(dailyDigestContent || "Ringkasan Pasar Emas XAUUSD");
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleRefreshEventForecasts = useCallback(async () => {
    setRefreshingForecasts(true);
    try {
      const res = await fetch("/api/v1/analytics/event-forecasts/refresh?fast=true", {
        method: "POST",
        signal: AbortSignal.timeout(30_000),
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
    setDockCollapsed(false);
    try {
      localStorage.setItem("xau_terminal_bottom_tab", tab);
      localStorage.setItem("xau_terminal_dock_collapsed", "false");
    } catch {}
  };

  const handleTradeAction = useCallback(
    async (tradeId: string, action: "approve" | "reject" | "close") => {
      setClosingTradeId(tradeId);
      try {
        const res = await fetch(
          `/api/agent/trades/${encodeURIComponent(tradeId)}/${action}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({}),
          }
        );
        const json = await res.json().catch(() => null);
        if (json?.trade) {
          const updated = json.trade as TradeProposal;
          setTrades((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
        }
      } finally {
        setClosingTradeId(null);
      }
    },
    []
  );

  const handleClosePosition = useCallback(
    (tradeId: string) => handleTradeAction(tradeId, "close"),
    [handleTradeAction]
  );

  const handleSyncTrades = useCallback(async () => {
    setSyncingTrades(true);
    try {
      const syncRes = await fetch("/api/agent/trades/sync", {
        method: "POST",
        signal: AbortSignal.timeout(15_000),
      }).catch(() => null);
      if (syncRes && syncRes.ok) {
        const syncJson = await syncRes.json().catch(() => null);
        if (Array.isArray(syncJson?.trades)) {
          setTrades(syncJson.trades as TradeProposal[]);
          return;
        }
      }
      const listRes = await fetch("/api/agent/trades?limit=50", {
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      }).catch(() => null);
      if (listRes && listRes.ok) {
        const listJson = await listRes.json().catch(() => null);
        if (Array.isArray(listJson?.trades)) {
          setTrades(listJson.trades as TradeProposal[]);
        }
      }
    } finally {
      setSyncingTrades(false);
    }
  }, []);

  const openPositions = useMemo(() => deriveOpenPositions(trades), [trades]);

  const effectiveIndicators = useMemo<IndicatorToggles>(
    () => ({
      ...chartIndicators,
      rsi: chartView.showRsi,
    }),
    [chartIndicators, chartView.showRsi]
  );

  const chartSignalLevels = useMemo(
    () =>
      agentOpen && agentView === "signals" && evDecision
        ? {
            entry: evDecision.entryPrice,
            stopLoss: evDecision.stopLoss,
            takeProfit: evDecision.takeProfit,
          }
        : null,
    [
      agentOpen,
      agentView,
      evDecision,
    ]
  );

  if (!mounted) {
    return <div className="h-screen bg-ui-canvas" suppressHydrationWarning />;
  }

  const tabs: { id: typeof activeBottomTab; full: string; short: string }[] = [
    { id: "ai-intel", full: "Event Prediction", short: "Predict" },
    { id: "news", full: "News & Impact", short: "News" },
    { id: "event-study", full: "Event Study", short: "Study" },
    { id: "calendar", full: "Macro Calendar", short: "Calendar" },
    { id: "daily-digest", full: "Daily Report", short: "Report" },
    { id: "trade-history", full: "Trade History", short: "Trades" },
    { id: "belajar", full: "Guide", short: "Guide" },
  ];

  const nowSecUi = Math.floor(Date.now() / 1000);
  const isUpcomingEvent = (e: any) =>
    e.isFuture === true || (e.actual == null && (e.dateUtc ?? 0) >= nowSecUi - 7200);

  const upcomingEvents = [...calendarEvents]
    .filter(isUpcomingEvent)
    .sort((a, b) => (a.dateUtc ?? 0) - (b.dateUtc ?? 0));
  const releasedEvents = [...calendarEvents]
    .filter((e) => !isUpcomingEvent(e))
    .sort((a, b) => (b.dateUtc ?? 0) - (a.dateUtc ?? 0));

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
          ? `${String(new Date((nextEv.dateUtc + 7 * 3600) * 1000).getUTCDate()).padStart(2, "0")} ${
              BULAN_ID[new Date((nextEv.dateUtc + 7 * 3600) * 1000).getUTCMonth()] ?? ""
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

  const currentSessions = activeSessions(new Date().getUTCHours()).filter((s) => s.active);
  const marketStatusText =
    currentSessions.length > 0 ? currentSessions[0]!.label : "Market Open";

  return (
    <div
      className={`flex flex-col h-screen select-none bg-ui-canvas text-ui-ink font-sans overflow-hidden ${
        isDragging ? "cursor-row-resize" : isDraggingAgent ? "cursor-col-resize" : ""
      }`}
      suppressHydrationWarning
    >
      {/* Top Bar — Aurum Institutional Minimalist */}
      <header className="relative z-50 min-h-12 shrink-0 border-b border-ui-border-subtle bg-ui-surface flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-3 sm:px-4 py-1.5 text-xs">
        {/* Left: Brand + Symbol + Live Price */}
        <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
          <div className="flex items-center gap-2 shrink-0">
            <span className="w-6 h-6 rounded-md bg-ui-elevated border border-ui-border flex items-center justify-center text-ui-ink">
              <Activity className="w-3.5 h-3.5" />
            </span>
            <span className="font-semibold text-ui-ink text-sm tracking-tight hidden sm:inline">
              Aurum
            </span>
          </div>

          <div className="inline-flex items-center gap-1.5 rounded-lg border border-ui-border bg-ui-elevated px-2.5 py-1 text-xs shrink-0">
            <span className="font-semibold text-ui-ink">XAU/USD</span>
            <span className="text-ui-ink-muted hidden sm:inline">Spot</span>
          </div>

          <div className="flex items-baseline gap-2 font-mono tabular-nums shrink-0">
            <span className="text-sm sm:text-[15px] font-semibold text-ui-ink">
              {livePrice ? `$${livePrice.price.toFixed(2)}` : "--"}
            </span>
            {dayChange && (
              <span
                className={`text-[11px] font-medium ${
                  dayChange.pct >= 0 ? "text-ui-bull" : "text-ui-bear"
                }`}
                title="Perubahan intraday sejak pembukaan hari UTC"
              >
                {dayChange.deltaUsd !== null
                  ? `${dayChange.deltaUsd >= 0 ? "+" : "-"}$${Math.abs(
                      dayChange.deltaUsd
                    ).toFixed(2)} `
                  : ""}
                ({dayChange.pct >= 0 ? "+" : ""}
                {dayChange.pct.toFixed(2)}%)
              </span>
            )}
          </div>

          {livePrice?.isSimulated && (
            <Badge tone="red" title="Simulasi mikro di sekitar harga nyata terakhir.">
              Simulasi
            </Badge>
          )}
        </div>

        {/* Center: Non-ambiguous Agenda Pill */}
        {eventForecasts?.next_primary_event && (
          <div className="order-3 2xl:order-2 w-full 2xl:w-auto flex items-center min-w-0">
            <AgendaImpactPill
              event={eventForecasts.next_primary_event}
              onSelect={() => {
                setForecastEventCode(eventForecasts.next_primary_event!.event_code);
                selectTab("ai-intel");
              }}
            />
          </div>
        )}

        {/* Right: TF Switcher + Pickers + Status + Hermes AI */}
        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0 ml-auto 2xl:order-3">
          <div className="flex items-center bg-ui-canvas border border-ui-border-subtle rounded-lg p-0.5 shrink-0">
            {["15m", "30m", "1h", "4h"].map((tf) => (
              <button
                key={tf}
                type="button"
                onClick={() => {
                  setActiveTf(tf);
                  try {
                    localStorage.setItem("xau_terminal_tf", tf);
                  } catch {}
                }}
                className={`px-2 py-0.5 text-[11px] font-mono font-medium rounded-md transition-colors ${
                  activeTf === tf
                    ? "bg-ui-elevated text-ui-ink font-semibold"
                    : "text-ui-ink-secondary hover:text-ui-ink"
                }`}
              >
                {tf}
              </button>
            ))}
          </div>

          <IndicatorPicker value={chartIndicators} onChange={handleIndicatorsChange} />
          <ChartViewPicker value={chartView} onChange={handleChartViewChange} />
          <ThemePicker value={uiTheme} onChange={handleThemeChange} />

          <span
            title={`Sesi aktif: ${
              currentSessions.map((s) => `${s.label} (${s.rangeUtc})`).join(", ") || "24/5 CFD"
            }`}
            className="hidden xl:inline-flex items-center gap-1.5 px-2 text-[11px] text-ui-ink-secondary whitespace-nowrap"
          >
            <span className="w-1.5 h-1.5 rounded-full bg-ui-bull" />
            <span>{marketStatusText}</span>
          </span>

          <button
            type="button"
            onClick={toggleAgentDrawer}
            aria-expanded={agentOpen}
            title="Buka/Tutup panel Hermes AI"
            className={`inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg border text-xs font-medium transition-colors whitespace-nowrap ${
              agentOpen
                ? "bg-ui-elevated border-ui-border text-ui-ink"
                : "bg-ui-canvas/80 border-ui-border-subtle text-ui-ink-secondary hover:text-ui-ink hover:bg-ui-hover"
            }`}
          >
            <Bot className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Hermes AI</span>
          </button>
        </div>
      </header>

      {/* Main Workspace: Left Column (Chart + Dock) + Right Hermes AI Drawer */}
      <div className="flex-1 flex min-w-0 min-h-0 relative overflow-hidden">
        <div className="flex-1 flex flex-col min-w-0 min-h-0 bg-ui-canvas relative overflow-hidden">
          <div className="flex-1 relative min-h-0 flex flex-col overflow-hidden">
            <MarketChart
              timeframe={activeTf}
              indicators={effectiveIndicators}
              viewSettings={chartView}
              externalTick={liveTick}
              useExternalStream
              theme={uiTheme}
              signalLevels={chartSignalLevels}
              openPositions={openPositions}
              onClosePosition={handleClosePosition}
              closingTradeId={closingTradeId}
            />
          </div>

          {/* Bottom Dock — Resizable with clean Aurum Workspace Control Bar */}
          <div
            className="relative shrink-0 min-h-0 border-t border-ui-border bg-ui-surface flex flex-col z-20"
            style={{ height: dockCollapsed ? undefined : dockHeight }}
          >
            {!dockCollapsed && (
              <div
                onPointerDown={onResizePointerDown}
                onDoubleClick={resetDockHeight}
                role="separator"
                aria-orientation="horizontal"
                aria-label="Resize dock"
                aria-valuenow={dockHeight}
                aria-valuemin={DOCK_MIN}
                title="Drag naik/turun untuk menyesuaikan tinggi chart & dock (klik 2× untuk reset)"
                className="absolute -top-[4px] left-0 right-0 h-[9px] cursor-row-resize z-30 group flex items-center justify-center touch-none"
              >
                <div
                  className={`h-[2px] w-full transition-colors ${
                    isDragging ? "bg-ui-ink" : "bg-transparent group-hover:bg-ui-ink-muted/60"
                  }`}
                />
                <span
                  className={`absolute w-10 h-[3px] rounded-full transition-colors ${
                    isDragging ? "bg-ui-ink" : "bg-ui-border group-hover:bg-ui-ink-secondary"
                  }`}
                />
              </div>
            )}

            {/* Workspace Control Bar (6 Aurum Tabs + Right Contextual Controls) */}
            <div className="min-h-10 shrink-0 border-b border-ui-border-subtle flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 sm:px-4 bg-ui-surface text-xs">
              <div className="flex items-center gap-4 sm:gap-5 min-w-0 overflow-x-auto dock-scroll">
                {tabs.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => selectTab(t.id)}
                    className={`py-2.5 font-medium text-xs border-b-2 transition-colors whitespace-nowrap ${
                      activeBottomTab === t.id
                        ? "text-ui-ink border-ui-ink font-semibold"
                        : "text-ui-ink-secondary border-transparent hover:text-ui-ink"
                    }`}
                  >
                    <span className="hidden xl:inline">{t.full}</span>
                    <span className="xl:hidden">{t.short}</span>
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-2 ml-auto shrink-0">
                {activeBottomTab === "ai-intel" && eventForecasts?.forecasts && (
                  <>
                    <div className="hidden sm:inline-flex items-center rounded-lg border border-ui-border bg-ui-canvas p-0.5">
                      {eventForecasts.forecasts.map((fc) => {
                        const isSel =
                          (forecastEventCode || eventForecasts.forecasts[0]?.event_code) ===
                          fc.event_code;
                        return (
                          <button
                            key={fc.event_code}
                            type="button"
                            onClick={() => setForecastEventCode(fc.event_code)}
                            className={`px-2 py-0.5 text-[11px] font-medium rounded-md transition-colors ${
                              isSel
                                ? "bg-ui-elevated text-ui-ink"
                                : "text-ui-ink-secondary hover:text-ui-ink"
                            }`}
                          >
                            {shortForecastLabel(fc.event_code)}
                          </button>
                        );
                      })}
                    </div>

                    <button
                      type="button"
                      onClick={() => void handleRefreshEventForecasts()}
                      disabled={refreshingForecasts}
                      title="Hitung ulang prediksi event makro & skenario XAU/USD"
                      className="inline-flex items-center gap-1.5 rounded-lg border border-ui-border bg-ui-canvas px-2 py-1 text-[11px] font-mono text-ui-ink-secondary hover:text-ui-ink disabled:opacity-40 transition-colors"
                    >
                      <RefreshCw
                        className={`w-3 h-3 ${refreshingForecasts ? "animate-spin" : ""}`}
                      />
                      <span>{formatModelClock(eventForecasts.generated_at_utc)}</span>
                    </button>
                  </>
                )}

                <button
                  type="button"
                  onClick={() =>
                    setDockCollapsed((prev) => {
                      const next = !prev;
                      try {
                        localStorage.setItem("xau_terminal_dock_collapsed", String(next));
                      } catch {}
                      return next;
                    })
                  }
                  title={dockCollapsed ? "Tampilkan panel" : "Sembunyikan panel"}
                  aria-expanded={!dockCollapsed}
                  className="p-1 rounded-md text-ui-ink-secondary hover:text-ui-ink hover:bg-ui-hover transition-colors"
                >
                  <ChevronDown
                    className={`w-4 h-4 transition-transform ${
                      dockCollapsed ? "rotate-180" : ""
                    }`}
                  />
                </button>
              </div>
            </div>

            {!dockCollapsed && (
              <div className="flex-1 min-h-0 overflow-y-auto dock-scroll bg-ui-canvas/40">
                {activeBottomTab === "ai-intel" && (
                  <div className="p-3 sm:p-4">
                    <EventForecastPanel
                      bundle={eventForecasts}
                      livePrice={livePrice?.price ?? null}
                      selectedEventCode={forecastEventCode}
                      onSelectEventCode={setForecastEventCode}
                      hideSelectorRow={Boolean(eventForecasts?.forecasts?.length)}
                    />
                  </div>
                )}

                {activeBottomTab === "news" && (
                  <NewsPanel livePrice={livePrice?.price ?? null} />
                )}

                {activeBottomTab === "event-study" && (
                  <EventStudyPanel
                    selectedEventCode={selectedEventCode}
                    eventCodeOptions={eventCodeOptions}
                    onSelectEventCode={(code) => {
                      userPickedEventRef.current = true;
                      setSelectedEventCode(code);
                    }}
                    eventStudyData={eventStudyData}
                    onExportCsv={handleDownloadEventStudyCsv}
                  />
                )}

                {activeBottomTab === "calendar" && (
                  <MacroCalendarPanel
                    calendarEvents={calendarEvents}
                    upcomingEvents={upcomingEvents}
                    releasedEvents={releasedEvents}
                    calendarFilter={calendarFilter}
                    onChangeFilter={setCalendarFilter}
                    eventForecasts={eventForecasts}
                  />
                )}

                {activeBottomTab === "daily-digest" && (
                  <DailyReportPanel
                    dailyDigestData={dailyDigestData}
                    dailyDigestContent={dailyDigestContent}
                    cotData={cotData}
                    copied={copied}
                    onCopy={handleCopy}
                    onDownloadDigestMd={handleDownloadDigestMd}
                    onDownloadCotCsv={handleDownloadCotCsv}
                  />
                )}

                {activeBottomTab === "trade-history" && (
                  <TradeHistoryPanel
                    trades={trades}
                    livePrice={livePrice?.price ?? null}
                    syncing={syncingTrades}
                    busyTradeId={closingTradeId}
                    onSync={() => void handleSyncTrades()}
                    onTradeAction={(id, action) => void handleTradeAction(id, action)}
                    onExportCsv={handleDownloadTradesCsv}
                  />
                )}

                {activeBottomTab === "belajar" && (
                  <IndicatorLearnPanel active={effectiveIndicators} />
                )}
              </div>
            )}
          </div>
        </div>

        {agentOpen && (
          <div
            onClick={() => setAgentOpen(false)}
            className="absolute inset-0 bg-black/45 z-30 md:hidden"
          />
        )}

        <aside
          style={{ ["--agent-w" as string]: `${agentWidth}px` }}
          className={`absolute md:static inset-y-0 right-0 z-40 md:z-20 shrink-0 bg-ui-surface border-l border-ui-border-subtle overflow-hidden select-text ${
            isDraggingAgent ? "" : "transition-[width,transform,opacity] duration-200 ease-out"
          } ${
            agentOpen
              ? "w-full sm:w-[var(--agent-w)] translate-x-0 opacity-100"
              : "w-full sm:w-[var(--agent-w)] md:!w-0 translate-x-full md:translate-x-0 opacity-0 pointer-events-none border-l-0"
          }`}
          aria-hidden={!agentOpen}
        >
          {agentOpen && (
            <div
              onPointerDown={onAgentResizePointerDown}
              onDoubleClick={resetAgentWidth}
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize panel Hermes AI"
              aria-valuenow={agentWidth}
              aria-valuemin={AGENT_WIDTH_MIN}
              aria-valuemax={AGENT_WIDTH_MAX}
              title="Drag untuk memperbesar / memperkecil panel Hermes (klik 2× untuk reset)"
              className="hidden sm:flex absolute top-0 bottom-0 left-0 w-[6px] cursor-col-resize z-30 group items-center justify-center touch-none"
            >
              <div
                className={`w-[2px] h-full transition-colors ${
                  isDraggingAgent ? "bg-ui-ink" : "bg-transparent group-hover:bg-ui-ink-muted/70"
                }`}
              />
            </div>
          )}
          <div className="w-full h-full flex flex-col">
            <AgentPanel
              nextEvent={eventForecasts?.next_primary_event ?? null}
              livePrice={livePrice?.price ?? null}
              activeContextLabel={`${(forecastEventCode || "fomc").toUpperCase()} · ${activeTf}`}
              onDecisionSync={setEvDecision}
              onTradesSync={setTrades}
              onOpenTradeHistory={() => selectTab("trade-history")}
              onActiveViewChange={setAgentView}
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
