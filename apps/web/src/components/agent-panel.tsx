"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  ArrowUp,
  ArrowUpRight,
  Bot,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  MessageSquare,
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
import type { EVDecisionReport, TradeProposal } from "@repo/types";
import {
  ActionButton,
  Badge,
  EmptyNote,
  Section,
  toneText,
  type Tone,
} from "./dock-ui";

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
  onDecisionSync,
  onClose,
}: {
  onDecisionSync?: (report: EVDecisionReport | null) => void;
  onClose?: () => void;
}) {
  const [agentStatus, setAgentStatus] = useState<AgentStatusResponse | null>(null);
  const [evDecision, setEvDecision] = useState<EVDecisionReport | null>(null);
  const [decisionModel, setDecisionModel] = useState<DecisionModelResult | null>(null);
  const [loadingEv, setLoadingEv] = useState(false);
  const [showEvPillars, setShowEvPillars] = useState(false);
  const [providerTests, setProviderTests] = useState<
    Record<string, { status: string; latencyMs?: number; reason?: string; testing?: boolean }>
  >({});

  const [activeView, setActiveView] = useState<
    "chat" | "trades" | "memory" | "skills" | "tools" | "briefings" | "api"
  >("chat");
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

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [inputText]);

  const stopStreaming = () => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
  };

  const refreshSidebarData = useCallback(async () => {
    const [statusRes, tradesRes, memRes, skillsRes, toolsRes, briefRes] =
      await Promise.allSettled([
        fetch("/api/agent/status").then((r) => r.json()),
        fetch("/api/agent/trades?limit=20").then((r) => r.json()),
        fetch("/api/agent/memories").then((r) => r.json()),
        fetch("/api/agent/skills").then((r) => r.json()),
        fetch("/api/agent/tools").then((r) => r.json()),
        fetch("/api/agent/briefings?limit=15").then((r) => r.json()),
      ]);

    if (statusRes.status === "fulfilled" && statusRes.value?.status === "ok") {
      setAgentStatus(statusRes.value);
    }
    if (tradesRes.status === "fulfilled" && Array.isArray(tradesRes.value?.trades)) {
      setTrades(tradesRes.value.trades);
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

    setActiveView("chat");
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
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId ? { ...m, content: m.content + ev.delta } : m
                )
              );
            } else if (ev.type === "tool_start" && Array.isArray(ev.toolCalls)) {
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
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId
                    ? { ...m, proposedTrades: [...(m.proposedTrades ?? []), trade] }
                    : m
                )
              );
              setTrades((prev) => [trade, ...prev.filter((t) => t.id !== trade.id)]);
            } else if (ev.type === "done") {
              const replyText = typeof ev.reply === "string" ? ev.reply : "";
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId && !m.content && replyText
                    ? { ...m, content: replyText }
                    : m
                )
              );
            } else if (ev.type === "error") {
              const reason = String(ev.reason ?? "Terjadi gangguan pada Agent.");
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId
                    ? { ...m, content: m.content || `⚠️ ${reason}` }
                    : m
                )
              );
            }
          } catch {
            // ignore partial SSE JSON lines
          }
        }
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

  return (
    <div className="h-full flex flex-col bg-[#10141C] text-ex-text">
      {/* Drawer Header */}
      <div className="shrink-0 h-12 px-4 border-b border-ex-border/80 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-6 h-6 rounded-lg bg-ex-blue/15 flex items-center justify-center text-ex-blue shrink-0">
            <Bot className="w-3.5 h-3.5" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-semibold tracking-tight text-ex-text truncate">
                Hermes AI
              </span>
              <span
                title={
                  agentStatus?.llm.configured
                    ? `LLM aktif (${agentStatus.llm.model})`
                    : "LLM Offline — EV Engine aktif"
                }
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                  agentStatus?.llm.configured ? "bg-ex-blue" : "bg-ex-yellow"
                }`}
              />
            </div>
            <div className="text-[10px] text-ex-muted truncate">
              {agentStatus?.llm.configured ? agentStatus.llm.model : "EV Engine Mode"} ·{" "}
              {agentStatus?.derivDemo.configured ? "Demo Siap" : "Demo Off"}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => void fetchLatestEv(true)}
            disabled={loadingEv}
            title="Hitung ulang EV Decision Engine"
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] text-ex-muted hover:text-ex-text hover:bg-white/[0.05] disabled:opacity-40 transition-colors"
          >
            <RefreshCw className={`w-3 h-3 ${loadingEv ? "animate-spin" : ""}`} />
            <span>EV</span>
          </button>
          <button
            type="button"
            onClick={() => {
              stopStreaming();
              setSessionId(null);
              setMessages([]);
              setActiveView("chat");
            }}
            title="Mulai percakapan baru"
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] text-ex-muted hover:text-ex-text hover:bg-white/[0.05] transition-colors"
          >
            <RotateCcw className="w-3 h-3" />
            <span>Baru</span>
          </button>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              title="Tutup panel (Esc)"
              className="p-1.5 rounded-md text-ex-muted hover:text-ex-text hover:bg-white/[0.06] transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {/* Underline Sub-navigation */}
      <div className="shrink-0 flex items-center gap-4 px-4 border-b border-ex-border/80 bg-[#0D1118] overflow-x-auto dock-scroll">
        {(
          [
            { id: "chat", label: "Chat", icon: MessageSquare },
            {
              id: "trades",
              label:
                pendingTrades.length > 0
                  ? `Trades (${pendingTrades.length})`
                  : `Trades`,
              icon: Activity,
            },
            { id: "memory", label: `Memory`, icon: Brain },
            { id: "skills", label: "Skills", icon: Sparkles },
            { id: "tools", label: `Tools`, icon: Wrench },
            { id: "briefings", label: "Briefings", icon: Bot },
            { id: "api", label: "API", icon: Plug },
          ] as const
        ).map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => setActiveView(id)}
            className={`inline-flex items-center gap-1.5 py-2 text-[11px] border-b-2 whitespace-nowrap transition-colors ${
              activeView === id
                ? "border-ex-blue text-ex-text font-medium"
                : "border-transparent text-ex-muted hover:text-ex-text"
            }`}
          >
            <Icon className="w-3 h-3" />
            <span>{label}</span>
          </button>
        ))}
      </div>

      {/* Sleek EV Snapshot Strip (visible in Chat view for instant context) */}
      {activeView === "chat" && (
        <div className="shrink-0 px-4 py-2 border-b border-ex-border/60 bg-[#0C1016]">
          {evDecision ? (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className={`text-[11px] font-semibold tracking-wide ${
                      evDecision.bias === "BULLISH"
                        ? "text-ex-blue"
                        : evDecision.bias === "BEARISH"
                        ? "text-ex-red"
                        : "text-ex-yellow"
                    }`}
                  >
                    {evDecision.bias}
                  </span>
                  {evDecision.expectedValueR !== null && (
                    <span
                      className={`text-[11px] font-medium tabular-nums ${
                        evDecision.expectedValueR > 0 ? "text-ex-blue" : "text-ex-red"
                      }`}
                    >
                      EV {evDecision.expectedValueR > 0 ? "+" : ""}
                      {evDecision.expectedValueR.toFixed(2)}R
                    </span>
                  )}
                  <span className="text-[11px] text-ex-muted tabular-nums truncate">
                    Entry ${evDecision.entryPrice?.toFixed(2) ?? "--"} · R:R{" "}
                    {evDecision.riskReward?.toFixed(1) ?? "--"}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setShowEvPillars((v) => !v)}
                  className="inline-flex items-center gap-0.5 text-[11px] text-ex-muted hover:text-ex-text shrink-0 transition-colors"
                >
                  <span>Pilar</span>
                  {showEvPillars ? (
                    <ChevronDown className="w-3 h-3" />
                  ) : (
                    <ChevronRight className="w-3 h-3" />
                  )}
                </button>
              </div>

              {evDecision.eventRiskWarning && (
                <div className="text-[10px] text-ex-yellow/90 truncate">
                  ⚠ {evDecision.eventRiskWarning}
                </div>
              )}

              {decisionModel?.review && (
                <div className="rounded-md border border-ex-blue/25 bg-ex-blue/[0.06] px-2 py-1 text-[10px] text-ex-text/90">
                  <span className="font-semibold text-ex-blue">
                    {decisionModel.model} ({decisionModel.review.action}):
                  </span>{" "}
                  {decisionModel.review.rationale}
                </div>
              )}

              {showEvPillars && (
                <div className="pt-1.5 space-y-1.5 border-t border-ex-border/50">
                  <div className="text-[10px] text-ex-muted tabular-nums flex gap-3">
                    <span>SL ${evDecision.stopLoss?.toFixed(2) ?? "--"}</span>
                    <span>TP ${evDecision.takeProfit?.toFixed(2) ?? "--"}</span>
                    <span>Conf {evDecision.confidencePct.toFixed(0)}%</span>
                  </div>
                  <div className="space-y-1">
                    {evDecision.components.map((comp) => (
                      <div
                        key={comp.name}
                        className="flex items-center justify-between text-[10px] gap-2"
                        title={comp.summary}
                      >
                        <span className="text-ex-muted truncate">{comp.label}</span>
                        <span
                          className={`font-medium tabular-nums shrink-0 ${
                            !comp.available
                              ? "text-ex-muted/60"
                              : comp.score > 0.1
                              ? "text-ex-blue"
                              : comp.score < -0.1
                              ? "text-ex-red"
                              : "text-ex-text"
                          }`}
                        >
                          {comp.available
                            ? `${comp.score > 0 ? "+" : ""}${comp.score.toFixed(2)}`
                            : "N/A"}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="text-[11px] text-ex-muted">Menghitung EV Decision Engine...</div>
          )}
        </div>
      )}

      {/* Main Content Area */}
      {activeView === "chat" ? (
        <div className="flex-1 min-h-0 flex flex-col">
          {/* Editorial Message Feed */}
          <div className="flex-1 min-h-0 overflow-y-auto px-4 py-4 space-y-5 dock-scroll">
            {messages.length === 0 && (
              <div className="h-full flex flex-col justify-end pb-2 space-y-5">
                <div className="space-y-1.5">
                  <div className="text-sm font-semibold text-ex-text tracking-tight">
                    Asisten Riset & Eksekusi XAU/USD
                  </div>
                  <p className="text-xs text-ex-muted leading-relaxed">
                    Tanya pergerakan harga, kalender makro, atau ajukan proposal Deriv Demo
                    berbasis Expected Value.
                  </p>
                </div>

                <div className="rounded-xl border border-ex-border/70 bg-[#0C1016] divide-y divide-ex-border/50 overflow-hidden">
                  {[
                    "Kenapa XAU/USD bergerak hari ini? Cek berita & teknikal 1H.",
                    "Jelaskan keputusan EV Engine saat ini beserta titik invalidasinya.",
                    "Cek jadwal NFP/CPI terdekat dan histori reaksi XAU/USD.",
                    "Cek setup Deriv Demo ber-EV positif dan ajukan proposal stake $15.",
                  ].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => void sendMessage(preset)}
                      className="w-full flex items-center justify-between gap-2.5 px-3 py-2.5 text-left text-xs text-ex-text/85 hover:text-ex-text hover:bg-white/[0.03] transition-colors group"
                    >
                      <span className="leading-snug">{preset}</span>
                      <ArrowUpRight className="w-3.5 h-3.5 text-ex-muted/60 group-hover:text-ex-blue shrink-0 transition-colors" />
                    </button>
                  ))}
                </div>
              </div>
            )}

            {messages.map((msg, msgIdx) => {
              const isLastAssistant =
                msg.role === "assistant" && msgIdx === messages.length - 1;

              if (msg.role === "user") {
                return (
                  <div key={msg.id} className="flex justify-end">
                    <div className="max-w-[86%] rounded-2xl rounded-br-sm bg-[#1B2333] px-3.5 py-2.5 text-[13px] leading-[1.5] text-ex-text whitespace-pre-wrap break-words">
                      {msg.content}
                    </div>
                  </div>
                );
              }

              return (
                <div key={msg.id} className="space-y-2 pr-1">
                  <div className="flex items-center gap-2 text-[11px] text-ex-muted">
                    <span className="font-medium text-ex-text/80">Hermes</span>
                    {msg.tools && msg.tools.length > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedTools((prev) => ({
                            ...prev,
                            [msg.id]: !prev[msg.id],
                          }))
                        }
                        className="inline-flex items-center gap-1 rounded-full bg-white/[0.05] px-2 py-0.5 text-[10px] text-ex-muted hover:text-ex-text transition-colors"
                      >
                        <Wrench className="w-2.5 h-2.5 text-ex-blue" />
                        <span>{msg.tools.length} tool</span>
                        {expandedTools[msg.id] ? (
                          <ChevronDown className="w-2.5 h-2.5" />
                        ) : (
                          <ChevronRight className="w-2.5 h-2.5" />
                        )}
                      </button>
                    )}
                  </div>

                  {msg.tools && msg.tools.length > 0 && expandedTools[msg.id] && (
                    <div className="space-y-1 rounded-lg bg-[#0B0E14] px-3 py-2 border border-ex-border/60">
                      {msg.tools.map((t, idx) => (
                        <div
                          key={`${t.name}_${idx}`}
                          className="text-[10px] font-mono text-ex-muted break-all"
                        >
                          <span className={t.ok === false ? "text-ex-red" : "text-ex-blue"}>
                            #{t.iteration} {t.name}
                          </span>{" "}
                          <span className="opacity-70">{t.arguments}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {msg.content ? (
                    <div className="text-[13px] leading-[1.6] text-ex-text/95 whitespace-pre-wrap break-words">
                      {msg.content}
                    </div>
                  ) : isLastAssistant && isStreaming ? (
                    <div className="flex items-center gap-1.5 py-1 text-xs text-ex-muted">
                      <span className="w-1.5 h-1.5 rounded-full bg-ex-blue animate-pulse" />
                      <span className="w-1.5 h-1.5 rounded-full bg-ex-blue/70 animate-pulse delay-150" />
                      <span className="w-1.5 h-1.5 rounded-full bg-ex-blue/40 animate-pulse delay-300" />
                      <span className="ml-1 text-[11px]">Menganalisis data market...</span>
                    </div>
                  ) : null}

                  {msg.proposedTrades &&
                    msg.proposedTrades.map((trade) => (
                      <div
                        key={trade.id}
                        className="mt-2 rounded-xl border border-ex-yellow/35 bg-ex-yellow/[0.06] p-3 space-y-2"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-ex-text">
                            Proposal Demo · {trade.contractType}
                          </span>
                          <Badge tone={tradeStatusTone(trade.status)}>{trade.status}</Badge>
                        </div>
                        <div className="text-[11px] text-ex-muted tabular-nums">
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
                              className="inline-flex items-center gap-1.5 rounded-lg bg-ex-blue px-3 py-1.5 text-[11px] font-medium text-white hover:opacity-90 disabled:opacity-50"
                            >
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              Setujui & Eksekusi (Demo)
                            </button>
                            <button
                              type="button"
                              disabled={tradeBusyId === trade.id}
                              onClick={() => void handleTradeAction(trade.id, "reject")}
                              className="inline-flex items-center gap-1 rounded-lg border border-ex-border px-2.5 py-1.5 text-[11px] text-ex-muted hover:text-ex-red disabled:opacity-50"
                            >
                              <XCircle className="w-3.5 h-3.5" />
                              Batalkan
                            </button>
                          </div>
                        )}
                      </div>
                    ))}
                </div>
              );
            })}
            <div ref={chatEndRef} />
          </div>

          {/* Floating Unified Composer */}
          <div className="shrink-0 px-3 pt-1 pb-3">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void sendMessage();
              }}
              className="rounded-2xl border border-ex-border/90 bg-[#0B0E14] shadow-[0_6px_24px_rgba(0,0,0,0.35)] focus-within:border-ex-blue/60 focus-within:bg-[#0D121B] transition-colors"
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
                    ? "Minta analisis & proposal Deriv Demo..."
                    : "Tanyakan apa saja soal XAU/USD..."
                }
                className="w-full resize-none bg-transparent border-0 px-3.5 pt-3 pb-1.5 text-[13px] leading-[1.45] text-ex-text placeholder:text-ex-muted/70 focus:outline-none max-h-[140px] dock-scroll"
              />

              <div className="flex items-center justify-between gap-2 px-2.5 pb-2 pt-1">
                <div className="inline-flex items-center rounded-lg bg-[#141A24] p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setChatMode("qa")}
                    className={`px-2 py-0.5 rounded-md transition-colors ${
                      chatMode === "qa"
                        ? "bg-white/[0.09] text-ex-text font-medium"
                        : "text-ex-muted hover:text-ex-text"
                    }`}
                  >
                    Tanya Market
                  </button>
                  <button
                    type="button"
                    onClick={() => setChatMode("auto_trade")}
                    className={`px-2 py-0.5 rounded-md transition-colors ${
                      chatMode === "auto_trade"
                        ? "bg-ex-yellow/20 text-ex-yellow font-medium"
                        : "text-ex-muted hover:text-ex-text"
                    }`}
                  >
                    Auto-Trade
                  </button>
                </div>

                <div className="flex items-center gap-2">
                  <span className="hidden sm:inline text-[10px] text-ex-muted/60">
                    Shift+↵ baris
                  </span>
                  {isStreaming ? (
                    <button
                      type="button"
                      onClick={stopStreaming}
                      title="Hentikan respons"
                      className="w-7 h-7 rounded-lg bg-white/[0.1] hover:bg-ex-red/20 text-ex-text hover:text-ex-red flex items-center justify-center transition-colors"
                    >
                      <Square className="w-3 h-3 fill-current" />
                    </button>
                  ) : (
                    <button
                      type="submit"
                      disabled={!inputText.trim()}
                      title="Kirim pesan (Enter)"
                      className={`w-7 h-7 rounded-lg flex items-center justify-center transition-all ${
                        inputText.trim()
                          ? "bg-ex-blue text-white hover:opacity-90"
                          : "bg-white/[0.06] text-ex-muted/50 cursor-not-allowed"
                      }`}
                    >
                      <ArrowUp className="w-4 h-4" />
                    </button>
                  )}
                </div>
              </div>
            </form>
            <div className="mt-1.5 px-1 flex items-center gap-1.5 text-[10px] text-ex-muted/75">
              <ShieldAlert className="w-3 h-3 shrink-0 text-ex-yellow/80" />
              <span>Riset kuantitatif & akun Demo Deriv · Wajib konfirmasi 1-klik</span>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-2.5 dock-scroll">
          {activeView === "trades" && (
            <Section
              label="Eksekusi Deriv Demo (frxXAUUSD)"
              first
              aside={
                <ActionButton
                  onClick={() =>
                    void fetch("/api/agent/trades/sync", { method: "POST" }).then(() =>
                      refreshSidebarData()
                    )
                  }
                >
                  Sync PnL
                </ActionButton>
              }
            >
              {trades.length === 0 ? (
                <EmptyNote>Belum ada proposal atau eksekusi Demo trade.</EmptyNote>
              ) : (
                trades.map((t) => (
                  <div
                    key={t.id}
                    className="rounded border border-ex-border bg-ex-bg/70 p-2.5 space-y-1.5 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold">
                        {t.contractType} · ${t.stakeUsd} (x{t.multiplier})
                      </span>
                      <Badge tone={tradeStatusTone(t.status)}>{t.status}</Badge>
                    </div>
                    <div className="text-[11px] text-ex-muted tabular-nums">
                      {t.derivAccountId ?? "Demo"} · Spot {t.entrySpot?.toFixed(2) ?? "--"} · EV{" "}
                      {t.expectedValueR?.toFixed(2) ?? "--"}R
                      {t.pnlUsd !== null && (
                        <span
                          className={`ml-2 font-semibold ${
                            t.pnlUsd >= 0 ? "text-ex-blue" : "text-ex-red"
                          }`}
                        >
                          PnL {t.pnlUsd >= 0 ? "+" : ""}${t.pnlUsd.toFixed(2)}
                        </span>
                      )}
                    </div>
                    {t.status === "pending_approval" && (
                      <div className="flex gap-2 pt-1">
                        <ActionButton
                          onClick={() => void handleTradeAction(t.id, "approve")}
                          disabled={tradeBusyId === t.id}
                        >
                          Setujui Demo
                        </ActionButton>
                        <ActionButton
                          onClick={() => void handleTradeAction(t.id, "reject")}
                          disabled={tradeBusyId === t.id}
                        >
                          Batalkan
                        </ActionButton>
                      </div>
                    )}
                    {t.status === "open" && (
                      <div className="pt-1">
                        <ActionButton
                          onClick={() => void handleTradeAction(t.id, "close")}
                          disabled={tradeBusyId === t.id}
                        >
                          Tutup Kontrak
                        </ActionButton>
                      </div>
                    )}
                  </div>
                ))
              )}
            </Section>
          )}

          {activeView === "memory" && (
            <div className="space-y-3">
              <form
                onSubmit={handleSaveMemory}
                className="space-y-2 rounded border border-ex-border p-2.5 bg-ex-bg/70"
              >
                <div className="flex gap-1.5">
                  <select
                    value={memScope}
                    onChange={(e) =>
                      setMemScope(e.target.value as AgentMemoryItem["scope"])
                    }
                    className="bg-ex-surface border border-ex-border rounded px-2 py-1 text-[11px] text-ex-text"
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
                    className="flex-1 min-w-0 bg-ex-surface border border-ex-border rounded px-2 py-1 text-[11px] text-ex-text"
                  />
                </div>
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={memContent}
                    onChange={(e) => setMemContent(e.target.value)}
                    placeholder="Isi memori persisten..."
                    className="flex-1 min-w-0 bg-ex-surface border border-ex-border rounded px-2 py-1 text-[11px] text-ex-text"
                  />
                  <button
                    type="submit"
                    className="inline-flex items-center gap-1 rounded bg-ex-blue px-2.5 py-1 text-[11px] text-white shrink-0"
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
                    className="rounded border border-ex-border bg-ex-bg/70 p-2 text-xs flex items-start justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 mb-0.5">
                        <Badge tone="muted">{m.scope}</Badge>
                        <span className="font-mono text-[11px] text-ex-text truncate">
                          {m.key}
                        </span>
                      </div>
                      <p className="text-[11px] text-ex-muted break-words">{m.content}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleDeleteMemory(m.id)}
                      title="Hapus memori"
                      className="text-ex-muted hover:text-ex-red p-1 shrink-0"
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
                  className="rounded border border-ex-border bg-ex-bg/70 p-2.5 text-xs space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-semibold text-ex-blue truncate">
                      {s.name}
                    </span>
                    <ActionButton onClick={() => void handleOpenSkill(s.name)}>
                      Playbook
                    </ActionButton>
                  </div>
                  <p className="text-[11px] text-ex-muted">{s.description}</p>
                </div>
              ))}
              {selectedSkillBody && (
                <div className="rounded border border-ex-blue/30 bg-ex-bg p-2.5 text-[11px] whitespace-pre-wrap text-ex-text/90">
                  <div className="flex items-center justify-between mb-1.5 font-semibold text-ex-blue">
                    <span>SKILL: {selectedSkillBody.name}</span>
                    <button
                      type="button"
                      onClick={() => setSelectedSkillBody(null)}
                      className="text-ex-muted hover:text-ex-text"
                    >
                      Tutup
                    </button>
                  </div>
                  {selectedSkillBody.content}
                </div>
              )}
            </div>
          )}

          {activeView === "tools" && (
            <div className="space-y-1.5">
              {tools.map((t) => (
                <div
                  key={t.name}
                  className="rounded border border-ex-border bg-ex-bg/70 p-2 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[11px] text-ex-text font-medium truncate">
                      {t.name}
                    </span>
                    <Badge tone={t.mode === "propose_trade" ? "yellow" : "muted"}>
                      {t.category}
                    </Badge>
                  </div>
                  <p className="text-[11px] text-ex-muted mt-0.5">{t.description}</p>
                </div>
              ))}
            </div>
          )}

          {activeView === "briefings" && (
            <Section
              label="Auto-Briefing & Log EV"
              first
              aside={
                <ActionButton onClick={() => void handleGenerateBriefing()}>
                  Buat Briefing
                </ActionButton>
              }
            >
              {briefings.length === 0 ? (
                <EmptyNote>Belum ada log briefing Agent.</EmptyNote>
              ) : (
                briefings.map((b) => (
                  <div
                    key={b.id}
                    className="rounded border border-ex-border bg-ex-bg/70 p-2.5 text-xs space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <Badge tone={biasTone(b.bias)}>{b.bias}</Badge>
                        <Badge tone="muted">{b.triggerSource}</Badge>
                      </div>
                      <span className={`text-[11px] tabular-nums ${toneText.muted}`}>
                        {formatUtcShort(b.createdAt)}
                      </span>
                    </div>
                    <div className="text-[11px] text-ex-muted tabular-nums">
                      Entry {b.entryPrice?.toFixed(2) ?? "--"} · EV{" "}
                      {b.expectedValueR ?? "--"}R · Conf {b.confidencePct ?? "--"}%
                    </div>
                    {b.llmNarrative && (
                      <p className="text-[11px] text-ex-text/90 leading-relaxed">
                        {b.llmNarrative}
                      </p>
                    )}
                  </div>
                ))
              )}
            </Section>
          )}

          {activeView === "api" && (
            <Section label="API Provider Chat & Decision Model" first>
              {agentStatus?.providers ? (
                Object.values(agentStatus.providers).map((prov) => {
                  const testState = providerTests[prov.role];
                  return (
                    <div
                      key={prov.role}
                      className="rounded-lg border border-ex-border bg-ex-bg/75 p-2.5 space-y-1.5 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-ex-text">{prov.label}</span>
                        <Badge tone={prov.configured ? "blue" : "yellow"}>
                          {prov.configured ? "Aktif" : "Belum Diset"}
                        </Badge>
                      </div>
                      <div className="text-[11px] text-ex-muted break-all">
                        Model: <span className="text-ex-text">{prov.model}</span>
                      </div>
                      <div className="text-[10px] font-mono text-ex-muted break-all">
                        API: {prov.endpoint}
                      </div>
                      <div className="text-[10px] font-mono text-ex-muted break-all">
                        Upstream: {prov.baseUrl}
                        {prov.keyMasked ? ` · Key ${prov.keyMasked}` : ""}
                      </div>
                      <div className="text-[10px] text-ex-muted">
                        Env: {prov.requiredEnv.join(" · ")}
                      </div>
                      <div className="flex items-center justify-between gap-2 pt-1">
                        <ActionButton
                          onClick={() => void handleTestProvider(prov.role)}
                          disabled={testState?.testing}
                        >
                          {testState?.testing ? "Menguji..." : "Tes Koneksi"}
                        </ActionButton>
                        {testState && !testState.testing && (
                          <span
                            className={`text-[10px] truncate ${
                              testState.status === "ok"
                                ? "text-ex-blue"
                                : testState.status === "unavailable"
                                ? "text-ex-yellow"
                                : "text-ex-red"
                            }`}
                            title={testState.reason}
                          >
                            {testState.status.toUpperCase()}
                            {testState.latencyMs !== undefined ? ` (${testState.latencyMs}ms)` : ""}
                            {testState.reason ? ` — ${testState.reason}` : ""}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })
              ) : (
                <EmptyNote>Memuat konfigurasi provider...</EmptyNote>
              )}
            </Section>
          )}
        </div>
      )}

      {/* Compact Non-Advisory Footer for non-chat inspector views */}
      {activeView !== "chat" && (
        <div className="shrink-0 px-3 py-1.5 border-t border-ex-border bg-ex-bg/50 text-[10px] text-ex-muted leading-tight flex items-center gap-1.5">
          <ShieldAlert className="w-3 h-3 shrink-0 text-ex-yellow" />
          <span>
            Riset kuantitatif & akun Demo Deriv (is_virtual=1). Wajib konfirmasi 1-klik.
          </span>
        </div>
      )}
    </div>
  );
}
