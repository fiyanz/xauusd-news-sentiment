import crypto from "node:crypto";
import { agentDecisions, agentMessages, agentSessions, db, desc, eq } from "@repo/database";
import type { EVDecisionReport, TradeProposal } from "@repo/types";
import {
  createLlmClientForRole,
  type OpenAICompatibleClient,
  type LlmChatMessage,
  type LlmToolCall,
} from "./llm-client.js";
import type { AgentSkillSummary } from "./skills.js";
import { listAgentSkills } from "./skills.js";
import {
  computeAndOptionallyPersistEvDecision,
  createAgentTools,
  executeAgentTool,
  toOpenAITools,
  type AgentToolSpec,
  type ToolExecutionContext,
} from "./tools.js";

/**
 * Hermes-style multi-round ReAct Agent runtime with tool-call tracing,
 * persistent Postgres sessions, dual Q&A / Auto-Trade prompt discipline,
 * and deterministic EV Decision fallback when LLM is unconfigured.
 */

export interface StoredAgentMessage {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "tool";
  content: string;
  toolCallsJson: string | null;
  decisionId: string | null;
  createdAt: number;
}

export interface StoredAgentSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
}

export interface AgentSessionStorePort {
  ensureSession(sessionId?: string | null, firstUserMessage?: string): Promise<StoredAgentSession>;
  listSessions(limit?: number): Promise<StoredAgentSession[]>;
  getMessages(sessionId: string, limit?: number): Promise<StoredAgentMessage[]>;
  appendMessage(msg: Omit<StoredAgentMessage, "id" | "createdAt">): Promise<StoredAgentMessage>;
  deleteSession(sessionId: string): Promise<boolean>;
}

export const drizzleSessionStore: AgentSessionStorePort = {
  async ensureSession(sessionId, firstUserMessage) {
    const nowSec = Math.floor(Date.now() / 1000);
    if (sessionId) {
      const existing = await db
        .select()
        .from(agentSessions)
        .where(eq(agentSessions.id, sessionId))
        .limit(1);
      if (existing[0]) {
        await db
          .update(agentSessions)
          .set({ updatedAt: nowSec })
          .where(eq(agentSessions.id, sessionId));
        return existing[0];
      }
    }

    const id = sessionId || `ses_${crypto.randomUUID()}`;
    const rawTitle = (firstUserMessage || "Sesi XAU/USD Agent").trim().replace(/\s+/g, " ");
    const title = rawTitle.slice(0, 72) || "Sesi XAU/USD Agent";
    const [inserted] = await db
      .insert(agentSessions)
      .values({ id, title, createdAt: nowSec, updatedAt: nowSec })
      .returning();
    return inserted!;
  },

  async listSessions(limit = 30) {
    return db
      .select()
      .from(agentSessions)
      .orderBy(desc(agentSessions.updatedAt))
      .limit(Math.min(Math.max(limit, 1), 100));
  },

  async getMessages(sessionId, limit = 40) {
    const rows = await db
      .select()
      .from(agentMessages)
      .where(eq(agentMessages.sessionId, sessionId))
      .orderBy(desc(agentMessages.createdAt))
      .limit(Math.min(Math.max(limit, 1), 100));
    rows.reverse();
    return rows.map((r) => ({
      ...r,
      role: r.role as StoredAgentMessage["role"],
    }));
  },

  async appendMessage(msg) {
    const [inserted] = await db
      .insert(agentMessages)
      .values({
        id: `msg_${crypto.randomUUID()}`,
        sessionId: msg.sessionId,
        role: msg.role,
        content: msg.content,
        toolCallsJson: msg.toolCallsJson,
        decisionId: msg.decisionId,
        createdAt: Math.floor(Date.now() / 1000),
      })
      .returning();
    return {
      ...inserted!,
      role: inserted!.role as StoredAgentMessage["role"],
    };
  },

  async deleteSession(sessionId) {
    const deleted = await db
      .delete(agentSessions)
      .where(eq(agentSessions.id, sessionId))
      .returning({ id: agentSessions.id });
    return deleted.length > 0;
  },
};

export function createInMemorySessionStore(): AgentSessionStorePort {
  const sessions = new Map<string, StoredAgentSession>();
  const messages: StoredAgentMessage[] = [];
  let seq = 1;

  return {
    async ensureSession(sessionId, firstUserMessage) {
      const nowSec = Math.floor(Date.now() / 1000);
      if (sessionId && sessions.has(sessionId)) {
        const s = sessions.get(sessionId)!;
        const updated = { ...s, updatedAt: nowSec };
        sessions.set(sessionId, updated);
        return updated;
      }
      const id = sessionId || `ses_${crypto.randomUUID()}`;
      const title = (firstUserMessage || "Sesi XAU/USD Agent").trim().slice(0, 72);
      const created = { id, title, createdAt: nowSec, updatedAt: nowSec };
      sessions.set(id, created);
      return created;
    },
    async listSessions(limit = 30) {
      return Array.from(sessions.values())
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, limit);
    },
    async getMessages(sessionId, limit = 40) {
      return messages.filter((m) => m.sessionId === sessionId).slice(-limit);
    },
    async appendMessage(msg) {
      const created: StoredAgentMessage = {
        ...msg,
        id: `msg_${seq++}`,
        createdAt: Math.floor(Date.now() / 1000),
      };
      messages.push(created);
      return created;
    },
    async deleteSession(sessionId) {
      return sessions.delete(sessionId);
    },
  };
}

export type AgentStreamEvent =
  | { type: "session"; sessionId: string }
  | { type: "tool_start"; iteration: number; toolCalls: Array<{ id: string; name: string; arguments: string }> }
  | { type: "tool_result"; iteration: number; tool: string; ok: boolean; result: unknown }
  | { type: "ev_decision"; decisionId: string | null; report: EVDecisionReport }
  | { type: "trade_proposal"; trade: TradeProposal }
  | { type: "token"; delta: string }
  | {
      type: "done";
      status: "ok" | "unavailable" | "error";
      sessionId: string;
      reply: string;
      iterations: number;
      toolTrace: ToolTraceEntry[];
      proposedTrades: TradeProposal[];
      latestEvDecision: { id: string | null; report: EVDecisionReport } | null;
      reason?: string;
    }
  | { type: "error"; reason: string };

export interface ToolTraceEntry {
  iteration: number;
  name: string;
  arguments: string;
  ok: boolean;
  result: unknown;
}

export interface RunAgentTurnInput {
  message: string;
  sessionId?: string | null;
  mode?: "qa" | "auto_trade";
  onEvent?: (event: AgentStreamEvent) => void;
  signal?: AbortSignal;
}

export interface AgentRunnerDeps {
  llmClient?: OpenAICompatibleClient;
  toolContext: ToolExecutionContext;
  sessionStore?: AgentSessionStorePort;
  tools?: AgentToolSpec[];
  maxIterations?: number;
}

export function buildAgentSystemPrompt(params: {
  skills: AgentSkillSummary[];
  memoriesText: string;
  nowUtcIso: string;
  mode?: "qa" | "auto_trade";
}): string {
  const skillIndex =
    params.skills.length > 0
      ? params.skills.map((s) => `- ${s.name}: ${s.description}`).join("\n")
      : "- (Belum ada skill termuat)";

  const modeHint =
    params.mode === "auto_trade"
      ? "MODE SAAT INI: Permintaan analisis & eksekusi trade (Deriv Demo Multipliers). Jalankan get_ev_decision dan cek guardrail sebelum memakai deriv_propose_trade."
      : "MODE DEFAULT: Tanya-jawab & riset market XAU/USD (Dual Mode). Jangan memanggil deriv_propose_trade kecuali user secara eksplisit meminta membuka posisi/auto-trade.";

  return [
    "Anda adalah Hermes XAUUSD AI Agent — asisten riset kuantitatif emas spot (XAU/USD) dan pengambil keputusan berbasis Expected Value (EV).",
    `Waktu UTC saat ini: ${params.nowUtcIso}`,
    modeHint,
    "",
    "ATURAN UTAMA (WAJIB DIPATUHI):",
    "1. Selalu gunakan data nyata dari tool. DILARANG mengarang harga, skor EV, headline berita, atau ID trade. Jika suatu tool mengembalikan status 'unavailable', laporkan jujur apa adanya.",
    "2. Tanya-Jawab Market: Untuk pertanyaan umum (kenapa emas naik/turun, dampak CPI/NFP/FOMC/PCE, proyeksi event mendatang, tren teknikal, COT, prediksi ML), panggil tool read-only yang relevan lalu jawab terstruktur dalam Bahasa Indonesia. Prioritaskan get_upcoming_event_forecasts saat ditanya proyeksi rilis makro berikutnya dan skenario XAU/USD pra-rilis.",
    "3. Deriv Demo Auto-Trade: Jika user meminta trade/auto-trade:",
    "   - Wajib jalankan get_ev_decision & deriv_account_status terlebih dahulu (dan load_skill('deriv-auto-trade') bila perlu).",
    "   - Jika EV bias adalah WAIT atau expectedValueR <= 0.15, TOLAK dengan sopan dan jelaskan alasannya.",
    "   - Gunakan deriv_propose_trade untuk membuat proposal berstatus pending_approval (TIDAK PERNAH auto-buy tanpa klik setuju dari user) dan selalu jelaskan bahwa eksekusi terbatas pada akun Demo Deriv (frxXAUUSD Multipliers).",
    "4. Memory & Skill: Panggil memory_search jika butuh preferensi/pelajaran user, dan memory_save hanya untuk preferensi atau lesson jangka panjang. Gunakan load_skill saat butuh SOP domain lengkap.",
    "5. Sertakan catatan non-advisory singkat (riset kuantitatif, bukan nasihat investasi/jaminan profit) bila membahas proyeksi arah atau setup trading.",
    "",
    "DAFTAR DOMAIN SKILLS TERSEDIA (muat detailnya lewat tool load_skill):",
    skillIndex,
    "",
    "MEMORI PERSISTEN TERBARU:",
    params.memoriesText || "(Belum ada memori tersimpan)",
  ].join("\n");
}

function summarizeMemoriesForPrompt(
  memories: Array<{ scope: string; key: string; content: string; importance: number }>
): string {
  if (memories.length === 0) return "";
  return memories
    .slice(0, 8)
    .map((m) => `[${m.scope} | imp=${m.importance}] ${m.key}: ${m.content}`)
    .join("\n");
}

const TOOL_TIMEOUT_MS = 25_000;

function formatToolResultForModel(result: unknown): string {
  const json = JSON.stringify(result);
  // Keep prompt compact on huge candle arrays while preserving analytical numbers
  return json.length > 4500 ? `${json.slice(0, 4500)}... [truncated]` : json;
}

async function executeToolSafely(
  tools: AgentToolSpec[],
  name: string,
  rawArgs: string,
  ctx: ToolExecutionContext,
  timeoutMs = TOOL_TIMEOUT_MS
): Promise<{ ok: boolean; result: unknown }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const execPromise = executeAgentTool(tools, name, rawArgs, ctx);
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Tool ${name} melebihi batas waktu ${Math.round(timeoutMs / 1000)} detik.`)),
        timeoutMs
      );
    });
    return await Promise.race([execPromise, timeoutPromise]);
  } catch (error) {
    return {
      ok: false,
      result: {
        status: "error",
        tool: name,
        error: error instanceof Error ? error.message : String(error),
      },
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class XauusdAgentRunner {
  private readonly llmClient: OpenAICompatibleClient;
  private readonly toolContext: ToolExecutionContext;
  private readonly sessionStore: AgentSessionStorePort;
  private readonly tools: AgentToolSpec[];
  private readonly maxIterations: number;

  constructor(deps: AgentRunnerDeps) {
    this.llmClient = deps.llmClient ?? createLlmClientForRole("chat");
    this.toolContext = deps.toolContext;
    this.sessionStore = deps.sessionStore ?? drizzleSessionStore;
    this.tools = deps.tools ?? createAgentTools();
    this.maxIterations = deps.maxIterations ?? 8;
  }

  getTools(): AgentToolSpec[] {
    return this.tools;
  }

  async runTurn(input: RunAgentTurnInput): Promise<{
    status: "ok" | "unavailable" | "error";
    sessionId: string;
    reply: string;
    iterations: number;
    toolTrace: ToolTraceEntry[];
    proposedTrades: TradeProposal[];
    latestEvDecision: { id: string | null; report: EVDecisionReport } | null;
    reason?: string;
  }> {
    const emit = (ev: AgentStreamEvent) => input.onEvent?.(ev);
    const session = await this.sessionStore.ensureSession(input.sessionId, input.message);
    this.toolContext.sessionId = session.id;
    emit({ type: "session", sessionId: session.id });

    await this.sessionStore.appendMessage({
      sessionId: session.id,
      role: "user",
      content: input.message,
      toolCallsJson: null,
      decisionId: null,
    });

    const toolTrace: ToolTraceEntry[] = [];
    const proposedTrades: TradeProposal[] = [];
    let latestEvDecision: { id: string | null; report: EVDecisionReport } | null = null;

    if (!this.llmClient.isConfigured()) {
      const evFallback = await computeAndOptionallyPersistEvDecision(this.toolContext, "chat").catch(
        () => null
      );
      if (evFallback) {
        latestEvDecision = { id: evFallback.decisionId, report: evFallback.report };
        emit({ type: "ev_decision", decisionId: evFallback.decisionId, report: evFallback.report });
      }
      const reply = [
        "⚠️ LLM upstream belum aktif karena `LLM_API_KEY` belum diset di `.env`.",
        evFallback
          ? `Namun **EV Quantitative Decision Engine** tetap berjalan deterministik: bias saat ini **${evFallback.report.bias}** (skor ${evFallback.report.compositeScore.toFixed(2)}, confidence ${evFallback.report.confidencePct.toFixed(1)}%, EV ${evFallback.report.expectedValueR ?? "N/A"}R).`
          : "Silakan isi `LLM_BASE_URL`, `LLM_API_KEY`, dan `LLM_MODEL` untuk mengaktifkan percakapan AI penuh.",
      ].join("\n\n");

      await this.sessionStore.appendMessage({
        sessionId: session.id,
        role: "assistant",
        content: reply,
        toolCallsJson: null,
        decisionId: evFallback?.decisionId ?? null,
      });

      const reason = "LLM_API_KEY belum dikonfigurasi";
      emit({
        type: "done",
        status: "unavailable",
        sessionId: session.id,
        reply,
        iterations: 0,
        toolTrace,
        proposedTrades,
        latestEvDecision,
        reason,
      });
      return {
        status: "unavailable",
        sessionId: session.id,
        reply,
        iterations: 0,
        toolTrace,
        proposedTrades,
        latestEvDecision,
        reason,
      };
    }

    const [skills, memories, history] = await Promise.all([
      listAgentSkills(this.toolContext.skillsDir).catch(() => []),
      this.toolContext.memory.listAll(8).catch(() => []),
      this.sessionStore.getMessages(session.id, 18).catch(() => []),
    ]);

    const systemPrompt = buildAgentSystemPrompt({
      skills,
      memoriesText: summarizeMemoriesForPrompt(memories),
      nowUtcIso: new Date().toISOString(),
      mode: input.mode,
    });

    const messages: LlmChatMessage[] = [{ role: "system", content: systemPrompt }];
    for (const msg of history) {
      if (msg.role === "user" || msg.role === "assistant") {
        messages.push({ role: msg.role, content: msg.content });
      }
    }

    const openAiTools = toOpenAITools(this.tools);
    const seenToolSignatures = new Set<string>();
    let finalReply = "";
    let iterations = 0;

    for (let iter = 1; iter <= this.maxIterations; iter++) {
      iterations = iter;
      const response = await this.llmClient.completeChat({
        messages,
        tools: openAiTools,
        stream: Boolean(input.onEvent),
        onToken: (delta) => emit({ type: "token", delta }),
        signal: input.signal,
      });

      if (response.status !== "ok") {
        const errReason = response.reason || "Gagal memperoleh respons dari LLM.";
        emit({ type: "error", reason: errReason });
        emit({
          type: "done",
          status: response.status,
          sessionId: session.id,
          reply: finalReply || errReason,
          iterations,
          toolTrace,
          proposedTrades,
          latestEvDecision,
          reason: errReason,
        });
        return {
          status: response.status,
          sessionId: session.id,
          reply: finalReply || errReason,
          iterations,
          toolTrace,
          proposedTrades,
          latestEvDecision,
          reason: errReason,
        };
      }

      if (response.toolCalls.length === 0) {
        finalReply = response.content.trim();
        break;
      }

      // Guard against infinite identical tool-call loops -> exit loop and run tool-free synthesis
      const duplicateCalls = response.toolCalls.filter((tc) =>
        seenToolSignatures.has(`${tc.name}::${tc.arguments}`)
      );
      if (duplicateCalls.length === response.toolCalls.length) {
        break;
      }
      for (const tc of response.toolCalls) {
        seenToolSignatures.add(`${tc.name}::${tc.arguments}`);
      }

      emit({ type: "tool_start", iteration: iter, toolCalls: response.toolCalls });

      messages.push({
        role: "assistant",
        content: response.content || "",
        tool_calls: response.toolCalls.map((tc: LlmToolCall) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: tc.arguments },
        })),
      });

      const results = await Promise.all(
        response.toolCalls.map(async (tc) => {
          const execRes = await executeToolSafely(
            this.tools,
            tc.name,
            tc.arguments,
            this.toolContext
          );
          return { tc, execRes };
        })
      );

      for (const { tc, execRes } of results) {
        toolTrace.push({
          iteration: iter,
          name: tc.name,
          arguments: tc.arguments,
          ok: execRes.ok,
          result: execRes.result,
        });
        emit({
          type: "tool_result",
          iteration: iter,
          tool: tc.name,
          ok: execRes.ok,
          result: execRes.result,
        });

        const payload = execRes.result as Record<string, unknown> | null;
        if (tc.name === "get_ev_decision" && payload && "report" in payload) {
          const evRes = payload as { decisionId?: string | null; report: EVDecisionReport };
          latestEvDecision = { id: evRes.decisionId ?? null, report: evRes.report };
          emit({ type: "ev_decision", decisionId: evRes.decisionId ?? null, report: evRes.report });
        }
        if (tc.name === "deriv_propose_trade" && payload?.status === "pending_approval" && payload.trade) {
          const trade = payload.trade as TradeProposal;
          proposedTrades.push(trade);
          emit({ type: "trade_proposal", trade });
        }

        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          name: tc.name,
          content: formatToolResultForModel(execRes.result),
        });
      }
    }

    if (!finalReply && toolTrace.length > 0 && !input.signal?.aborted) {
      const synthesisMessages: LlmChatMessage[] = [
        ...messages,
        {
          role: "user",
          content:
            "Semua data tool yang diperlukan sudah tersedia di atas. Susun jawaban akhir dalam Bahasa Indonesia yang ringkas, terstruktur (Markdown), dan merujuk angka nyata dari hasil tool tanpa memanggil tool lagi.",
        },
      ];
      const synthStream = await this.llmClient.completeChat({
        messages: synthesisMessages,
        tools: undefined,
        temperature: 0.25,
        stream: Boolean(input.onEvent),
        onToken: (delta) => emit({ type: "token", delta }),
        signal: input.signal,
      });
      if (synthStream.status === "ok" && synthStream.content.trim()) {
        finalReply = synthStream.content.trim();
      } else if (!input.signal?.aborted) {
        const synthFallback = await this.llmClient.completeChat({
          messages: synthesisMessages,
          tools: undefined,
          temperature: 0.25,
          stream: false,
          signal: input.signal,
        });
        if (synthFallback.status === "ok" && synthFallback.content.trim()) {
          finalReply = synthFallback.content.trim();
          emit({ type: "token", delta: finalReply });
        }
      }
    }

    if (!finalReply) {
      finalReply =
        "Analisis selesai melalui tool calls, silakan lihat detail metrik & keputusan pada panel hasil.";
    }

    await this.sessionStore.appendMessage({
      sessionId: session.id,
      role: "assistant",
      content: finalReply,
      toolCallsJson: toolTrace.length > 0 ? JSON.stringify(toolTrace) : null,
      decisionId: latestEvDecision?.id ?? null,
    });

    emit({
      type: "done",
      status: "ok",
      sessionId: session.id,
      reply: finalReply,
      iterations,
      toolTrace,
      proposedTrades,
      latestEvDecision,
    });

    return {
      status: "ok",
      sessionId: session.id,
      reply: finalReply,
      iterations,
      toolTrace,
      proposedTrades,
      latestEvDecision,
    };
  }

  /**
   * Generates a concise autonomous briefing (news shock or pre-event) using EV Decision Engine
   * and optional LLM narrative.
   */
  async generateBriefing(
    triggerSource: "auto_news" | "pre_event" | "manual",
    headlineContext?: string
  ): Promise<{
    decisionId: string | null;
    report: EVDecisionReport;
    narrative: string | null;
  }> {
    const { decisionId, report, decisionModel } = await computeAndOptionallyPersistEvDecision(
      this.toolContext,
      triggerSource,
      { withAiReview: true, contextNote: headlineContext }
    );

    let narrative: string | null = decisionModel?.review
      ? `[${decisionModel.model} · ${decisionModel.review.action}] ${decisionModel.review.rationale}`
      : null;
    if (!narrative && this.llmClient.isConfigured()) {
      const prompt = [
        `Trigger: ${triggerSource}`,
        headlineContext ? `Konteks: ${headlineContext}` : "",
        `EV Decision Snapshot: bias=${report.bias}, entry=${report.entryPrice}, sl=${report.stopLoss}, tp=${report.takeProfit}, rr=${report.riskReward}, evR=${report.expectedValueR}, conf=${report.confidencePct}%`,
        `Warning: ${report.eventRiskWarning || "-"}`,
        "Buat ringkasan briefing trading XAU/USD 3-4 kalimat dalam Bahasa Indonesia yang objektif dan sertakan catatan non-advisory.",
      ]
        .filter(Boolean)
        .join("\n");

      const llmRes = await this.llmClient.completeChat({
        messages: [
          {
            role: "system",
            content: "Anda menyusun market briefing XAU/USD singkat, berbasis data EV Decision Engine, tanpa mengarang angka.",
          },
          { role: "user", content: prompt },
        ],
        stream: false,
      });

      if (llmRes.status === "ok" && llmRes.content.trim()) {
        narrative = llmRes.content.trim();
        if (decisionId) {
          await db
            .update(agentDecisions)
            .set({ llmNarrative: narrative })
            .where(eq(agentDecisions.id, decisionId))
            .catch(() => {});
        }
      }
    }

    return { decisionId, report, narrative };
  }
}
