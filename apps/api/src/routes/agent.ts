import type { FastifyPluginAsync } from "fastify";
import {
  createHttpSentimentPeer,
  type FinancialClient,
  type SentimentPeerPort,
} from "@repo/financial-clients";
import {
  AgentMemoryScopeSchema,
  COMPLIANCE_DISCLAIMER_FR10,
  z,
  type EVDecisionReport,
} from "@repo/types";
import {
  createLlmClientForRole,
  maskSecret,
  type LlmChatMessage,
} from "../agent/llm-client.js";
import { drizzleMemoryStore } from "../agent/memory.js";
import { drizzleSessionStore, XauusdAgentRunner } from "../agent/runner.js";
import { listAgentSkills, loadAgentSkill } from "../agent/skills.js";
import {
  computeAndOptionallyPersistEvDecision,
  listRecentEvDecisions,
} from "../agent/ev-coordinator.js";
import {
  createAgentTools,
  createDefaultToolContext,
  executeAgentTool,
  zodToJsonSchema,
} from "../agent/tools.js";
import {
  approveAndBuyTradeProposal,
  closeOpenDemoTrade,
  createDefaultTradingClient,
  drizzleTradeStore,
  isDerivTradingConfigured,
  readDerivRiskLimits,
  rejectTradeProposal,
  syncOpenDemoTrades,
} from "../agent/trading.js";

/**
 * Fastify domain plugin for Hermes XAUUSD AI Agent, EV Decision Engine,
 * persistent Memory/Skills/Sessions, Auto-Briefings, and Deriv Demo Trades.
 */

const ChatBodySchema = z.object({
  message: z.string().min(1).max(4000),
  sessionId: z.string().nullable().optional(),
  mode: z.enum(["qa", "auto_trade"]).optional(),
  stream: z.boolean().optional(),
});

const MemoryBodySchema = z.object({
  scope: AgentMemoryScopeSchema,
  key: z.string().min(2).max(120),
  content: z.string().min(2).max(1000),
  importance: z.number().int().min(1).max(5).default(3),
});

const BriefingBodySchema = z.object({
  triggerSource: z.enum(["auto_news", "pre_event", "manual"]).default("manual"),
  headlineContext: z.string().max(600).optional(),
});

const DirectChatCompleteSchema = z.object({
  message: z.string().min(1).max(6000).optional(),
  messages: z
    .array(
      z.object({
        role: z.enum(["system", "user", "assistant"]),
        content: z.string(),
      })
    )
    .optional(),
  temperature: z.number().min(0).max(2).default(0.2),
  maxTokens: z.number().int().min(16).max(4096).optional(),
});

const DecisionEvaluateBodySchema = z.object({
  contextNote: z.string().max(1000).optional(),
  persist: z.boolean().default(true),
  withAiReview: z.boolean().default(true),
});

function buildProvidersInventory(sentimentBaseUrl: string) {
  const chatClient = createLlmClientForRole("chat");
  const chatCfg = chatClient.getConfig();
  const decisionClient = createLlmClientForRole("decision");
  const decisionCfg = decisionClient.getConfig();

  return {
    chatLlm: {
      role: "chat",
      label: "LLM Chat & Tool-Calling (OpenAI-Compatible)",
      configured: chatClient.isConfigured(),
      baseUrl: chatCfg.baseUrl,
      model: chatCfg.model,
      keyMasked: maskSecret(chatCfg.apiKey),
      endpoint: "/api/v1/agent/providers/chat/complete",
      requiredEnv: [
        "LLM_CHAT_API_KEY (atau LLM_API_KEY)",
        "LLM_CHAT_BASE_URL (atau LLM_BASE_URL)",
        "LLM_CHAT_MODEL (atau LLM_MODEL)",
      ],
    },
    decisionModel: {
      role: "decision",
      label: "Model Pengambil Keputusan / JEV AI (OpenRouter)",
      configured: decisionClient.isConfigured(),
      baseUrl: decisionCfg.baseUrl,
      model: decisionCfg.model,
      keyMasked: maskSecret(decisionCfg.apiKey),
      endpoint: "/api/v1/agent/providers/decision/evaluate",
      requiredEnv: [
        "DECISION_LLM_API_KEY (atau OPENROUTER_API_KEY)",
        "DECISION_LLM_BASE_URL",
        "DECISION_LLM_MODEL",
      ],
    },
    sentimentMl: {
      role: "sentiment",
      label: "Model Event Makro DL & Sentimen (Python Service)",
      configured: true,
      baseUrl: sentimentBaseUrl,
      model: "PyTorch DL + VADER/FinBERT",
      keyMasked: null,
      endpoint: "/api/v1/analytics/event-forecasts",
      requiredEnv: ["SENTIMENT_SERVICE_URL"],
    },
    derivDemo: {
      role: "deriv",
      label: "Deriv Demo Auto-Trade (Multipliers frxXAUUSD)",
      configured: isDerivTradingConfigured(),
      baseUrl: "wss://api.derivws.com/trading/v1/options/ws/public",
      model: "MULTUP / MULTDOWN (is_virtual=1)",
      keyMasked: maskSecret(process.env.DERIV_API_TOKEN || ""),
      endpoint: "/api/v1/agent/trades",
      requiredEnv: ["DERIV_APP_ID", "DERIV_API_TOKEN"],
    },
  };
}

const agentRoutes: FastifyPluginAsync<{
  client: FinancialClient;
  sentimentPeer?: SentimentPeerPort;
}> = async (fastify, { client, sentimentPeer: injectedPeer }) => {
  const sentimentPeer = injectedPeer ?? createHttpSentimentPeer();
  const tools = createAgentTools();

  const buildRunner = (sessionId: string | null = null) => {
    const ctx = createDefaultToolContext(client, { sessionId });
    return new XauusdAgentRunner({ toolContext: ctx, tools, sessionStore: drizzleSessionStore });
  };

  fastify.get("/api/v1/agent/status", async () => {
    const providers = buildProvidersInventory(sentimentPeer.baseUrl);
    const skills = await listAgentSkills().catch(() => []);
    return {
      status: "ok",
      llm: {
        configured: providers.chatLlm.configured,
        model: providers.chatLlm.model,
        baseUrl: providers.chatLlm.baseUrl,
      },
      decisionLlm: {
        configured: providers.decisionModel.configured,
        model: providers.decisionModel.model,
        baseUrl: providers.decisionModel.baseUrl,
      },
      providers,
      derivDemo: {
        configured: providers.derivDemo.configured,
        riskLimits: readDerivRiskLimits(),
      },
      toolsCount: tools.length,
      skillsCount: skills.length,
      disclaimer: COMPLIANCE_DISCLAIMER_FR10,
    };
  });

  fastify.get("/api/v1/agent/providers", async () => ({
    status: "ok",
    providers: buildProvidersInventory(sentimentPeer.baseUrl),
    riskLimits: readDerivRiskLimits(),
    disclaimer: COMPLIANCE_DISCLAIMER_FR10,
  }));

  fastify.post("/api/v1/agent/providers/chat/complete", async (request, reply) => {
    const parsed = DirectChatCompleteSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        status: "error",
        reason: "Payload completion tidak valid.",
        issues: parsed.error.issues,
      });
    }

    const messages: LlmChatMessage[] = parsed.data.messages?.length
      ? parsed.data.messages
      : parsed.data.message
      ? [{ role: "user", content: parsed.data.message }]
      : [];

    if (messages.length === 0) {
      return reply.status(400).send({
        status: "error",
        reason: "Isi 'message' atau array 'messages'.",
      });
    }

    const chatClient = createLlmClientForRole("chat");
    const cfg = chatClient.getConfig();
    const res = await chatClient.completeChat({
      messages,
      temperature: parsed.data.temperature,
      maxTokens: parsed.data.maxTokens,
      stream: false,
    });

    const statusCode = res.status === "unavailable" ? 503 : res.status === "error" ? 502 : 200;
    return reply.status(statusCode).send({
      status: res.status,
      role: "chat",
      model: cfg.model,
      baseUrl: cfg.baseUrl,
      content: res.content,
      finishReason: res.finishReason,
      ...(res.reason ? { reason: res.reason } : {}),
    });
  });

  const handleDecisionEvaluate = async (body: unknown) => {
    const parsed = DecisionEvaluateBodySchema.safeParse(body ?? {});
    const opts = parsed.success
      ? parsed.data
      : { contextNote: undefined, persist: true, withAiReview: true };
    const ctx = createDefaultToolContext(client, { persistDecision: opts.persist });
    const computed = await computeAndOptionallyPersistEvDecision(ctx, "manual", {
      withAiReview: opts.withAiReview,
      contextNote: opts.contextNote,
    });
    return {
      status: computed.report.status,
      decisionId: computed.decisionId,
      report: computed.report,
      decisionModel: computed.decisionModel,
      disclaimer: COMPLIANCE_DISCLAIMER_FR10,
    };
  };

  fastify.post("/api/v1/agent/providers/decision/evaluate", async (request) =>
    handleDecisionEvaluate(request.body)
  );

  fastify.post("/api/v1/agent/decision/evaluate", async (request) =>
    handleDecisionEvaluate(request.body)
  );

  fastify.post<{ Params: { role: string } }>(
    "/api/v1/agent/providers/:role/test",
    async (request, reply) => {
      const role = request.params.role.toLowerCase();
      if (role === "chat" || role === "decision") {
        const clientForRole = createLlmClientForRole(role);
        const testRes = await clientForRole.testConnection();
        return { role, ...testRes };
      }
      if (role === "sentiment") {
        const health = await sentimentPeer.checkHealth({ timeoutMs: 4000 });
        return {
          role,
          status: health.status,
          baseUrl: health.baseUrl,
          latencyMs: health.latencyMs,
          reason: health.reason,
        };
      }
      if (role === "deriv") {
        if (!isDerivTradingConfigured()) {
          return {
            role,
            status: "unavailable",
            latencyMs: 0,
            reason: "DERIV_API_TOKEN belum diset di .env.",
          };
        }
        const started = Date.now();
        const trading = createDefaultTradingClient();
        try {
          const auth = await trading.authorize();
          return {
            role,
            status: "ok",
            latencyMs: Date.now() - started,
            details: { loginId: auth.loginId, currency: auth.currency, balance: auth.balance, isVirtual: auth.isVirtual },
          };
        } catch (err) {
          return {
            role,
            status: "error",
            latencyMs: Date.now() - started,
            reason: err instanceof Error ? err.message : String(err),
          };
        } finally {
          trading.close();
        }
      }
      return reply.status(404).send({
        status: "error",
        reason: `Provider '${request.params.role}' tidak dikenal (gunakan chat, decision, sentiment, atau deriv).`,
      });
    }
  );

  fastify.get<{ Querystring: { refresh?: string } }>(
    "/api/v1/agent/decision/latest",
    async (request) => {
      const refresh = request.query.refresh === "true" || request.query.refresh === "1";

      if (!refresh) {
        const rows = await listRecentEvDecisions(1);
        const latest = rows[0];
        if (latest) {
          try {
            const report = JSON.parse(latest.evPayloadJson) as EVDecisionReport;
            return {
              status: report.status,
              decisionId: latest.id,
              triggerSource: latest.triggerSource,
              llmNarrative: latest.llmNarrative,
              report,
              disclaimer: COMPLIANCE_DISCLAIMER_FR10,
            };
          } catch {
            // Fall through to recompute
          }
        }
      }

      const ctx = createDefaultToolContext(client, { persistDecision: true });
      const computed = await computeAndOptionallyPersistEvDecision(ctx, "manual", {
        withAiReview: true,
      });
      return {
        status: computed.report.status,
        decisionId: computed.decisionId,
        triggerSource: "manual",
        llmNarrative: computed.decisionModel?.review?.rationale ?? null,
        report: computed.report,
        decisionModel: computed.decisionModel,
        disclaimer: COMPLIANCE_DISCLAIMER_FR10,
      };
    }
  );

  fastify.post("/api/v1/agent/chat", async (request, reply) => {
    const parsed = ChatBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        status: "error",
        reason: "Payload chat tidak valid.",
        issues: parsed.error.issues,
      });
    }

    const { message, sessionId, mode, stream } = parsed.data;
    const acceptHeader = String(request.headers.accept || "");
    const wantSse = stream === true || acceptHeader.includes("text/event-stream");
    const runner = buildRunner(sessionId ?? null);

    if (!wantSse) {
      return runner.runTurn({ message, sessionId, mode });
    }

    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*",
    });

    const controller = new AbortController();
    reply.raw.on("close", () => {
      if (!reply.raw.writableEnded) {
        controller.abort();
      }
    });

    const sendEvent = (data: unknown) => {
      if (!reply.raw.writableEnded && !reply.raw.destroyed) {
        reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
      }
    };

    const keepaliveTimer = setInterval(() => {
      if (!reply.raw.writableEnded && !reply.raw.destroyed) {
        reply.raw.write(": keepalive\n\n");
      }
    }, 10_000);

    try {
      await runner.runTurn({
        message,
        sessionId,
        mode,
        signal: controller.signal,
        onEvent: (event) => sendEvent(event),
      });
    } catch (error) {
      sendEvent({
        type: "error",
        reason: error instanceof Error ? error.message : String(error),
      });
    } finally {
      clearInterval(keepaliveTimer);
      if (!reply.raw.writableEnded) {
        reply.raw.end();
      }
    }
    return reply;
  });

  fastify.get("/api/v1/agent/tools", async () => ({
    status: "ok",
    count: tools.length,
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      category: t.category,
      mode: t.mode,
      parametersSchema: zodToJsonSchema(t.parameters),
    })),
  }));

  fastify.post<{ Params: { name: string } }>(
    "/api/v1/agent/tools/:name",
    async (request, reply) => {
      const ctx = createDefaultToolContext(client);
      const rawArgs =
        request.body && typeof request.body === "object"
          ? (request.body as Record<string, unknown>)
          : {};
      const execRes = await executeAgentTool(tools, request.params.name, rawArgs, ctx);
      if (!execRes.ok) {
        return reply.status(400).send(execRes);
      }
      return execRes;
    }
  );

  fastify.get<{ Querystring: { limit?: string } }>("/api/v1/agent/trades", async (request) => {
    const limit = Math.min(Math.max(Number(request.query.limit) || 50, 1), 100);
    const trades = await drizzleTradeStore.listRecent(limit);
    return {
      status: "ok",
      configured: isDerivTradingConfigured(),
      riskLimits: readDerivRiskLimits(),
      count: trades.length,
      trades,
    };
  });

  fastify.post<{ Params: { id: string } }>(
    "/api/v1/agent/trades/:id/approve",
    async (request, reply) => {
      const outcome = await approveAndBuyTradeProposal(request.params.id);
      if (outcome.status === "not_found") return reply.status(404).send(outcome);
      if (outcome.status === "unavailable") return reply.status(503).send(outcome);
      if (outcome.status === "failed") return reply.status(400).send(outcome);
      return outcome;
    }
  );

  fastify.post<{ Params: { id: string }; Body: { reason?: string } }>(
    "/api/v1/agent/trades/:id/reject",
    async (request, reply) => {
      const updated = await rejectTradeProposal(
        request.params.id,
        request.body?.reason || "Dibatalkan oleh user."
      );
      if (!updated) {
        return reply.status(404).send({ status: "not_found", reason: "Trade tidak ditemukan." });
      }
      return { status: "ok", trade: updated };
    }
  );

  fastify.post<{ Params: { id: string } }>(
    "/api/v1/agent/trades/:id/close",
    async (request, reply) => {
      const outcome = await closeOpenDemoTrade(request.params.id);
      if (outcome.status === "not_found") return reply.status(404).send(outcome);
      if (outcome.status === "unavailable") return reply.status(503).send(outcome);
      if (outcome.status === "failed") return reply.status(400).send(outcome);
      return outcome;
    }
  );

  fastify.post("/api/v1/agent/trades/sync", async () => {
    const synced = await syncOpenDemoTrades();
    return { status: "ok", count: synced.length, trades: synced };
  });

  fastify.get("/api/v1/agent/sessions", async () => {
    const sessions = await drizzleSessionStore.listSessions(30);
    return { status: "ok", count: sessions.length, sessions };
  });

  fastify.get<{ Params: { id: string } }>("/api/v1/agent/sessions/:id", async (request) => {
    const messages = await drizzleSessionStore.getMessages(request.params.id, 60);
    return { status: "ok", sessionId: request.params.id, messages };
  });

  fastify.delete<{ Params: { id: string } }>(
    "/api/v1/agent/sessions/:id",
    async (request, reply) => {
      const deleted = await drizzleSessionStore.deleteSession(request.params.id);
      if (!deleted) {
        return reply.status(404).send({ status: "not_found", deleted: false });
      }
      return { status: "ok", deleted: true };
    }
  );

  fastify.get<{ Querystring: { query?: string; scope?: string } }>(
    "/api/v1/agent/memories",
    async (request) => {
      const parsedScope = AgentMemoryScopeSchema.safeParse(request.query.scope);
      const memories = await drizzleMemoryStore.search({
        query: request.query.query,
        scope: parsedScope.success ? parsedScope.data : undefined,
        limit: 50,
      });
      return { status: "ok", count: memories.length, memories };
    }
  );

  fastify.post("/api/v1/agent/memories", async (request, reply) => {
    const parsed = MemoryBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ status: "error", issues: parsed.error.issues });
    }
    const saved = await drizzleMemoryStore.save({ ...parsed.data, source: "user" });
    return { status: "ok", memory: saved };
  });

  fastify.delete<{ Params: { id: string } }>(
    "/api/v1/agent/memories/:id",
    async (request, reply) => {
      const deleted = await drizzleMemoryStore.delete(request.params.id);
      if (!deleted) return reply.status(404).send({ status: "not_found", deleted: false });
      return { status: "ok", deleted: true };
    }
  );

  fastify.get<{ Querystring: { name?: string } }>("/api/v1/agent/skills", async (request, reply) => {
    if (request.query.name) {
      const detail = await loadAgentSkill(request.query.name);
      if (!detail) return reply.status(404).send({ status: "not_found" });
      return { status: "ok", skill: detail };
    }
    const skills = await listAgentSkills();
    return { status: "ok", count: skills.length, skills };
  });

  fastify.get<{ Querystring: { limit?: string } }>("/api/v1/agent/briefings", async (request) => {
    const rows = await listRecentEvDecisions(Number(request.query.limit) || 15);
    return {
      status: "ok",
      count: rows.length,
      briefings: rows.map((r) => ({
        id: r.id,
        triggerSource: r.triggerSource,
        bias: r.bias,
        entryPrice: r.entryPrice,
        stopLoss: r.stopLoss,
        takeProfit: r.takeProfit,
        riskReward: r.riskReward,
        expectedValueR: r.expectedValueR,
        confidencePct: r.confidencePct,
        llmNarrative: r.llmNarrative,
        createdAt: r.createdAt,
      })),
    };
  });

  fastify.post("/api/v1/agent/briefings", async (request, reply) => {
    const parsed = BriefingBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ status: "error", issues: parsed.error.issues });
    }
    const runner = buildRunner(null);
    const briefing = await runner.generateBriefing(
      parsed.data.triggerSource,
      parsed.data.headlineContext
    );
    return { status: "ok", ...briefing };
  });
};

export default agentRoutes;
