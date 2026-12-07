import crypto from "node:crypto";
import {
  runEventStudy,
  summarizeTechnicals,
} from "@repo/core-analytics";
import {
  createDrizzleCandleReader,
  db,
  desc,
  eq,
  like,
  newsArticles,
  sql,
} from "@repo/database";
import {
  getCandles,
  type CandleDbPort,
  type FinancialClient,
  type SentimentPeerPort,
} from "@repo/financial-clients";
import {
  AgentMemoryScopeSchema,
  COMPLIANCE_DISCLAIMER_FR10,
  TimeframeSchema,
  TradeContractTypeSchema,
  z,
  type EVDecisionReport,
  type EventForecastBundleResponse,
  type OHLCV,
  type Timeframe,
} from "@repo/types";
import type { OpenAIToolDefinition } from "./llm-client.js";
import { drizzleMemoryStore, type MemoryStorePort } from "./memory.js";
import { listAgentSkills, loadAgentSkill } from "./skills.js";
import {
  computeAndOptionallyPersistEvDecision,
  listRecentEvDecisions,
} from "./ev-coordinator.js";
import {
  createPrefetchedStudyCandleDbPort,
  fetchEventStudyCandlesFromDb,
} from "../market/study-candles.js";

export {
  computeAndOptionallyPersistEvDecision,
  createPrefetchedStudyCandleDbPort,
  fetchEventStudyCandlesFromDb,
  listRecentEvDecisions,
};
import {
  createDefaultTradingClient,
  createGuardedTradeProposal,
  drizzleTradeStore,
  isDerivTradingConfigured,
  readDerivRiskLimits,
  type TradeStorePort,
  type TradingClientFactory,
} from "./trading.js";

/**
 * Unified Zod-validated Agent Tool Registry (17 tools covering market data,
 * ML sentiment, EV Decision Engine, economic calendar, COT, memory, skills,
 * and guarded Deriv Demo Auto-Trade proposals).
 */

export interface ToolExecutionContext {
  financialClient: FinancialClient;
  memory: MemoryStorePort;
  trades: TradeStorePort;
  tradingClientFactory: TradingClientFactory;
  sessionId: string | null;
  skillsDir?: string;
  sentimentServiceUrl: string;
  sentimentPeer?: SentimentPeerPort;
  candleDb?: CandleDbPort;
  lastEvDecision?: { id: string; report: EVDecisionReport } | null;
  persistDecision?: boolean;
}

export interface AgentToolSpec<TArgs extends z.ZodTypeAny = z.ZodTypeAny> {
  name: string;
  description: string;
  category: "market" | "macro" | "news" | "decision" | "memory" | "skills" | "deriv" | "system";
  mode: "read_only" | "write_memory" | "propose_trade";
  parameters: TArgs;
  execute: (args: z.infer<TArgs>, ctx: ToolExecutionContext) => Promise<unknown>;
}

export function buildDrizzleCandleDbPort(): CandleDbPort {
  return createDrizzleCandleReader("XAUUSD");
}

export function getSentimentServiceUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.SENTIMENT_SERVICE_URL || "http://localhost:8000").replace(/\/+$/, "");
}

/**
 * Lightweight Zod v3 -> JSON Schema converter for OpenAI `tools[].function.parameters`.
 */
export function zodToJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const def = (schema as { _def?: Record<string, unknown> })._def ?? {};
  const typeName = String(def.typeName || "");
  const description = typeof def.description === "string" ? def.description : undefined;
  const attachDesc = (obj: Record<string, unknown>) =>
    description ? { ...obj, description } : obj;

  if (typeName === "ZodOptional" || typeName === "ZodDefault" || typeName === "ZodNullable") {
    const inner = def.innerType as z.ZodTypeAny | undefined;
    const base = inner ? zodToJsonSchema(inner) : { type: "string" };
    return attachDesc(base);
  }
  if (typeName === "ZodString") return attachDesc({ type: "string" });
  if (typeName === "ZodNumber") return attachDesc({ type: "number" });
  if (typeName === "ZodBoolean") return attachDesc({ type: "boolean" });
  if (typeName === "ZodEnum") {
    return attachDesc({ type: "string", enum: (def.values as string[]) ?? [] });
  }
  if (typeName === "ZodArray") {
    const itemType = def.type as z.ZodTypeAny | undefined;
    return attachDesc({
      type: "array",
      items: itemType ? zodToJsonSchema(itemType) : { type: "string" },
    });
  }
  if (typeName === "ZodObject") {
    const shapeGetter = def.shape as (() => Record<string, z.ZodTypeAny>) | undefined;
    const shape = typeof shapeGetter === "function" ? shapeGetter() : {};
    const properties: Record<string, unknown> = {};
    const required: string[] = [];

    for (const [key, fieldSchema] of Object.entries(shape)) {
      properties[key] = zodToJsonSchema(fieldSchema);
      const fieldDef = (fieldSchema as { _def?: Record<string, unknown> })._def ?? {};
      const fieldType = String(fieldDef.typeName || "");
      if (fieldType !== "ZodOptional" && fieldType !== "ZodDefault") {
        required.push(key);
      }
    }

    return attachDesc({
      type: "object",
      properties,
      ...(required.length > 0 ? { required } : {}),
      additionalProperties: false,
    });
  }

  return attachDesc({ type: "object", additionalProperties: true });
}

async function fetchJsonSafe<T>(url: string, timeoutMs = 5000): Promise<T | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

function toOhlcvRows(
  rows: Array<{
    symbol: string;
    timeframe: string;
    timestampUtc: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  }>
): OHLCV[] {
  return rows.map((row) => ({
    symbol: row.symbol,
    timeframe: row.timeframe as Timeframe,
    timestampUtc: row.timestampUtc,
    open: row.open,
    high: row.high,
    low: row.low,
    close: row.close,
    volume: row.volume,
  }));
}

function defineTool<TArgs extends z.ZodTypeAny>(spec: AgentToolSpec<TArgs>): AgentToolSpec {
  return {
    ...spec,
    execute: (args, ctx) => spec.execute(args as z.infer<TArgs>, ctx),
  };
}

export function createAgentTools(): AgentToolSpec[] {
  return [
    defineTool({
      name: "get_live_market_snapshot",
      description:
        "Mengambil snapshot harga XAU/USD terbaru dari Deriv & DB beserta indikator teknikal (SMA20, Bollinger Bands 20, RSI14, ATR14).",
      category: "market",
      mode: "read_only",
      parameters: z.object({
        tf: TimeframeSchema.default("1h").describe("Timeframe candle: 15m, 30m, 1h, atau 4h"),
        limit: z.number().int().min(20).max(250).default(80).describe("Jumlah candle untuk indikator"),
      }),
      execute: async (args, ctx) => {
        const port = ctx.candleDb ?? buildDrizzleCandleDbPort();
        const win = await getCandles(args.tf, args.limit, undefined, { db: port });
        const tech = summarizeTechnicals(toOhlcvRows(win.data));
        const latest = win.data[win.data.length - 1] ?? null;
        return {
          status: win.status,
          timeframe: args.tf,
          source: win.source,
          candleCount: win.data.length,
          latestCandle: latest,
          technicals: tech,
          disclaimer: COMPLIANCE_DISCLAIMER_FR10,
        };
      },
    }),

    defineTool({
      name: "get_ml_prediction_and_significance",
      description:
        "Membaca prediksi return 4H terbaru dari model LightGBM sentiment service beserta metrik signifikansi statistik.",
      category: "market",
      mode: "read_only",
      parameters: z.object({}),
      execute: async (_args, ctx) => {
        const [prediction, significance] = await Promise.all([
          fetchJsonSafe<Record<string, unknown>>(`${ctx.sentimentServiceUrl}/prediction`),
          fetchJsonSafe<Record<string, unknown>>(`${ctx.sentimentServiceUrl}/significance`),
        ]);
        if (!prediction) {
          return {
            status: "unavailable",
            reason: "Sentiment service (port 8000) tidak merespons.",
            prediction: null,
            significance,
          };
        }
        return { status: "ok", prediction, significance };
      },
    }),

    defineTool({
      name: "get_ev_decision",
      description:
        "Menjalankan Expected Value (EV) Quantitative Decision Engine lintas 5 pilar (ML 4H, Teknikal H1/15m, Kalender Makro, News Sentiment, CFTC COT) dan menghitung Entry, SL, TP, R:R, dan EV.",
      category: "decision",
      mode: "read_only",
      parameters: z.object({
        persist: z.boolean().default(true).describe("Simpan snapshot keputusan ke agent_decisions"),
        withAiReview: z
          .boolean()
          .default(true)
          .describe("Sertakan audit model pengambil keputusan OpenRouter bila dikonfigurasi"),
      }),
      execute: async (args, ctx) => {
        const prevPersist = ctx.persistDecision;
        ctx.persistDecision = args.persist;
        try {
          return await computeAndOptionallyPersistEvDecision(ctx, "chat", {
            withAiReview: args.withAiReview,
          });
        } finally {
          ctx.persistDecision = prevPersist;
        }
      },
    }),

    defineTool({
      name: "get_upcoming_event_forecasts",
      description:
        "Mengambil prediksi Pre-Event Macro Forecaster (sebelum event rilis) untuk CPI, NFP, Core PCE, dan FOMC lengkap dengan rentang P10–P90, probabilitas arah/keputusan, skenario reaksi XAU/USD saat rilis (Hawkish/Inline/Dovish), dan evaluasi akurasi OOS walk-forward.",
      category: "macro",
      mode: "read_only",
      parameters: z.object({
        eventCode: z
          .enum(["nfp", "cpi", "pce", "fomc"])
          .optional()
          .describe("Filter kode event makro opsional: nfp, cpi, pce, atau fomc"),
      }),
      execute: async (args, ctx) => {
        const pathSuffix = args.eventCode
          ? `/events/forecasts/${encodeURIComponent(args.eventCode)}`
          : "/events/forecasts";
        const data = await fetchJsonSafe<Record<string, unknown>>(
          `${ctx.sentimentServiceUrl}${pathSuffix}`,
          8000
        );
        if (!data) {
          return {
            status: "unavailable",
            reason: "Layanan Pre-Event Macro Forecaster tidak dapat dihubungi atau belum dijalankan.",
          };
        }
        return data;
      },
    }),

    defineTool({
      name: "get_economic_calendar",
      description:
        "Mengambil jadwal kalender ekonomi USD high/medium/low impact (CPI, NFP, FOMC, PCE, GDP) beserta actual/forecast/previous.",
      category: "macro",
      mode: "read_only",
      parameters: z.object({
        limit: z.number().int().min(5).max(80).default(25),
      }),
      execute: async (args, ctx) => {
        const events = await ctx.financialClient.fetchEconomicCalendar(args.limit);
        return {
          status: events.length > 0 ? "ok" : "unavailable",
          count: events.length,
          events,
        };
      },
    }),

    defineTool({
      name: "get_event_study",
      description:
        "Menghitung event study historis (konsistensi arah & mean pips 15 menit pasca rilis) untuk kode event makro seperti CPI, NFP, FOMC, PCE, GDP.",
      category: "macro",
      mode: "read_only",
      parameters: z.object({
        eventCode: z.string().min(2).max(20).describe("Kode event makro, mis. CPI, NFP, FOMC, PCE, GDP"),
      }),
      execute: async (args, ctx) => {
        const candlePort = ctx.candleDb ?? buildDrizzleCandleDbPort();
        const report = await runEventStudy(args.eventCode.toUpperCase(), {
          candles: {
            fetchCandlesUpTo: (endUtc, limit) =>
              fetchEventStudyCandlesFromDb(endUtc, limit, candlePort),
          },
          calendar: { fetchReleases: () => ctx.financialClient.fetchEconomicCalendar(60) },
        });
        return report;
      },
    }),

    defineTool({
      name: "get_recent_news",
      description:
        "Mengambil berita finansial & sentimen XAU/USD terbaru dari database news_articles (filter topik opsional).",
      category: "news",
      mode: "read_only",
      parameters: z.object({
        limit: z.number().int().min(1).max(40).default(15),
        topic: z.string().optional().describe("Kata kunci topik opsional, mis. gold, fed, inflation"),
      }),
      execute: async (args) => {
        const topic = args.topic?.trim();
        const topicFilter = topic
          ? like(newsArticles.topics, `%${topic.replace(/[\\%_]/g, "\\$&")}%`)
          : undefined;
        const rows = await db
          .select()
          .from(newsArticles)
          .where(topicFilter)
          .orderBy(desc(newsArticles.timePublishedUtc))
          .limit(args.limit);
        return {
          status: rows.length > 0 ? "ok" : "unavailable",
          count: rows.length,
          articles: rows.map((r) => ({
            id: r.id,
            title: r.title,
            source: r.sourceFeed ?? r.publisher ?? "news",
            timePublishedUtc: r.timePublishedUtc,
            sentimentScore: r.sentimentScore,
            sentimentLabel: r.sentimentLabel,
            summary: r.summary?.slice(0, 260) ?? "",
          })),
        };
      },
    }),

    defineTool({
      name: "predict_news_impact",
      description:
        "Mengevaluasi dampak headline/ringkasan berita tertentu terhadap prospek XAU/USD melalui FinBERT + regressor di sentiment service.",
      category: "news",
      mode: "read_only",
      parameters: z.object({
        title: z.string().min(3).describe("Judul berita atau event makro"),
        summary: z.string().optional().describe("Ringkasan isi berita"),
        current_gold_price: z.number().positive().optional(),
      }),
      execute: async (args, ctx) => {
        try {
          const res = await fetch(`${ctx.sentimentServiceUrl}/predict/news`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(args),
            signal: AbortSignal.timeout(15_000),
          });
          if (!res.ok) {
            return { status: "unavailable", reason: `Sentiment service HTTP ${res.status}` };
          }
          return await res.json();
        } catch {
          return { status: "unavailable", reason: "Sentiment service tidak dapat dihubungi." };
        }
      },
    }),

    defineTool({
      name: "get_cot_positioning",
      description:
        "Mengambil laporan CFTC Commitments of Traders (COT) Gold Futures terbaru (posisi non-commercial net long/short & perubahan mingguan).",
      category: "macro",
      mode: "read_only",
      parameters: z.object({}),
      execute: async (_args, ctx) => {
        const report = await ctx.financialClient.fetchLatestCOTReport();
        return report
          ? { status: "ok", report }
          : { status: "unavailable", reason: "Data CFTC COT sedang tidak tersedia." };
      },
    }),

    defineTool({
      name: "load_skill",
      description:
        "Memuat playbook/instruksi domain skill khusus (seperti xauusd-ev-decision, deriv-auto-trade, macro-event-playbook, news-impact-triage, memory-curation).",
      category: "skills",
      mode: "read_only",
      parameters: z.object({
        name: z.string().min(2).describe("Nama skill, mis. xauusd-ev-decision atau deriv-auto-trade"),
      }),
      execute: async (args, ctx) => {
        const detail = await loadAgentSkill(args.name, ctx.skillsDir);
        if (!detail) {
          const available = await listAgentSkills(ctx.skillsDir);
          return {
            status: "not_found",
            reason: `Skill '${args.name}' tidak ditemukan.`,
            availableSkills: available.map((s) => s.name),
          };
        }
        return { status: "ok", skill: detail };
      },
    }),

    defineTool({
      name: "memory_search",
      description:
        "Mencari memori persisten Agent (preferensi risiko user, catatan rezim pasar, pelajaran historis, watchlist).",
      category: "memory",
      mode: "read_only",
      parameters: z.object({
        query: z.string().optional().describe("Kata kunci pencarian"),
        scope: AgentMemoryScopeSchema.optional(),
        limit: z.number().int().min(1).max(30).default(10),
      }),
      execute: async (args, ctx) => {
        const items = await ctx.memory.search(args);
        return { status: "ok", count: items.length, memories: items };
      },
    }),

    defineTool({
      name: "memory_save",
      description:
        "Menyimpan atau memperbarui fakta penting ke memori persisten PostgreSQL (hanya untuk fakta tahan lama lintas sesi).",
      category: "memory",
      mode: "write_memory",
      parameters: z.object({
        scope: AgentMemoryScopeSchema,
        key: z.string().min(2).max(120).describe("Kunci unik ringkas, mis. max_stake_pref atau fed_regime"),
        content: z.string().min(3).max(800),
        importance: z.number().int().min(1).max(5).default(3),
      }),
      execute: async (args, ctx) => {
        const saved = await ctx.memory.save({ ...args, source: "agent" });
        return { status: "ok", memory: saved };
      },
    }),

    defineTool({
      name: "memory_delete",
      description: "Menghapus memori persisten berdasarkan ID memori.",
      category: "memory",
      mode: "write_memory",
      parameters: z.object({
        id: z.string().min(3),
      }),
      execute: async (args, ctx) => {
        const deleted = await ctx.memory.delete(args.id);
        return { status: deleted ? "ok" : "not_found", deleted, id: args.id };
      },
    }),

    defineTool({
      name: "get_past_decisions",
      description:
        "Membaca riwayat keputusan EV Decision Engine sebelumnya beserta riwayat proposal/eksekusi trade Demo terakhir.",
      category: "decision",
      mode: "read_only",
      parameters: z.object({
        limit: z.number().int().min(1).max(30).default(10),
      }),
      execute: async (args, ctx) => {
        const [decisions, trades] = await Promise.all([
          listRecentEvDecisions(args.limit),
          ctx.trades.listRecent(args.limit).catch(() => []),
        ]);
        return {
          status: "ok",
          decisions: decisions.map((d) => ({
            id: d.id,
            triggerSource: d.triggerSource,
            bias: d.bias,
            entryPrice: d.entryPrice,
            stopLoss: d.stopLoss,
            takeProfit: d.takeProfit,
            riskReward: d.riskReward,
            expectedValueR: d.expectedValueR,
            confidencePct: d.confidencePct,
            createdAt: d.createdAt,
          })),
          recentTrades: trades,
        };
      },
    }),

    defineTool({
      name: "get_system_health",
      description:
        "Memeriksa kesehatan konektivitas PostgreSQL, ML Sentiment Service, dan status konfigurasi Deriv Demo API.",
      category: "system",
      mode: "read_only",
      parameters: z.object({}),
      execute: async (_args, ctx) => {
        let dbOk = false;
        try {
          await db.execute(sql`SELECT 1`);
          dbOk = true;
        } catch {
          dbOk = false;
        }
        const sentimentOk = Boolean(
          await fetchJsonSafe<Record<string, unknown>>(`${ctx.sentimentServiceUrl}/health`, 2500)
        );
        return {
          status: "ok",
          database: dbOk ? "ok" : "unavailable",
          sentimentService: sentimentOk ? "ok" : "unavailable",
          derivDemoTradingConfigured: isDerivTradingConfigured(),
          riskLimits: readDerivRiskLimits(),
        };
      },
    }),

    defineTool({
      name: "deriv_account_status",
      description:
        "Memeriksa otorisasi akun Deriv Demo (is_virtual === 1), saldo akun Demo, dan kontrak frxXAUUSD yang sedang terbuka.",
      category: "deriv",
      mode: "read_only",
      parameters: z.object({}),
      execute: async (_args, ctx) => {
        if (!isDerivTradingConfigured() && ctx.tradingClientFactory === createDefaultTradingClient) {
          return {
            status: "unavailable",
            reason:
              "DERIV_API_TOKEN belum diset di .env. Fitur auto-trade Demo tidak aktif, namun semua analisis market Q&A tetap tersedia.",
          };
        }
        const client = ctx.tradingClientFactory();
        try {
          const auth = await client.authorize();
          const balance = await client.getBalance();
          const portfolio = await client.getPortfolio("frxXAUUSD");
          return {
            status: "ok",
            account: auth,
            balance,
            openContractsCount: portfolio.length,
            openContracts: portfolio,
            riskLimits: readDerivRiskLimits(),
          };
        } catch (error) {
          return {
            status: "unavailable",
            reason: error instanceof Error ? error.message : String(error),
          };
        } finally {
          client.close();
        }
      },
    }),

    defineTool({
      name: "deriv_propose_trade",
      description:
        "Membuat PROPOSAL trade Deriv Demo Multipliers (MULTUP/MULTDOWN pada frxXAUUSD) berstatus pending_approval (TIDAK langsung buy). Wajib melewati guardrail EV Engine dan hanya dipanggil bila user meminta trade.",
      category: "deriv",
      mode: "propose_trade",
      parameters: z.object({
        contractType: TradeContractTypeSchema.describe("MULTUP untuk BULLISH atau MULTDOWN untuk BEARISH"),
        stakeUsd: z.number().positive().max(500).describe("Stake modal Demo dalam USD"),
        multiplier: z.number().int().min(20).max(500).default(100),
        stopLossUsd: z.number().positive().optional(),
        takeProfitUsd: z.number().positive().optional(),
        reason: z.string().min(5).max(300).describe("Ringkasan alasan kuantitatif berdasarkan EV Engine"),
      }),
      execute: async (args, ctx) => {
        const cached = ctx.lastEvDecision;
        const fresh =
          cached && Math.floor(Date.now() / 1000) - Date.parse(cached.report.generatedAtUtc) / 1000 < 900
            ? { decisionId: cached.id, report: cached.report }
            : await computeAndOptionallyPersistEvDecision(ctx, "chat");

        return createGuardedTradeProposal({
          contractType: args.contractType,
          stakeUsd: args.stakeUsd,
          multiplier: args.multiplier,
          stopLossUsd: args.stopLossUsd,
          takeProfitUsd: args.takeProfitUsd,
          reason: args.reason,
          decisionId: fresh.decisionId,
          sessionId: ctx.sessionId,
          evReport: fresh.report,
          store: ctx.trades,
          clientFactory: ctx.tradingClientFactory,
        });
      },
    }),

    defineTool({
      name: "deriv_open_positions",
      description:
        "Melihat posisi kontrak Deriv Demo yang masih terbuka serta proposal/eksekusi trade terbaru di database.",
      category: "deriv",
      mode: "read_only",
      parameters: z.object({
        limit: z.number().int().min(1).max(30).default(10),
      }),
      execute: async (args, ctx) => {
        const [recentTrades, openTrades] = await Promise.all([
          ctx.trades.listRecent(args.limit),
          ctx.trades.listOpen(),
        ]);
        return {
          status: "ok",
          openCount: openTrades.length,
          openTrades,
          recentTrades,
        };
      },
    }),
  ];
}

export function toOpenAITools(tools: AgentToolSpec[]): OpenAIToolDefinition[] {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: zodToJsonSchema(tool.parameters),
    },
  }));
}

export async function executeAgentTool(
  tools: AgentToolSpec[],
  name: string,
  rawArgs: string | Record<string, unknown>,
  ctx: ToolExecutionContext
): Promise<{ ok: boolean; tool: string; result: unknown }> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) {
    return {
      ok: false,
      tool: name,
      result: { status: "error", reason: `Tool '${name}' tidak terdaftar.` },
    };
  }

  let parsedRaw: unknown = rawArgs;
  if (typeof rawArgs === "string") {
    try {
      parsedRaw = rawArgs.trim() ? JSON.parse(rawArgs) : {};
    } catch (error) {
      return {
        ok: false,
        tool: name,
        result: {
          status: "error",
          reason: `Argumen JSON tidak valid: ${error instanceof Error ? error.message : String(error)}`,
        },
      };
    }
  }

  const validated = tool.parameters.safeParse(parsedRaw);
  if (!validated.success) {
    return {
      ok: false,
      tool: name,
      result: {
        status: "error",
        reason: "Validasi parameter tool gagal",
        issues: validated.error.issues,
      },
    };
  }

  try {
    const result = await tool.execute(validated.data, ctx);
    return { ok: true, tool: name, result };
  } catch (error) {
    return {
      ok: false,
      tool: name,
      result: {
        status: "error",
        reason: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

export function createDefaultToolContext(
  financialClient: FinancialClient,
  overrides: Partial<ToolExecutionContext> = {}
): ToolExecutionContext {
  return {
    financialClient,
    memory: drizzleMemoryStore,
    trades: drizzleTradeStore,
    tradingClientFactory: createDefaultTradingClient,
    sessionId: null,
    sentimentServiceUrl: getSentimentServiceUrl(),
    candleDb: buildDrizzleCandleDbPort(),
    persistDecision: true,
    ...overrides,
  };
}
