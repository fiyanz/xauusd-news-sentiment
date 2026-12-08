"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  Bot,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  MoreHorizontal,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import type {
  EVDecisionReport,
  TradeProposal,
  UpcomingEventForecast,
} from "@repo/types";
import { ActionButton, Badge, EmptyNote, toneText, type Tone } from "./dock-ui";
import { MarkdownContent, stripLeakedToolCalls } from "./markdown-content";

interface ProviderStatusEntry {
  role: "chat" | "decision" | "sentiment" | "deriv";
  label: string;
  configured: boolean;
  baseUrl: string;
  model: string;
  keyMasked: string | null;
  endpoint: string;
  requiredEnv: string[];
}

interface DecisionModelResult {
  status: "ok" | "unavailable" | "error";
  provider: string;
  model: string;
  baseUrl: string;
  effectiveBias: "BULLISH" | "BEARISH" | "WAIT";
  reason?: string;
  review: {
    action: string;
    confidenceAdjustmentPct: number;
    agreeWithEv: boolean;
    rationale: string;
    keyRisks: string[];
    recommendedStakePctOfMax: number;
  } | null;
}

interface AgentStatusResponse {
  status: string;
  llm: { configured: boolean; model: string; baseUrl: string };
  decisionLlm?: { configured: boolean; model: string; baseUrl: string };
  providers?: Record<string, ProviderStatusEntry>;
  derivDemo: {
    configured: boolean;
    riskLimits: {
      maxStakeUsd: number;
      maxDailyLossUsd: number;
      maxOpenTrades: number;
      defaultMultiplier: number;
      allowRealAccount: boolean;
    };
  };
  toolsCount: number;
  skillsCount: number;
}

interface AgentMemoryItem {
  id: string;
  scope: "user_pref" | "market_regime" | "lesson" | "watchlist";
  key: string;
  content: string;
  importance: number;
  source: string;
  updatedAt: number;
}

interface AgentSkillItem {
  name: string;
  description: string;
  path: string;
}

interface AgentToolItem {
  name: string;
  description: string;
  category: string;
  mode: string;
}

interface BriefingRow {
  id: string;
  triggerSource: string;
  bias: string;
  entryPrice: number | null;
  expectedValueR: number | null;
  confidencePct: number | null;
  llmNarrative: string | null;
  createdAt: number;
}

interface ToolTraceItem {
  iteration: number;
  name: string;
  arguments: string;
  ok?: boolean;
  result?: unknown;
}

interface ChatItem {
  id: string;
  role: "user" | "assistant";
  content: string;
  tools?: ToolTraceItem[];
  proposedTrades?: TradeProposal[];
}

export type AgentSidebarView =
  | "chat"
  | "signals"
  | "tools"
  | "memory"
  | "skills"
  | "briefings"
  | "api";

function biasTone(bias: string): Tone {
  if (bias === "BULLISH") return "blue";
  if (bias === "BEARISH") return "red";
  return "yellow";
}

function tradeStatusTone(status: TradeProposal["status"]): Tone {
  if (status === "open") return "blue";
  if (status === "pending_approval") return "yellow";
  if (status === "closed") return "text";
  return "red";
}

function formatUtcShort(epochSec: number): string {
  const d = new Date(epochSec * 1000);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${dd}/${mo} ${hh}:${mm} UTC`;
}

export default function AgentPanel({
  nextEvent,
  livePrice,
  activeContextLabel,
  onDecisionSync,
  onTradesSync,
  onOpenTradeHistory,
  onActiveViewChange,
  onClose,
}: {
  nextEvent?: UpcomingEventForecast | null;
  livePrice?: number | null;
  activeContextLabel?: string;
  onDecisionSync?: (report: EVDecisionReport | null) => void;
  onTradesSync?: (trades: TradeProposal[]) => void;
  onOpenTradeHistory?: () => void;
  onActiveViewChange?: (view: AgentSidebarView) => void;
  onClose?: () => void;
}) {
  const [agentStatus, setAgentStatus] = useState<AgentStatusResponse | null>(null);
  const [evDecision, setEvDecision] = useState<EVDecisionReport | null>(null);
  const [decisionModel, setDecisionModel] = useState<DecisionModelResult | null>(null);
  const [loadingEv, setLoadingEv] = useState(false);
  const [providerTests, setProviderTests] = useState<
    Record<string, { status: string; latencyMs?: number; reason?: string; testing?: boolean }>
  >({});

  const [activeView, setActiveView] = useState<AgentSidebarView>("chat");
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  const [chatMode, setChatMode] = useState<"qa" | "auto_trade">("qa");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatItem[]>([]);
  const [inputText, setInputText] = useState("");
  const [isStreaming, setIsStreaming] = useState(false);
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});

  const [trades, setTrades] = useState<TradeProposal[]>([]);
  const [memories, setMemories] = useState<AgentMemoryItem[]>([]);
  const [skills, setSkills] = useState<AgentSkillItem[]>([]);
  const [tools, setTools] = useState<AgentToolItem[]>([]);
  const [briefings, setBriefings] = useState<BriefingRow[]>([]);
  const [selectedSkillBody, setSelectedSkillBody] = useState<{
    name: string;
    content: string;
  } | null>(null);

  const [memScope, setMemScope] = useState<AgentMemoryItem["scope"]>("user_pref");
  const [memKey, setMemKey] = useState("");
  const [memContent, setMemContent] = useState("");
  const [tradeBusyId, setTradeBusyId] = useState<string | null>(null);

  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const tradesLoadedRef = useRef(false);

  useEffect(() => {
    if (tradesLoadedRef.current) {
      onTradesSync?.(trades);
    }
  }, [trades, onTradesSync]);

  const changeView = useCallback(
    (next: AgentSidebarView) => {
      setActiveView(next);
      setMenuOpen(false);
      onActiveViewChange?.(next);
    },
    [onActiveViewChange]
  );

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [menuOpen]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [inputText]);

  const stopStreaming = () => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
  };

  const refreshSidebarData = useCallback(async () => {
    const [statusRes, tradesRes, memRes, skillsRes, toolsRes, briefRes] =
      await Promise.allSettled([
        fetch("/api/agent/status").then((r) => r.json()),
        fetch("/api/agent/trades?limit=50").then((r) => r.json()),
        fetch("/api/agent/memories").then((r) => r.json()),
        fetch("/api/agent/skills").then((r) => r.json()),
        fetch("/api/agent/tools").then((r) => r.json()),
        fetch("/api/agent/briefings?limit=15").then((r) => r.json()),
      ]);

    if (statusRes.status === "fulfilled" && statusRes.value?.status === "ok") {
      setAgentStatus(statusRes.value);
    }
    if (tradesRes.status === "fulfilled" && Array.isArray(tradesRes.value?.trades)) {
      tradesLoadedRef.current = true;
      setTrades(tradesRes.value.trades as TradeProposal[]);
    }
    if (memRes.status === "fulfilled" && Array.isArray(memRes.value?.memories)) {
      setMemories(memRes.value.memories);
    }
    if (skillsRes.status === "fulfilled" && Array.isArray(skillsRes.value?.skills)) {
      setSkills(skillsRes.value.skills);
    }
    if (toolsRes.status === "fulfilled" && Array.isArray(toolsRes.value?.tools)) {
      setTools(toolsRes.value.tools);
    }
    if (briefRes.status === "fulfilled" && Array.isArray(briefRes.value?.briefings)) {
      setBriefings(briefRes.value.briefings);
    }
  }, []);

  const fetchLatestEv = useCallback(
    async (refresh = false) => {
      setLoadingEv(true);
      try {
        const res = await fetch(
          `/api/agent/decision/latest${refresh ? "?refresh=true" : ""}`
        );
        const json = await res.json();
        if (json?.report) {
          setEvDecision(json.report);
          onDecisionSync?.(json.report);
        }
        if (json?.decisionModel) {
          setDecisionModel(json.decisionModel);
        }
      } catch {
        // leave current state intact on transient network failure
      } finally {
        setLoadingEv(false);
      }
    },
    [onDecisionSync]
  );

  useEffect(() => {
    void refreshSidebarData();
    void fetchLatestEv(false);
  }, [refreshSidebarData, fetchLatestEv]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, isStreaming]);

  const sendMessage = async (promptOverride?: string) => {
    const text = (promptOverride ?? inputText).trim();
    if (!text || isStreaming) return;
    if (!promptOverride) setInputText("");

    changeView("chat");
    const userMsg: ChatItem = { id: `u_${Date.now()}`, role: "user", content: text };
    const assistantId = `a_${Date.now()}`;
    const assistantPlaceholder: ChatItem = {
      id: assistantId,
      role: "assistant",
      content: "",
      tools: [],
      proposedTrades: [],
    };
    setMessages((prev) => [...prev, userMsg, assistantPlaceholder]);
    setIsStreaming(true);

    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const response = await fetch("/api/agent/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        signal: controller.signal,
        body: JSON.stringify({
          message: text,
          sessionId,
          mode: chatMode,
          stream: true,
        }),
      });

      if (!response.body) {
        throw new Error("Respons stream Agent kosong.");
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let receivedDoneOrError = false;
      let needsParagraphBreak = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let newlineIdx: number;
        while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newlineIdx).trim();
          buffer = buffer.slice(newlineIdx + 1);
          if (!line.startsWith("data:")) continue;
          const rawJson = line.slice(5).trim();
          if (!rawJson) continue;

          try {
            const ev = JSON.parse(rawJson) as Record<string, unknown>;
            if (ev.type === "session" && typeof ev.sessionId === "string") {
              setSessionId(ev.sessionId);
            } else if (ev.type === "token" && typeof ev.delta === "string") {
              const sepNeeded = needsParagraphBreak;
              needsParagraphBreak = false;
              setMessages((prev) =>
                prev.map((m) => {
                  if (m.id !== assistantId) return m;
                  const needsSep =
                    sepNeeded && m.content.trim().length > 0 && !/\n\s*$/.test(m.content);
                  return {
                    ...m,
                    content: `${m.content}${needsSep ? "\n\n" : ""}${ev.delta as string}`,
                  };
                })
              );
            } else if (ev.type === "tool_start" && Array.isArray(ev.toolCalls)) {
              needsParagraphBreak = true;
              const iter = Number(ev.iteration ?? 1);
              const incoming = (
                ev.toolCalls as Array<{ name: string; arguments: string }>
              ).map((t) => ({
                iteration: iter,
                name: t.name,
                arguments: t.arguments,
              }));
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId
                    ? { ...m, tools: [...(m.tools ?? []), ...incoming] }
                    : m
                )
              );
            } else if (ev.type === "tool_result") {
              setMessages((prev) =>
                prev.map((m) => {
                  if (m.id !== assistantId) return m;
                  const updated = (m.tools ?? []).map((t) =>
                    t.iteration === Number(ev.iteration ?? 1) &&
                    t.name === ev.tool &&
                    t.ok === undefined
                      ? { ...t, ok: Boolean(ev.ok), result: ev.result }
                      : t
                  );
                  return { ...m, tools: updated };
                })
              );
            } else if (ev.type === "ev_decision" && ev.report) {
              const rep = ev.report as EVDecisionReport;
              setEvDecision(rep);
              onDecisionSync?.(rep);
            } else if (ev.type === "trade_proposal" && ev.trade) {
              const trade = ev.trade as TradeProposal;
              tradesLoadedRef.current = true;
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId
                    ? { ...m, proposedTrades: [...(m.proposedTrades ?? []), trade] }
                    : m
                )
              );
              setTrades((prev) => [trade, ...prev.filter((t) => t.id !== trade.id)]);
            } else if (ev.type === "done") {
              receivedDoneOrError = true;
              const replyText = stripLeakedToolCalls(
                typeof ev.reply === "string" ? ev.reply : ""
              );
              setMessages((prev) =>
                prev.map((m) => {
                  if (m.id !== assistantId) return m;
                  const cleanedExisting = stripLeakedToolCalls(m.content);
                  const nextContent =
                    replyText && (!cleanedExisting || m.content.includes("<tool_call>"))
                      ? replyText
                      : cleanedExisting || replyText;
                  return { ...m, content: nextContent };
                })
              );
            } else if (ev.type === "error") {
              receivedDoneOrError = true;
              const reason = String(ev.reason ?? "Terjadi gangguan pada Agent.");
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId
                    ? { ...m, content: stripLeakedToolCalls(m.content) || `⚠️ ${reason}` }
                    : m
                )
              );
            }
          } catch {
            // ignore partial SSE JSON lines
          }
        }
      }

      if (!receivedDoneOrError && !controller.signal.aborted) {
        setMessages((prev) =>
          prev.map((m) => {
            if (m.id !== assistantId) return m;
            const cleaned = stripLeakedToolCalls(m.content);
            const fallbackNote =
              "⚠️ Koneksi stream terputus sebelum Hermes selesai menjawab. Silakan kirim ulang.";
            return {
              ...m,
              content: cleaned ? `${cleaned}\n\n${fallbackNote}` : fallbackNote,
            };
          })
        );
      }
    } catch (error) {
      const isAbort = error instanceof DOMException && error.name === "AbortError";
      const reason = error instanceof Error ? error.message : String(error);
      setMessages((prev) =>
        prev.map((m) =>
          m.id === assistantId
            ? {
                ...m,
                content: isAbort
                  ? m.content || "Dihentikan."
                  : `Gagal menghubungi Agent: ${reason}`,
              }
            : m
        )
      );
    } finally {
      abortControllerRef.current = null;
      setIsStreaming(false);
      void refreshSidebarData();
    }
  };

  const handleTradeAction = async (
    tradeId: string,
    action: "approve" | "reject" | "close"
  ) => {
    setTradeBusyId(tradeId);
    try {
      const res = await fetch(
        `/api/agent/trades/${encodeURIComponent(tradeId)}/${action}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        }
      );
      const json = await res.json();
      if (json?.trade) {
        const updated = json.trade as TradeProposal;
        tradesLoadedRef.current = true;
        setTrades((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
        setMessages((prev) =>
          prev.map((m) => ({
            ...m,
            proposedTrades: m.proposedTrades?.map((t) =>
              t.id === updated.id ? updated : t
            ),
          }))
        );
      }
      await refreshSidebarData();
    } finally {
      setTradeBusyId(null);
    }
  };

  const handleSaveMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!memKey.trim() || !memContent.trim()) return;
    const res = await fetch("/api/agent/memories", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: memScope,
        key: memKey.trim(),
        content: memContent.trim(),
        importance: 4,
      }),
    });
    if (res.ok) {
      setMemKey("");
      setMemContent("");
      await refreshSidebarData();
    }
  };

  const handleDeleteMemory = async (id: string) => {
    await fetch(`/api/agent/memories/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    await refreshSidebarData();
  };

  const handleOpenSkill = async (name: string) => {
    const res = await fetch(`/api/agent/skills?name=${encodeURIComponent(name)}`);
    const json = await res.json();
    if (json?.skill?.content) {
      setSelectedSkillBody({ name: json.skill.name, content: json.skill.content });
    }
  };

  const handleGenerateBriefing = async () => {
    await fetch("/api/agent/briefings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ triggerSource: "manual" }),
    });
    await refreshSidebarData();
    await fetchLatestEv(false);
  };

  const handleTestProvider = async (role: string) => {
    setProviderTests((prev) => ({ ...prev, [role]: { status: "testing", testing: true } }));
    try {
      const res = await fetch(`/api/agent/providers/${encodeURIComponent(role)}/test`, {
        method: "POST",
      });
      const json = await res.json();
      setProviderTests((prev) => ({
        ...prev,
        [role]: {
          status: String(json.status || "error"),
          latencyMs: typeof json.latencyMs === "number" ? json.latencyMs : undefined,
          reason: typeof json.reason === "string" ? json.reason : undefined,
          testing: false,
        },
      }));
    } catch (err) {
      setProviderTests((prev) => ({
        ...prev,
        [role]: {
          status: "error",
          reason: err instanceof Error ? err.message : String(err),
          testing: false,
        },
      }));
    }
  };

  const pendingTrades = trades.filter((t) => t.status === "pending_approval");
  const isInspectorView =
    activeView === "memory" ||
    activeView === "skills" ||
    activeView === "briefings" ||
    activeView === "api";

  // Derived Support / Resistance for Active Brief Card
  const supportLevel =
    evDecision?.stopLoss ??
    (livePrice != null && nextEvent?.xau_impact.predicted_pips_p10 != null
      ? livePrice + nextEvent.xau_impact.predicted_pips_p10 / 10
      : null);
  const resistanceLevel =
    evDecision?.takeProfit ??
    (livePrice != null && nextEvent?.xau_impact.predicted_pips_p90 != null
      ? livePrice + nextEvent.xau_impact.predicted_pips_p90 / 10
      : null);

  const winProbPct =
    evDecision?.winProbability != null
      ? evDecision.winProbability <= 1
        ? evDecision.winProbability * 100
        : evDecision.winProbability
      : null;

  const modelPillText =
    activeView === "signals"
      ? "EV Engine"
      : activeView === "tools"
      ? `${tools.length || agentStatus?.toolsCount || 0} Tools`
      : agentStatus?.llm.configured
      ? agentStatus.llm.model.split("/").pop()?.slice(0, 14) || "LLM"
      : "EV Engine";

  return (
    <div className="h-full flex flex-col bg-ui-surface text-ui-ink">
      {/* Header (Aurum Page 01 & 08) */}
      <div className="shrink-0 h-12 px-4 border-b border-ui-border-subtle flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <Bot className="w-4 h-4 text-ui-ink shrink-0" />
          <span className="text-[13px] font-semibold tracking-tight text-ui-ink shrink-0">Hermes</span>
          <span className="rounded-md border border-ui-border bg-ui-elevated px-1.5 py-0.5 text-[10px] font-mono text-ui-ink-secondary truncate min-w-0">
            {modelPillText}
          </span>
        </div>

        <div className="flex items-center gap-1 shrink-0 relative" ref={menuRef}>
          <button
            type="button"
            onClick={() => void fetchLatestEv(true)}
            disabled={loadingEv}
            title="Refresh EV Decision Engine"
            className="p-1.5 rounded-lg text-ui-ink-secondary hover:text-ui-ink hover:bg-ui-hover disabled:opacity-40 transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingEv ? "animate-spin" : ""}`} />
          </button>
          <button
            type="button"
            onClick={() => setMenuOpen((v) => !v)}
            title="Menu Hermes (Memory, Skills, Briefings, API, Chat Baru)"
            className="p-1.5 rounded-lg text-ui-ink-secondary hover:text-ui-ink hover:bg-ui-hover transition-colors"
          >
            <MoreHorizontal className="w-4 h-4" />
          </button>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              title="Tutup panel (Esc)"
              className="p-1.5 rounded-lg text-ui-ink-secondary hover:text-ui-ink hover:bg-ui-hover transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          )}

          {menuOpen && (
            <div className="absolute right-0 top-full mt-1.5 w-44 rounded-xl border border-ui-border bg-ui-elevated shadow-2xl shadow-black/50 p-1.5 z-50 text-xs">
              <button
                type="button"
                onClick={() => {
                  stopStreaming();
                  setSessionId(null);
                  setMessages([]);
                  changeView("chat");
                }}
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-left text-ui-ink hover:bg-ui-hover"
              >
                <RotateCcw className="w-3.5 h-3.5 text-ui-ink-secondary" />
                <span>Percakapan Baru</span>
              </button>
              <div className="my-1 border-t border-ui-border-subtle" />
              {[
                { id: "memory", label: "Memory", icon: Brain },
                { id: "skills", label: "Skills", icon: Sparkles },
                { id: "briefings", label: "Briefings", icon: Activity },
                { id: "api", label: "API Providers", icon: Plug },
              ].map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => changeView(id as AgentSidebarView)}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-left text-ui-ink-secondary hover:text-ui-ink hover:bg-ui-hover"
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{label}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Primary 3-Tab Segmented Switcher (Chat | Signals | Tools) */}
      <div className="shrink-0 px-3 pt-2.5 pb-2">
        {isInspectorView ? (
          <button
            type="button"
            onClick={() => changeView("chat")}
            className="w-full flex items-center justify-between rounded-lg border border-ui-border bg-ui-canvas px-3 py-1.5 text-xs font-medium text-ui-ink hover:bg-ui-hover transition-colors"
          >
            <span className="inline-flex items-center gap-1.5">
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Kembali ke Chat</span>
            </span>
            <span className="text-[11px] font-mono uppercase text-ui-ink-muted">{activeView}</span>
          </button>
        ) : (
          <div className="grid grid-cols-3 rounded-lg border border-ui-border-subtle bg-ui-canvas p-1 text-xs">
            {(
              [
                { id: "chat", label: "Chat" },
                { id: "signals", label: "Signals" },
                {
                  id: "tools",
                  label:
                    pendingTrades.length > 0 ? `Tools (${pendingTrades.length})` : "Tools",
                },
              ] as const
            ).map((t) => {
              const isSel = activeView === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => changeView(t.id)}
                  className={`py-1.5 rounded-md font-medium transition-colors ${
                    isSel
                      ? "bg-ui-elevated text-ui-ink font-semibold"
                      : "text-ui-ink-secondary hover:text-ui-ink"
                  }`}
                >
                  {t.label}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Main Content */}
      {activeView === "chat" && (
        <div className="flex-1 min-h-0 flex flex-col">
          <div className="flex-1 min-h-0 overflow-y-auto px-3 pb-3 space-y-3 dock-scroll">
            {/* ACTIVE BRIEF Card */}
            <div className="rounded-xl border border-ui-border bg-ui-canvas/70 p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] font-semibold uppercase tracking-[0.06em] text-ui-ink-muted">
                  ACTIVE BRIEF · {nextEvent ? nextEvent.event_code.toUpperCase() : "XAU/USD"}
                </span>
                {nextEvent?.xau_impact.direction_alignment === "DIVERGENT_PRICED_IN" ? (
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-ui-warn">
                    <span className="w-1.5 h-1.5 rounded-full bg-ui-warn" /> Divergent
                  </span>
                ) : evDecision ? (
                  <span
                    className={`inline-flex items-center gap-1 text-[11px] font-medium ${
                      toneText[biasTone(evDecision.bias)]
                    }`}
                  >
                    <span className="w-1.5 h-1.5 rounded-full bg-current" /> {evDecision.bias}
                  </span>
                ) : null}
              </div>

              <p className="text-xs text-ui-ink-secondary leading-relaxed">
                {nextEvent?.xau_impact.alignment_explanation ??
                  evDecision?.invalidationNote ??
                  "Pantau level support/resistance dan rilis makro terdekat untuk menjaga rasio risk/reward."}
              </p>

              <div className="grid grid-cols-2 gap-3 pt-2 border-t border-ui-border-subtle font-mono tabular-nums">
                <div>
                  <div className="text-[10px] font-sans uppercase tracking-wider text-ui-ink-muted">
                    Support
                  </div>
                  <div className="text-sm font-semibold text-ui-bear mt-0.5">
                    {supportLevel != null ? `$${supportLevel.toFixed(2)}` : "--"}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] font-sans uppercase tracking-wider text-ui-ink-muted">
                    Resistance
                  </div>
                  <div className="text-sm font-semibold text-ui-bull mt-0.5">
                    {resistanceLevel != null ? `$${resistanceLevel.toFixed(2)}` : "--"}
                  </div>
                </div>
              </div>
            </div>

            {decisionModel?.review && (
              <div className="rounded-lg border border-ui-border bg-ui-canvas/60 px-3 py-2 text-[11px] text-ui-ink-secondary">
                <span className="font-semibold text-ui-ink">
                  {decisionModel.model} ({decisionModel.review.action}):
                </span>{" "}
                {decisionModel.review.rationale}
              </div>
            )}

            {/* Chat Messages */}
            {messages.map((msg, msgIdx) => {
              const isLastAssistant =
                msg.role === "assistant" && msgIdx === messages.length - 1;

              if (msg.role === "user") {
                return (
                  <div key={msg.id} className="flex justify-end">
                    <div className="max-w-[88%] rounded-xl rounded-br-sm border border-ui-border bg-ui-elevated px-3.5 py-2.5 text-xs leading-relaxed text-ui-ink whitespace-pre-wrap break-words">
                      {msg.content}
                    </div>
                  </div>
                );
              }

              const runningTools = (msg.tools ?? []).filter((t) => t.ok === undefined);

              return (
                <div key={msg.id} className="space-y-2 pr-1">
                  <div className="flex items-center gap-2 text-[11px] text-ui-ink-muted">
                    <span className="font-semibold text-ui-ink">Hermes</span>
                    {msg.tools && msg.tools.length > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedTools((prev) => ({
                            ...prev,
                            [msg.id]: !prev[msg.id],
                          }))
                        }
                        className="inline-flex items-center gap-1 rounded-full border border-ui-border bg-ui-canvas px-2 py-0.5 text-[10px] text-ui-ink-secondary hover:text-ui-ink transition-colors"
                      >
                        <Wrench
                          className={`w-2.5 h-2.5 ${
                            runningTools.length > 0
                              ? "text-ui-warn animate-pulse"
                              : "text-ui-bull"
                          }`}
                        />
                        <span>
                          {runningTools.length > 0
                            ? `${runningTools.length} aktif / ${msg.tools.length} tool`
                            : `${msg.tools.length} tool`}
                        </span>
                        {expandedTools[msg.id] ? (
                          <ChevronDown className="w-2.5 h-2.5" />
                        ) : (
                          <ChevronRight className="w-2.5 h-2.5" />
                        )}
                      </button>
                    )}
                  </div>

                  {msg.tools && msg.tools.length > 0 && expandedTools[msg.id] && (
                    <div className="space-y-1 rounded-lg bg-ui-canvas px-3 py-2 border border-ui-border">
                      {msg.tools.map((t, idx) => (
                        <div
                          key={`${t.name}_${idx}`}
                          className="text-[10px] font-mono text-ui-ink-secondary break-all"
                        >
                          <span
                            className={
                              t.ok === undefined
                                ? "text-ui-warn"
                                : t.ok === false
                                ? "text-ui-bear"
                                : "text-ui-bull"
                            }
                          >
                            #{t.iteration} {t.name}
                            {t.ok === undefined ? " …" : t.ok === false ? " (error)" : ""}
                          </span>{" "}
                          <span className="opacity-75">{t.arguments}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {msg.content && <MarkdownContent content={msg.content} />}

                  {isLastAssistant && isStreaming && (runningTools.length > 0 || !msg.content) && (
                    <div className="flex items-center gap-1.5 py-1 text-xs text-ui-ink-secondary">
                      <span className="w-1.5 h-1.5 rounded-full bg-ui-bull animate-pulse shrink-0" />
                      <span className="truncate font-mono text-[11px]">
                        {runningTools.length > 0
                          ? `Menjalankan tool: ${runningTools.map((t) => t.name).join(", ")}...`
                          : "Menganalisis data market..."}
                      </span>
                    </div>
                  )}

                  {msg.proposedTrades?.map((trade) => (
                    <div
                      key={trade.id}
                      className="mt-2 rounded-xl border border-ui-warn-border bg-ui-warn-bg/40 p-3 space-y-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-ui-ink">
                          Demo Proposal · {trade.contractType}
                        </span>
                        <Badge tone={tradeStatusTone(trade.status)}>{trade.status}</Badge>
                      </div>
                      <div className="text-[11px] font-mono text-ui-ink-secondary tabular-nums">
                        Stake ${trade.stakeUsd} · x{trade.multiplier} · Spot{" "}
                        {trade.entrySpot?.toFixed(2) ?? "--"} · SL ${trade.stopLossUsd ?? "--"} ·
                        TP ${trade.takeProfitUsd ?? "--"}
                      </div>
                      {trade.status === "pending_approval" && (
                        <div className="flex flex-wrap items-center gap-2 pt-0.5">
                          <button
                            type="button"
                            disabled={tradeBusyId === trade.id}
                            onClick={() => void handleTradeAction(trade.id, "approve")}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-ui-bull px-3 py-1.5 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                          >
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            Approve Demo
                          </button>
                          <button
                            type="button"
                            disabled={tradeBusyId === trade.id}
                            onClick={() => void handleTradeAction(trade.id, "reject")}
                            className="inline-flex items-center gap-1 rounded-lg border border-ui-border px-2.5 py-1.5 text-[11px] text-ui-ink-secondary hover:text-ui-bear disabled:opacity-50"
                          >
                            <XCircle className="w-3.5 h-3.5" />
                            Reject
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              );
            })}

            {/* Suggested Prompts when empty */}
            {messages.length === 0 && (
              <div className="space-y-1.5 pt-2">
                <div className="text-[10px] font-semibold uppercase tracking-[0.06em] text-ui-ink-muted">
                  SUGGESTED
                </div>
                {[
                  "Bandingkan reaksi emas FOMC vs CPI terakhir.",
                  "Jelaskan keputusan EV Engine saat ini beserta titik invalidasinya.",
                  "Ringkas pendorong utama saliency model event terdekat.",
                ].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => void sendMessage(preset)}
                    className="w-full flex items-center justify-between gap-2.5 rounded-lg border border-ui-border bg-ui-canvas/60 hover:bg-ui-hover px-3 py-2 text-left text-xs text-ui-ink-secondary hover:text-ui-ink transition-colors group"
                  >
                    <span className="leading-snug truncate">{preset}</span>
                    <ArrowUpRight className="w-3.5 h-3.5 text-ui-ink-muted group-hover:text-ui-ink shrink-0" />
                  </button>
                ))}
              </div>
            )}
            <div ref={chatEndRef} />
          </div>

          {/* Bottom Composer (Aurum Page 01) */}
          <div className="shrink-0 px-3 pt-1 pb-3">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void sendMessage();
              }}
              className="rounded-xl border border-ui-border bg-ui-canvas focus-within:border-ui-ink-secondary transition-colors"
            >
              <textarea
                ref={textareaRef}
                rows={1}
                value={inputText}
                onChange={(e) => setInputText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void sendMessage();
                  }
                }}
                placeholder={
                  chatMode === "auto_trade"
                    ? "Ask Hermes for EV & Deriv Demo proposal..."
                    : "Ask Hermes about levels, events, or risk..."
                }
                className="w-full resize-none bg-transparent border-0 px-3 pt-2.5 pb-1 text-xs leading-[1.45] text-ui-ink placeholder:text-ui-ink-muted focus:outline-none max-h-[120px] dock-scroll"
              />

              <div className="flex items-center justify-between gap-2 px-2.5 pb-2 pt-1">
                <div className="flex items-center gap-1.5">
                  <span className="rounded bg-ui-elevated px-2 py-0.5 text-[10px] font-mono text-ui-ink-secondary">
                    {activeContextLabel ?? "XAU · 1h"}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setChatMode((m) => (m === "qa" ? "auto_trade" : "qa"))
                    }
                    className={`rounded px-2 py-0.5 text-[10px] font-medium transition-colors ${
                      chatMode === "auto_trade"
                        ? "bg-ui-warn-bg border border-ui-warn-border text-ui-warn"
                        : "text-ui-ink-muted hover:text-ui-ink"
                    }`}
                  >
                    {chatMode === "auto_trade" ? "Auto-Trade" : "Q&A"}
                  </button>
                </div>

                {isStreaming ? (
                  <button
                    type="button"
                    onClick={stopStreaming}
                    title="Stop response"
                    className="w-7 h-7 rounded-lg bg-ui-elevated hover:bg-ui-bear-bg text-ui-ink hover:text-ui-bear flex items-center justify-center transition-colors"
                  >
                    <Square className="w-3 h-3 fill-current" />
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={!inputText.trim()}
                    title="Send message (Enter)"
                    className={`w-7 h-7 rounded-lg flex items-center justify-center transition-opacity ${
                      inputText.trim()
                        ? "bg-ui-accent-bg text-ui-accent-ink hover:opacity-90"
                        : "bg-ui-elevated text-ui-ink-muted cursor-not-allowed"
                    }`}
                  >
                    <ArrowUp className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </form>
          </div>
        </div>
      )}

      {/* SIGNALS VIEW (Aurum Page 08 Frame A) */}
      {activeView === "signals" && (
        <div className="flex-1 min-h-0 flex flex-col justify-between p-3 overflow-y-auto dock-scroll space-y-3">
          <div className="space-y-3">
            {evDecision ? (
              <>
                <div
                  className={`rounded-xl border p-3.5 space-y-2.5 ${
                    evDecision.bias === "WAIT" || evDecision.eventRiskWarning
                      ? "border-ui-warn-border bg-ui-warn-bg/40"
                      : evDecision.bias === "BULLISH"
                      ? "border-ui-bull-border bg-ui-bull-bg/30"
                      : "border-ui-bear-border bg-ui-bear-bg/30"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[10px] font-semibold uppercase tracking-[0.06em] text-ui-warn">
                      EV DECISION VERDICT
                    </span>
                    <Badge tone={biasTone(evDecision.bias)}>
                      {evDecision.bias}
                      {evDecision.eventRiskWarning
                        ? " · LOCKOUT"
                        : evDecision.bias === "WAIT" &&
                          evDecision.invalidationNote.toLowerCase().includes("sideways")
                        ? " · SIDEWAYS"
                        : ""}
                    </Badge>
                  </div>

                  <div className="text-xs font-semibold text-ui-ink leading-snug">
                    {evDecision.eventRiskWarning ?? evDecision.invalidationNote}
                  </div>

                  <div className="grid grid-cols-[repeat(auto-fit,minmax(58px,1fr))] gap-2 pt-1 font-mono tabular-nums">
                    <div>
                      <div className="text-[9px] font-sans uppercase text-ui-ink-muted">Score</div>
                      <div className="text-xs font-semibold text-ui-ink mt-0.5">
                        {evDecision.compositeScore >= 0 ? "+" : ""}
                        {evDecision.compositeScore.toFixed(2)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[9px] font-sans uppercase text-ui-ink-muted">Win Prob</div>
                      <div className="text-xs font-semibold text-ui-bull mt-0.5">
                        {winProbPct != null ? `${winProbPct.toFixed(1)}%` : "--"}
                      </div>
                    </div>
                    <div>
                      <div className="text-[9px] font-sans uppercase text-ui-ink-muted">EV (R)</div>
                      <div
                        className={`text-xs font-semibold mt-0.5 ${
                          (evDecision.expectedValueR ?? 0) >= 0
                            ? "text-ui-bull"
                            : "text-ui-bear"
                        }`}
                      >
                        {evDecision.expectedValueR != null
                          ? `${evDecision.expectedValueR >= 0 ? "+" : ""}${evDecision.expectedValueR.toFixed(2)}R`
                          : "--"}
                      </div>
                    </div>
                    <div>
                      <div className="text-[9px] font-sans uppercase text-ui-ink-muted">R:R</div>
                      <div className="text-xs font-semibold text-ui-ink mt-0.5">
                        {evDecision.riskReward != null
                          ? `1:${evDecision.riskReward.toFixed(1)}`
                          : "--"}
                      </div>
                    </div>
                  </div>
                </div>

                {/* Derived Trade Levels */}
                <div className="rounded-xl border border-ui-border bg-ui-canvas/60 p-3.5 space-y-2">
                  <div className="text-[10px] font-semibold uppercase tracking-[0.06em] text-ui-ink-muted">
                    DERIVED TRADE LEVELS (1H ATR)
                  </div>
                  <div className="space-y-1.5 text-xs font-mono tabular-nums">
                    <div className="flex items-center justify-between">
                      <span className="font-sans text-ui-ink-secondary">
                        Take Profit{" "}
                        {evDecision.takeProfitPips != null
                          ? `(+${Math.round(evDecision.takeProfitPips)}p)`
                          : ""}
                      </span>
                      <span className="font-semibold text-ui-bull">
                        {evDecision.takeProfit != null
                          ? `$${evDecision.takeProfit.toFixed(2)}`
                          : "--"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="font-sans font-medium text-ui-ink">Reference Entry</span>
                      <span className="font-semibold text-ui-ink">
                        {evDecision.entryPrice != null
                          ? `$${evDecision.entryPrice.toFixed(2)}`
                          : "--"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="font-sans text-ui-ink-secondary">
                        Stop Loss{" "}
                        {evDecision.stopLossPips != null
                          ? `(-${Math.round(evDecision.stopLossPips)}p)`
                          : ""}
                      </span>
                      <span className="font-semibold text-ui-bear">
                        {evDecision.stopLoss != null
                          ? `$${evDecision.stopLoss.toFixed(2)}`
                          : "--"}
                      </span>
                    </div>
                  </div>
                </div>

                {/* 4 Weighted Signal Components */}
                <div className="rounded-xl border border-ui-border bg-ui-canvas/60 p-3.5 space-y-2.5">
                  <div className="text-[10px] font-semibold uppercase tracking-[0.06em] text-ui-ink-muted">
                    {evDecision.components.length} WEIGHTED SIGNAL COMPONENTS
                  </div>
                  <div className="space-y-2.5">
                    {evDecision.components.map((comp) => {
                      const pct = Math.min(100, Math.max(8, Math.abs(comp.score) * 100));
                      const barTone =
                        !comp.available
                          ? "bg-ui-ink-muted/40"
                          : comp.score > 0.1
                          ? "bg-ui-bull"
                          : comp.score < -0.1
                          ? "bg-ui-bear"
                          : "bg-ui-warn";
                      return (
                        <div key={comp.name} title={comp.summary} className="space-y-1">
                          <div className="flex items-center justify-between text-[11px]">
                            <span className="text-ui-ink-secondary truncate">
                              {comp.label} ({Math.round(comp.weight * 100)}%)
                            </span>
                            <span
                              className={`font-mono font-semibold tabular-nums shrink-0 ${
                                !comp.available
                                  ? "text-ui-ink-muted"
                                  : comp.score > 0.1
                                  ? "text-ui-bull"
                                  : comp.score < -0.1
                                  ? "text-ui-bear"
                                  : "text-ui-warn"
                              }`}
                            >
                              {comp.available
                                ? `${comp.score >= 0 ? "+" : ""}${comp.score.toFixed(2)}`
                                : "N/A"}
                            </span>
                          </div>
                          <div className="h-1 w-full rounded-full bg-ui-elevated overflow-hidden">
                            <div
                              className={`h-full rounded-full ${barTone}`}
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </>
            ) : (
              <EmptyNote>Menghitung EV Decision Engine...</EmptyNote>
            )}
          </div>

          <ActionButton
            onClick={() => void fetchLatestEv(true)}
            disabled={loadingEv}
            className="w-full py-2"
          >
            {loadingEv ? "Evaluating..." : "Evaluate New EV Decision"}
          </ActionButton>
        </div>
      )}

      {/* TOOLS VIEW (Aurum Page 08 Frame B) */}
      {activeView === "tools" && (
        <div className="flex-1 min-h-0 flex flex-col justify-between p-3 overflow-y-auto dock-scroll space-y-3">
          <div className="space-y-2">
            <div className="text-[10px] font-semibold uppercase tracking-[0.06em] text-ui-ink-muted">
              AGENT TOOL REGISTRY
            </div>
            {tools.length === 0 ? (
              <EmptyNote>Memuat daftar tools Hermes AI...</EmptyNote>
            ) : (
              tools.map((t) => {
                const isGuarded = t.mode === "propose_trade";
                return (
                  <div
                    key={t.name}
                    title={t.description}
                    className="rounded-lg border border-ui-border-subtle bg-ui-canvas/60 px-3 py-2 flex items-center justify-between gap-2"
                  >
                    <span className="font-mono text-xs font-medium text-ui-ink truncate">
                      {t.name}
                    </span>
                    <span
                      className={`inline-flex items-center gap-1.5 text-[11px] font-medium shrink-0 ${
                        isGuarded ? "text-ui-warn" : "text-ui-bull"
                      }`}
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full ${
                          isGuarded ? "bg-ui-warn" : "bg-ui-bull"
                        }`}
                      />
                      <span>{isGuarded ? "Guarded" : "Ready"}</span>
                    </span>
                  </div>
                );
              })
            )}
          </div>

          <div className="space-y-2 pt-2 border-t border-ui-border-subtle">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] font-semibold uppercase tracking-[0.06em] text-ui-ink-muted">
                DERIV DEMO EXECUTIONS
              </span>
              <div className="flex items-center gap-1.5">
                {onOpenTradeHistory && (
                  <ActionButton onClick={onOpenTradeHistory}>
                    History ({trades.length})
                  </ActionButton>
                )}
                <ActionButton
                  onClick={() =>
                    void fetch("/api/agent/trades/sync", { method: "POST" }).then(() =>
                      refreshSidebarData()
                    )
                  }
                >
                  Sync PnL
                </ActionButton>
              </div>
            </div>

            {trades.length === 0 ? (
              <div className="rounded-xl border border-ui-border bg-ui-canvas/60 p-3 text-xs text-ui-ink-secondary">
                Belum ada proposal Deriv Demo aktif. Gunakan mode Auto-Trade di tab Chat untuk mengajukan proposal baru.
              </div>
            ) : (
              trades.slice(0, 8).map((t) => (
                <div
                  key={t.id}
                  className="rounded-xl border border-ui-border bg-ui-canvas/70 p-3 space-y-2 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-ui-ink">
                      {t.contractType} · ${t.stakeUsd} (x{t.multiplier})
                    </span>
                    <Badge tone={tradeStatusTone(t.status)}>{t.status}</Badge>
                  </div>
                  <div className="text-[11px] font-mono text-ui-ink-secondary tabular-nums space-y-0.5">
                    <div className="flex justify-between">
                      <span>Entry / SL / TP</span>
                      <span className="text-ui-ink">
                        {t.entrySpot?.toFixed(1) ?? "--"} / ${t.stopLossUsd ?? "--"} / $
                        {t.takeProfitUsd ?? "--"}
                      </span>
                    </div>
                    {t.pnlUsd !== null && (
                      <div className="flex justify-between">
                        <span>PnL</span>
                        <span className={t.pnlUsd >= 0 ? "text-ui-bull" : "text-ui-bear"}>
                          {t.pnlUsd >= 0 ? "+" : ""}${t.pnlUsd.toFixed(2)}
                        </span>
                      </div>
                    )}
                  </div>
                  {t.status === "pending_approval" && (
                    <div className="grid grid-cols-2 gap-2 pt-1">
                      <button
                        type="button"
                        disabled={tradeBusyId === t.id}
                        onClick={() => void handleTradeAction(t.id, "approve")}
                        className="rounded-lg bg-ui-bull py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
                      >
                        Approve Demo
                      </button>
                      <button
                        type="button"
                        disabled={tradeBusyId === t.id}
                        onClick={() => void handleTradeAction(t.id, "reject")}
                        className="rounded-lg border border-ui-border bg-ui-elevated py-1.5 text-xs font-medium text-ui-bear hover:bg-ui-hover disabled:opacity-50"
                      >
                        Reject
                      </button>
                    </div>
                  )}
                  {t.status === "open" && (
                    <ActionButton
                      onClick={() => void handleTradeAction(t.id, "close")}
                      disabled={tradeBusyId === t.id}
                      className="w-full"
                    >
                      Tutup Kontrak
                    </ActionButton>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* OVERFLOW INSPECTOR VIEWS (Memory, Skills, Briefings, API) */}
      {isInspectorView && (
        <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-2.5 dock-scroll">
          {activeView === "memory" && (
            <div className="space-y-3">
              <form
                onSubmit={handleSaveMemory}
                className="space-y-2 rounded-xl border border-ui-border p-2.5 bg-ui-canvas/70"
              >
                <div className="flex gap-1.5">
                  <select
                    value={memScope}
                    onChange={(e) =>
                      setMemScope(e.target.value as AgentMemoryItem["scope"])
                    }
                    className="bg-ui-surface border border-ui-border rounded-lg px-2 py-1 text-[11px] text-ui-ink"
                  >
                    <option value="user_pref">user_pref</option>
                    <option value="market_regime">market_regime</option>
                    <option value="lesson">lesson</option>
                    <option value="watchlist">watchlist</option>
                  </select>
                  <input
                    type="text"
                    value={memKey}
                    onChange={(e) => setMemKey(e.target.value)}
                    placeholder="key (mis. max_stake)"
                    className="flex-1 min-w-0 bg-ui-surface border border-ui-border rounded-lg px-2 py-1 text-[11px] text-ui-ink"
                  />
                </div>
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={memContent}
                    onChange={(e) => setMemContent(e.target.value)}
                    placeholder="Isi memori persisten..."
                    className="flex-1 min-w-0 bg-ui-surface border border-ui-border rounded-lg px-2 py-1 text-[11px] text-ui-ink"
                  />
                  <button
                    type="submit"
                    className="inline-flex items-center gap-1 rounded-lg bg-ui-accent-bg px-2.5 py-1 text-[11px] font-semibold text-ui-accent-ink shrink-0"
                  >
                    <Plus className="w-3 h-3" />
                    Simpan
                  </button>
                </div>
              </form>

              {memories.length === 0 ? (
                <EmptyNote>Belum ada memori persisten.</EmptyNote>
              ) : (
                memories.map((m) => (
                  <div
                    key={m.id}
                    className="rounded-lg border border-ui-border bg-ui-canvas/70 p-2.5 text-xs flex items-start justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 mb-0.5">
                        <Badge tone="muted">{m.scope}</Badge>
                        <span className="font-mono text-[11px] text-ui-ink truncate">
                          {m.key}
                        </span>
                      </div>
                      <p className="text-[11px] text-ui-ink-secondary break-words">{m.content}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleDeleteMemory(m.id)}
                      title="Hapus memori"
                      className="text-ui-ink-muted hover:text-ui-bear p-1 shrink-0"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))
              )}
            </div>
          )}

          {activeView === "skills" && (
            <div className="space-y-2">
              {skills.map((s) => (
                <div
                  key={s.name}
                  className="rounded-lg border border-ui-border bg-ui-canvas/70 p-2.5 text-xs space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-semibold text-ui-bull truncate">
                      {s.name}
                    </span>
                    <ActionButton onClick={() => void handleOpenSkill(s.name)}>
                      Playbook
                    </ActionButton>
                  </div>
                  <p className="text-[11px] text-ui-ink-secondary">{s.description}</p>
                </div>
              ))}
              {selectedSkillBody && (
                <div className="rounded-lg border border-ui-bull-border bg-ui-canvas p-2.5 text-[11px] text-ui-ink space-y-1.5">
                  <div className="flex items-center justify-between font-semibold text-ui-bull">
                    <span>SKILL: {selectedSkillBody.name}</span>
                    <button
                      type="button"
                      onClick={() => setSelectedSkillBody(null)}
                      className="text-ui-ink-secondary hover:text-ui-ink"
                    >
                      Tutup
                    </button>
                  </div>
                  <MarkdownContent content={selectedSkillBody.content} />
                </div>
              )}
            </div>
          )}

          {activeView === "briefings" && (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-ui-ink">Auto-Briefing &amp; EV Log</span>
                <ActionButton onClick={() => void handleGenerateBriefing()}>
                  Buat Briefing
                </ActionButton>
              </div>
              {briefings.length === 0 ? (
                <EmptyNote>Belum ada log briefing Agent.</EmptyNote>
              ) : (
                briefings.map((b) => (
                  <div
                    key={b.id}
                    className="rounded-lg border border-ui-border bg-ui-canvas/70 p-2.5 text-xs space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <Badge tone={biasTone(b.bias)}>{b.bias}</Badge>
                        <Badge tone="muted">{b.triggerSource}</Badge>
                      </div>
                      <span className="text-[11px] font-mono tabular-nums text-ui-ink-muted">
                        {formatUtcShort(b.createdAt)}
                      </span>
                    </div>
                    <div className="text-[11px] font-mono text-ui-ink-secondary tabular-nums">
                      Entry {b.entryPrice?.toFixed(2) ?? "--"} · EV{" "}
                      {b.expectedValueR ?? "--"}R · Conf {b.confidencePct ?? "--"}%
                    </div>
                    {b.llmNarrative && <MarkdownContent content={b.llmNarrative} />}
                  </div>
                ))
              )}
            </div>
          )}

          {activeView === "api" && (
            <div className="space-y-2.5">
              <div className="text-xs font-semibold text-ui-ink">API Providers</div>
              {agentStatus?.providers ? (
                Object.values(agentStatus.providers).map((prov) => {
                  const testState = providerTests[prov.role];
                  return (
                    <div
                      key={prov.role}
                      className="rounded-xl border border-ui-border bg-ui-canvas/75 p-2.5 space-y-1.5 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-ui-ink">{prov.label}</span>
                        <Badge tone={prov.configured ? "blue" : "yellow"}>
                          {prov.configured ? "Aktif" : "Belum Diset"}
                        </Badge>
                      </div>
                      <div className="text-[11px] text-ui-ink-secondary break-all">
                        Model: <span className="text-ui-ink">{prov.model}</span>
                      </div>
                      <div className="text-[10px] font-mono text-ui-ink-muted break-all">
                        {prov.baseUrl}
                        {prov.keyMasked ? ` · Key ${prov.keyMasked}` : ""}
                      </div>
                      <div className="flex items-center justify-between gap-2 pt-1">
                        <ActionButton
                          onClick={() => void handleTestProvider(prov.role)}
                          disabled={testState?.testing}
                        >
                          {testState?.testing ? "Testing..." : "Test Connection"}
                        </ActionButton>
                        {testState && !testState.testing && (
                          <span
                            className={`text-[10px] truncate ${
                              testState.status === "ok"
                                ? "text-ui-bull"
                                : testState.status === "unavailable"
                                ? "text-ui-warn"
                                : "text-ui-bear"
                            }`}
                            title={testState.reason}
                          >
                            {testState.status.toUpperCase()}
                            {testState.latencyMs !== undefined ? ` (${testState.latencyMs}ms)` : ""}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })
              ) : (
                <EmptyNote>Memuat konfigurasi provider...</EmptyNote>
              )}
            </div>
          )}
        </div>
      )}

      {/* Non-chat safety footer */}
      {activeView !== "chat" && (
        <div className="shrink-0 px-3 py-1.5 border-t border-ui-border-subtle bg-ui-canvas/50 text-[10px] text-ui-ink-muted leading-tight flex items-center gap-1.5">
          <ShieldAlert className="w-3 h-3 shrink-0 text-ui-warn" />
          <span>Riset kuantitatif &amp; akun Demo Deriv (is_virtual=1). Wajib konfirmasi 1-klik.</span>
        </div>
      )}
    </div>
  );
}
