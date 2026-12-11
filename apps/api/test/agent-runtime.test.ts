import path from "node:path";
import { describe, expect, it } from "vitest";
import { DerivTradingClient, FinancialClient, type DerivTradingTransport } from "@repo/financial-clients";
import { COMPLIANCE_DISCLAIMER_FR10, type EVDecisionReport } from "@repo/types";
import {
  extractXmlToolCalls,
  isDecisionsApiModel,
  isLlmConfigured,
  OpenAICompatibleClient,
  readProviderConfig,
  resolveDecisionsEndpointUrl,
} from "../src/agent/llm-client.js";
import {
  evaluateDecisionWithAiModel,
  parseDecisionModelJson,
  resolveEffectiveBias,
} from "../src/agent/decision-ai.js";
import { createInMemoryMemoryStore } from "../src/agent/memory.js";
import {
  createInMemorySessionStore,
  XauusdAgentRunner,
} from "../src/agent/runner.js";
import { listAgentSkills, loadAgentSkill } from "../src/agent/skills.js";
import {
  createAgentTools,
  executeAgentTool,
  zodToJsonSchema,
  type ToolExecutionContext,
} from "../src/agent/tools.js";
import {
  approveAndBuyTradeProposal,
  createGuardedTradeProposal,
  createInMemoryTradeStore,
  syncOpenDemoTrades,
} from "../src/agent/trading.js";

function makeSseResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function makeFakeEvReport(overrides: Partial<EVDecisionReport> = {}): EVDecisionReport {
  return {
    status: "ok",
    reason: null,
    bias: "BULLISH",
    compositeScore: 0.58,
    confidencePct: 72,
    winProbability: 0.62,
    entryPrice: 2680,
    stopLoss: 2665,
    takeProfit: 2710,
    stopLossPips: 150,
    takeProfitPips: 300,
    riskReward: 2.0,
    expectedValueR: 0.86,
    expectedValuePips: 129,
    atr14: 12,
    invalidationNote: "Invalidasi di bawah 2665",
    eventRiskWarning: null,
    components: [],
    generatedAtUtc: new Date().toISOString(),
    disclaimer: COMPLIANCE_DISCLAIMER_FR10,
    ...overrides,
  };
}

describe("OpenAICompatibleClient", () => {
  it("melaporkan unavailable bila LLM_API_KEY kosong untuk endpoint remote, dan aktif untuk localhost", () => {
    expect(
      isLlmConfigured({
        baseUrl: "https://api.openai.com/v1",
        apiKey: "",
        model: "gpt-4o-mini",
        timeoutMs: 10000,
      })
    ).toBe(false);

    expect(
      isLlmConfigured({
        baseUrl: "http://127.0.0.1:11434/v1",
        apiKey: "",
        model: "qwen2.5:14b",
        timeoutMs: 10000,
      })
    ).toBe(true);
  });

  it("mengakumulasi delta.tool_calls multi-chunk lewat SSE", async () => {
    const client = new OpenAICompatibleClient(
      {
        baseUrl: "https://api.example.test/v1",
        apiKey: "test-key",
        model: "test-model",
        timeoutMs: 10000,
      },
      async () =>
        makeSseResponse([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"memory_","arguments":"{\\"que"}}]}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"search","arguments":"ry\\":\\"gold\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
          "data: [DONE]\n\n",
        ])
    );

    const res = await client.completeChat({
      messages: [{ role: "user", content: "cek memori" }],
      stream: true,
    });

    expect(res.status).toBe("ok");
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]).toEqual({
      id: "call_1",
      name: "memory_search",
      arguments: '{"query":"gold"}',
    });
  });

  it("mem-parse fallback <tool_call> XML bila provider mengirim di plain content", () => {
    const parsed = extractXmlToolCalls(
      'Sebentar saya cek.\n<tool_call>{"name":"get_cot_positioning","arguments":{}}</tool_call>'
    );
    expect(parsed.cleanText).toBe("Sebentar saya cek.");
    expect(parsed.toolCalls).toHaveLength(1);
    expect(parsed.toolCalls[0]?.name).toBe("get_cot_positioning");
  });
});

describe("Agent Skills & Memory", () => {
  const skillsDir = path.resolve(process.cwd(), "..", "..", ".agents", "agent-skills");

  it("memuat 5 domain skills XAUUSD dan konten playbook", async () => {
    const skills = await listAgentSkills(skillsDir);
    const names = skills.map((s) => s.name);
    expect(names).toContain("xauusd-ev-decision");
    expect(names).toContain("deriv-auto-trade");

    const detail = await loadAgentSkill("xauusd-ev-decision", skillsDir);
    expect(detail).not.toBeNull();
    expect(detail!.content.length).toBeGreaterThan(50);
  });

  it("mendukung upsert, search, dan delete pada MemoryStore", async () => {
    const mem = createInMemoryMemoryStore();
    const a = await mem.save({
      scope: "user_pref",
      key: "max_stake",
      content: "Maksimal stake $15",
      importance: 5,
    });
    const b = await mem.save({
      scope: "user_pref",
      key: "max_stake",
      content: "Maksimal stake $20",
      importance: 4,
    });
    expect(b.id).toBe(a.id);
    expect(b.content).toBe("Maksimal stake $20");

    const found = await mem.search({ query: "$20", scope: "user_pref" });
    expect(found).toHaveLength(1);

    expect(await mem.delete(b.id)).toBe(true);
    expect(await mem.listAll()).toHaveLength(0);
  });
});

describe("Tool Registry & Deriv Demo Guardrails", () => {
  it("mengkonversi Zod schema tool menjadi OpenAI JSON Schema", () => {
    const tools = createAgentTools();
    expect(tools.length).toBe(17);
    expect(tools.some((t) => t.name === "get_ml_prediction_and_significance")).toBe(false);
    const snap = tools.find((t) => t.name === "get_live_market_snapshot")!;
    const schema = zodToJsonSchema(snap.parameters);
    expect(schema.type).toBe("object");
    expect(schema.properties).toHaveProperty("tf");
  });

  it("menolak validasi argumen invalid tanpa mengeksekusi tool", async () => {
    const tools = createAgentTools();
    const ctx: ToolExecutionContext = {
      financialClient: new FinancialClient(),
      memory: createInMemoryMemoryStore(),
      trades: createInMemoryTradeStore(),
      tradingClientFactory: () => {
        throw new Error("should not be called");
      },
      sessionId: null,
      sentimentServiceUrl: "http://127.0.0.1:8000",
    };

    const res = await executeAgentTool(
      tools,
      "deriv_propose_trade",
      { contractType: "INVALID", stakeUsd: -10, reason: "x" },
      ctx
    );
    expect(res.ok).toBe(false);
    expect((res.result as { status: string }).status).toBe("error");
  });

  it("menolak proposal bila EV Decision status WAIT atau melampaui batas stake, lalu membuat pending_approval saat valid", async () => {
    const store = createInMemoryTradeStore();
    const rpcLog: Array<Record<string, unknown>> = [];
    const fakeTransport: DerivTradingTransport = {
      async send(payload) {
        rpcLog.push(payload);
        if ("authorize" in payload) {
          return { authorize: { loginid: "VRTC9999", currency: "USD", balance: 10000, is_virtual: 1, scopes: ["trade"] } };
        }
        if ("proposal" in payload) {
          return { proposal: { id: "prop_abc", ask_price: 20, spot: 2680.5, payout: 0, longcode: "Demo MULTUP" } };
        }
        if ("buy" in payload) {
          return { buy: { contract_id: 777888, transaction_id: 9991, buy_price: 20, balance_after: 9980, longcode: "Bought" } };
        }
        return {};
      },
      close() {},
    };
    const factory = () => new DerivTradingClient({ appId: "1089", token: "demo", transport: fakeTransport });

    // 1) EV bias WAIT -> rejected
    const waitRes = await createGuardedTradeProposal({
      contractType: "MULTUP",
      stakeUsd: 20,
      reason: "Test",
      decisionId: "dec_1",
      sessionId: "ses_1",
      evReport: makeFakeEvReport({ bias: "WAIT", expectedValueR: 0 }),
      store,
      clientFactory: factory,
      limits: { maxStakeUsd: 50, maxDailyLossUsd: 100, maxOpenTrades: 3, defaultMultiplier: 100, allowRealAccount: false },
    });
    expect(waitRes.status).toBe("rejected");
    expect(rpcLog).toHaveLength(0);

    // 2) Stake > maxStakeUsd -> rejected
    const overStake = await createGuardedTradeProposal({
      contractType: "MULTUP",
      stakeUsd: 80,
      reason: "Test over stake",
      decisionId: "dec_1",
      sessionId: "ses_1",
      evReport: makeFakeEvReport(),
      store,
      clientFactory: factory,
      limits: { maxStakeUsd: 50, maxDailyLossUsd: 100, maxOpenTrades: 3, defaultMultiplier: 100, allowRealAccount: false },
    });
    expect(overStake.status).toBe("rejected");

    // 3) Valid proposal -> pending_approval (TIDAK langsung buy!)
    const okRes = await createGuardedTradeProposal({
      contractType: "MULTUP",
      stakeUsd: 20,
      reason: "Konfluensi EV +0.86R",
      decisionId: "dec_1",
      sessionId: "ses_1",
      evReport: makeFakeEvReport(),
      store,
      clientFactory: factory,
      limits: { maxStakeUsd: 50, maxDailyLossUsd: 100, maxOpenTrades: 3, defaultMultiplier: 100, allowRealAccount: false },
    });
    expect(okRes.status).toBe("pending_approval");
    expect(okRes.trade?.isVirtual).toBe(true);
    expect(rpcLog.some((p) => "buy" in p)).toBe(false);

    // 4) Approval 1-klik -> barulah buy dikirim
    const bought = await approveAndBuyTradeProposal(okRes.trade!.id, store, factory);
    expect(bought.status).toBe("open");
    expect(bought.trade?.derivContractId).toBe("777888");
    expect(rpcLog.some((p) => "buy" in p)).toBe(true);
  });
});

describe("XauusdAgentRunner Multi-Round Loop", () => {
  it("menjalankan tool calling multi-round lalu menghasilkan jawaban akhir dan menyimpan sesi", async () => {
    let callCount = 0;
    const llm = new OpenAICompatibleClient(
      {
        baseUrl: "https://api.example.test/v1",
        apiKey: "test-key",
        model: "test-model",
        timeoutMs: 10000,
      },
      async () => {
        callCount += 1;
        if (callCount === 1) {
          return makeSseResponse([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"memory_search","arguments":"{\\"query\\":\\"risiko\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        return makeSseResponse([
          'data: {"choices":[{"delta":{"content":"Preferensi risiko Anda tercatat maksimal $25/trade."},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      }
    );

    const memory = createInMemoryMemoryStore();
    await memory.save({
      scope: "user_pref",
      key: "risiko_demo",
      content: "Maksimal $25 per trade Demo",
      importance: 5,
    });
    const sessionStore = createInMemorySessionStore();

    const runner = new XauusdAgentRunner({
      llmClient: llm,
      sessionStore,
      toolContext: {
        financialClient: new FinancialClient(),
        memory,
        trades: createInMemoryTradeStore(),
        tradingClientFactory: () => {
          throw new Error("not used");
        },
        sessionId: null,
        skillsDir: path.resolve(process.cwd(), "..", "..", ".agents", "agent-skills"),
        sentimentServiceUrl: "http://127.0.0.1:8000",
      },
    });

    const outcome = await runner.runTurn({ message: "Apa batas risiko saya?" });
    expect(outcome.status).toBe("ok");
    expect(outcome.iterations).toBe(2);
    expect(outcome.toolTrace).toHaveLength(1);
    expect(outcome.toolTrace[0]?.name).toBe("memory_search");
    expect(outcome.reply).toContain("$25");

    const savedMsgs = await sessionStore.getMessages(outcome.sessionId);
    expect(savedMsgs).toHaveLength(2);
    expect(savedMsgs[0]?.role).toBe("user");
    expect(savedMsgs[1]?.role).toBe("assistant");
  });

  it("merakit 2 tool call SSE tanpa delta.index dan berhenti bersih saat [DONE]", async () => {
    const client = new OpenAICompatibleClient(
      {
        baseUrl: "https://api.example.test/v1",
        apiKey: "test-key",
        model: "test-model",
        timeoutMs: 10000,
      },
      async () =>
        makeSseResponse([
          'data: {"choices":[{"delta":{"tool_calls":[{"id":"c_a","function":{"name":"tool_one","arguments":"{\\"x\\":1}"}}]}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"id":"c_b","function":{"name":"tool_two","arguments":"{\\"y\\":2}"}}]}}]}\n\n',
          "data: [DONE]\n\n",
          'data: {"choices":[{"delta":{"content":"SHOULD_NOT_APPEND"}}]}\n\n',
        ])
    );

    const res = await client.completeChat({
      messages: [{ role: "user", content: "uji multi tool" }],
      stream: true,
    });
    expect(res.status).toBe("ok");
    expect(res.toolCalls).toHaveLength(2);
    expect(res.toolCalls[0]).toEqual({ id: "c_a", name: "tool_one", arguments: '{"x":1}' });
    expect(res.toolCalls[1]).toEqual({ id: "c_b", name: "tool_two", arguments: '{"y":2}' });
    expect(res.content).toBe("");
  });

  it("menyelesaikan sintesis tanpa tool jika LLM mengulang tool call atau mengirim content kosong", async () => {
    const recordedPayloads: Array<Record<string, unknown>> = [];
    let callCount = 0;
    const llm = new OpenAICompatibleClient(
      {
        baseUrl: "https://api.example.test/v1",
        apiKey: "test-key",
        model: "test-model",
        timeoutMs: 10000,
      },
      async (_url, init) => {
        callCount += 1;
        recordedPayloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        if (callCount === 1 || callCount === 2) {
          return makeSseResponse([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"memory_search","arguments":"{\\"query\\":\\"risiko\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        return makeSseResponse([
          'data: {"choices":[{"delta":{"content":"## Ringkasan\\n- Batas risiko **$25** per trade."},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      }
    );

    const memory = createInMemoryMemoryStore();
    await memory.save({
      scope: "user_pref",
      key: "risiko_demo",
      content: "Maksimal $25 per trade Demo",
      importance: 5,
    });

    const runner = new XauusdAgentRunner({
      llmClient: llm,
      sessionStore: createInMemorySessionStore(),
      toolContext: {
        financialClient: new FinancialClient(),
        memory,
        trades: createInMemoryTradeStore(),
        tradingClientFactory: () => {
          throw new Error("not used");
        },
        sessionId: null,
        skillsDir: path.resolve(process.cwd(), "..", "..", ".agents", "agent-skills"),
        sentimentServiceUrl: "http://127.0.0.1:8000",
      },
    });

    const outcome = await runner.runTurn({ message: "Ringkas batas risiko" });
    expect(outcome.status).toBe("ok");
    expect(outcome.reply).toContain("**$25**");
    // Final synthesis call omits `tools` and never injects a mid-thread `system` message
    const synthPayload = recordedPayloads[2]!;
    expect(synthPayload.tools).toBeUndefined();
    const synthMessages = synthPayload.messages as Array<{ role: string }>;
    expect(synthMessages.filter((m) => m.role === "system")).toHaveLength(1);
  });

  it("tetap menyelesaikan turn jika eksekusi tool melempar error", async () => {
    let callCount = 0;
    const llm = new OpenAICompatibleClient(
      {
        baseUrl: "https://api.example.test/v1",
        apiKey: "test-key",
        model: "test-model",
        timeoutMs: 10000,
      },
      async () => {
        callCount += 1;
        if (callCount === 1) {
          return makeSseResponse([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"exploding_tool","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        return makeSseResponse([
          'data: {"choices":[{"delta":{"content":"Tool gagal diakses namun analisis tetap dilanjutkan."},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      }
    );

    const baseTool = createAgentTools().find((t) => t.name === "get_live_market_snapshot")!;
    const runner = new XauusdAgentRunner({
      llmClient: llm,
      sessionStore: createInMemorySessionStore(),
      tools: [
        {
          name: "exploding_tool",
          description: "Tool test error",
          category: "market",
          mode: "read",
          parameters: baseTool.parameters,
          async execute() {
            throw new Error("Upstream boom");
          },
        },
      ],
      toolContext: {
        financialClient: new FinancialClient(),
        memory: createInMemoryMemoryStore(),
        trades: createInMemoryTradeStore(),
        tradingClientFactory: () => {
          throw new Error("not used");
        },
        sessionId: null,
        skillsDir: path.resolve(process.cwd(), "..", "..", ".agents", "agent-skills"),
        sentimentServiceUrl: "http://127.0.0.1:8000",
      },
    });

    const outcome = await runner.runTurn({ message: "Coba tool error" });
    expect(outcome.status).toBe("ok");
    expect(outcome.toolTrace[0]?.ok).toBe(false);
    expect(outcome.reply).toContain("dilanjutkan");
  });
});

describe("Split Providers (Chat OpenAI-Compatible & Decision OpenRouter)", () => {
  it("memisahkan konfigurasi Chat LLM dan Decision Model OpenRouter beserta header atribusi", () => {
    const fakeEnv = {
      LLM_BASE_URL: "https://api.groq.com/openai/v1",
      LLM_API_KEY: "gsk_chat_key_1234",
      LLM_MODEL: "llama-3.3-70b-versatile",
      OPENROUTER_API_KEY: "sk-or-v1-decision-9999",
      DECISION_LLM_MODEL: "deepseek/deepseek-r1",
    } as unknown as NodeJS.ProcessEnv;

    const chatCfg = readProviderConfig("chat", fakeEnv);
    expect(chatCfg.baseUrl).toBe("https://api.groq.com/openai/v1");
    expect(chatCfg.model).toBe("llama-3.3-70b-versatile");

    const decisionCfg = readProviderConfig("decision", fakeEnv);
    expect(decisionCfg.baseUrl).toBe("https://openrouter.ai/api/v1");
    expect(decisionCfg.apiKey).toBe("sk-or-v1-decision-9999");
    expect(decisionCfg.model).toBe("deepseek/deepseek-r1");
    expect(decisionCfg.extraHeaders).toHaveProperty("HTTP-Referer");
  });

  it("mem-parse output DeepSeek-R1 <think> dan menurunkan bias ke WAIT saat Decision AI memberi VETO", async () => {
    const parsed = parseDecisionModelJson(
      `<think>Spread dan risiko NFP terlalu tinggi.</think>
\`\`\`json
{"action":"VETO","confidenceAdjustmentPct":-15,"agreeWithEv":false,"rationale":"Risiko rilis makro mendekat.","keyRisks":["Spread melebar"],"recommendedStakePctOfMax":0}
\`\`\``
    );
    expect(parsed?.action).toBe("VETO");
    expect(resolveEffectiveBias("BULLISH", parsed)).toBe("WAIT");

    const fakeDecisionClient = new OpenAICompatibleClient(
      {
        role: "decision",
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: "sk-or-test",
        model: "deepseek/deepseek-r1",
        timeoutMs: 10000,
      },
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: {
                  content:
                    '<think>Tren searah</think>{"action":"APPROVE_BULLISH","confidenceAdjustmentPct":5,"agreeWithEv":true,"rationale":"Konfluensi kuat.","keyRisks":["Volatilitas sesi NY"],"recommendedStakePctOfMax":60}',
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
    );

    const aiRes = await evaluateDecisionWithAiModel({
      report: makeFakeEvReport({ bias: "BULLISH" }),
      client: fakeDecisionClient,
    });
    expect(aiRes.status).toBe("ok");
    expect(aiRes.provider).toBe("openrouter");
    expect(aiRes.effectiveBias).toBe("BULLISH");
    expect(aiRes.review?.recommendedStakePctOfMax).toBe(60);
  });

  it("menggunakan OpenRouter Decisions API JSON state/questions untuk model antdigital/lingdt-decision-fast-1.0", async () => {
    expect(isDecisionsApiModel("antdigital/lingdt-decision-fast-1.0:free", "https://openrouter.ai/api/v1")).toBe(true);
    expect(isDecisionsApiModel("deepseek/deepseek-r1", "https://openrouter.ai/api/v1")).toBe(false);
    expect(resolveDecisionsEndpointUrl("https://openrouter.ai/api/v1")).toBe(
      "https://openrouter.ai/api/alpha/decisions"
    );
    expect(resolveDecisionsEndpointUrl("https://openrouter.ai/api/alpha")).toBe(
      "https://openrouter.ai/api/alpha/decisions"
    );

    const capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fakeLingdtClient = new OpenAICompatibleClient(
      {
        role: "decision",
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: "sk-or-test",
        model: "antdigital/lingdt-decision-fast-1.0:free",
        timeoutMs: 10000,
      },
      async (input, init) => {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        capturedRequests.push({ url: String(input), body });
        const questions = (body.questions ?? {}) as Record<string, unknown>;
        if ("ready" in questions) {
          return new Response(
            JSON.stringify({
              id: "dec-probe",
              model: "antdigital/lingdt-decision-fast-1.0:free",
              answers: { ready: { type: "noul", noul: 0.97, probabilities: { true: 0.97, false: 0.03 } } },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            id: "dec-eval",
            model: "antdigital/lingdt-decision-fast-1.0:free",
            answers: {
              action: {
                type: "choice",
                choice: "VETO",
                probabilities: {
                  APPROVE_BULLISH: 0.05,
                  APPROVE_BEARISH: 0.02,
                  HOLD_WAIT: 0.15,
                  VETO: 0.78,
                },
              },
              agree_with_ev: { type: "noul", noul: 0.18, probabilities: { true: 0.18, false: 0.82 } },
              recommended_stake_tier: { type: "score", score: 0.4, probabilities: { "0": 0.75, "1": 0.15 } },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    );

    const probe = await fakeLingdtClient.testConnection();
    expect(probe.status).toBe("ok");
    expect(probe.baseUrl).toBe("https://openrouter.ai/api/alpha/decisions");
    expect(capturedRequests[0]?.url).toBe("https://openrouter.ai/api/alpha/decisions");
    expect(typeof capturedRequests[0]?.body.state).toBe("string");
    expect(capturedRequests[0]?.body.questions).toHaveProperty("ready");

    const aiRes = await evaluateDecisionWithAiModel({
      report: makeFakeEvReport({ bias: "BULLISH" }),
      client: fakeLingdtClient,
    });
    expect(aiRes.status).toBe("ok");
    expect(aiRes.baseUrl).toBe("https://openrouter.ai/api/alpha/decisions");
    expect(aiRes.review?.action).toBe("VETO");
    expect(aiRes.effectiveBias).toBe("WAIT");
    expect(aiRes.review?.agreeWithEv).toBe(false);
    expect(aiRes.review?.recommendedStakePctOfMax).toBe(0);
    expect(capturedRequests[1]?.body).toHaveProperty("state");
    expect(capturedRequests[1]?.body.questions).toHaveProperty("action");
    expect(capturedRequests[1]?.body.questions).toHaveProperty("agree_with_ev");
    expect(capturedRequests[1]?.body.questions).toHaveProperty("recommended_stake_tier");
  });
});

describe("Pre-Event Macro Forecaster Agent Tool", () => {
  it("mendaftarkan dan mengeksekusi get_upcoming_event_forecasts tanpa jaringan eksternal", async () => {
    const tools = createAgentTools();
    const spec = tools.find((t) => t.name === "get_upcoming_event_forecasts");
    expect(spec).toBeDefined();

    const ctx: ToolExecutionContext = {
      financialClient: new FinancialClient(),
      memory: createInMemoryMemoryStore(),
      trades: createInMemoryTradeStore(),
      tradingClientFactory: () => {
        throw new Error("not used");
      },
      sessionId: null,
      sentimentServiceUrl: "http://127.0.0.1:8000",
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      expect(String(input)).toContain("/events/forecasts/cpi");
      return new Response(
        JSON.stringify({
          status: "ok",
          forecast: {
            event_code: "cpi",
            predicted_p50: 0.091,
            previous_value: 0.35,
            xau_impact: { expected_bias: "NEUTRAL", expected_median_pips: 4.0, scenarios: [] },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    try {
      const exec = await executeAgentTool(tools, "get_upcoming_event_forecasts", { eventCode: "cpi" }, ctx);
      expect(exec.ok).toBe(true);
      expect((exec.result as { status: string }).status).toBe("ok");
      expect((exec.result as { forecast: { event_code: string } }).forecast.event_code).toBe("cpi");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("menarik riwayat closed profit_table dari Deriv Demo tanpa menduplikasi contractId", async () => {
    const store = createInMemoryTradeStore();
    const fakeTransport: DerivTradingTransport = {
      async send(payload) {
        if ("authorize" in payload) {
          return {
            authorize: { loginid: "VRTC8888", currency: "USD", balance: 10000, is_virtual: 1, scopes: ["trade"] },
          };
        }
        if ("profit_table" in payload) {
          return {
            profit_table: {
              transactions: [
                {
                  contract_id: 999001,
                  shortcode: "MULTUP_FRXXAUUSD_50_100",
                  buy_price: 50,
                  sell_price: 72.5,
                  purchase_time: 1796600000,
                  sell_time: 1796603600,
                  longcode: "If you select 'Up', your total profit/loss will be the percentage increase in Gold/USD, multiplied by 5000, minus commissions.",
                },
                {
                  contract_id: 999002,
                  shortcode: "MULTDOWN_USDJPY_20_50",
                  buy_price: 20,
                  sell_price: 15,
                  purchase_time: 1796601000,
                  sell_time: 1796602000,
                  longcode: "USD/JPY multiplier",
                },
              ],
            },
          };
        }
        return {};
      },
      close() {},
    };

    const factory = () =>
      new DerivTradingClient({ appId: "1089", token: "demo", transport: fakeTransport });

    const first = await syncOpenDemoTrades(store, factory);
    expect(first).toHaveLength(1);
    expect(first[0]?.derivContractId).toBe("999001");
    expect(first[0]?.status).toBe("closed");
    expect(first[0]?.contractType).toBe("MULTUP");
    expect(first[0]?.multiplier).toBe(100);
    expect(first[0]?.pnlUsd).toBe(22.5);

    // Sync ulang tidak menambah duplikat
    const second = await syncOpenDemoTrades(store, factory);
    expect(second).toHaveLength(1);
  });
});
