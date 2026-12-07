import { agentDecisions, db, eq } from "@repo/database";
import { z, type EVDecisionReport } from "@repo/types";
import {
  createLlmClientForRole,
  type OpenAICompatibleClient,
} from "./llm-client.js";

/**
 * Dedicated Decision Model evaluator (OpenRouter / OpenAI-compatible reasoning model)
 * that audits quantitative 5-pillar Expected Value (EV) reports. Deterministic EV
 * guardrails remain authoritative: the AI model can VETO/HOLD a setup, never bypass WAIT.
 */

export const DecisionAiActionSchema = z.enum([
  "APPROVE_BULLISH",
  "APPROVE_BEARISH",
  "HOLD_WAIT",
  "VETO",
]);
export type DecisionAiAction = z.infer<typeof DecisionAiActionSchema>;

export const DecisionAiReviewSchema = z.object({
  action: DecisionAiActionSchema,
  confidenceAdjustmentPct: z.number().min(-25).max(25).default(0),
  agreeWithEv: z.boolean(),
  rationale: z.string().min(5).max(800),
  keyRisks: z.array(z.string().max(200)).max(5).default([]),
  recommendedStakePctOfMax: z.number().min(0).max(100).default(50),
});
export type DecisionAiReview = z.infer<typeof DecisionAiReviewSchema>;

export interface DecisionAiEvaluationResult {
  status: "ok" | "unavailable" | "error";
  provider: "openrouter" | "openai-compatible";
  model: string;
  baseUrl: string;
  review: DecisionAiReview | null;
  effectiveBias: EVDecisionReport["bias"];
  reason?: string;
}

/**
 * Strips `<think>...</think>` reasoning tags (DeepSeek-R1) and markdown code fences
 * before extracting the structured JSON verdict.
 */
export function parseDecisionModelJson(rawContent: string): DecisionAiReview | null {
  const withoutThink = rawContent.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const unfenced = withoutThink
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start === -1 || end <= start) return null;

  try {
    const parsed = JSON.parse(unfenced.slice(start, end + 1)) as unknown;
    const validated = DecisionAiReviewSchema.safeParse(parsed);
    return validated.success ? validated.data : null;
  } catch {
    return null;
  }
}

export function resolveEffectiveBias(
  evBias: EVDecisionReport["bias"],
  review: DecisionAiReview | null
): EVDecisionReport["bias"] {
  if (evBias === "WAIT") return "WAIT";
  if (!review) return evBias;
  if (review.action === "VETO" || review.action === "HOLD_WAIT") {
    return "WAIT";
  }
  if (evBias === "BULLISH" && review.action === "APPROVE_BULLISH") return "BULLISH";
  if (evBias === "BEARISH" && review.action === "APPROVE_BEARISH") return "BEARISH";
  // Direction mismatch -> safer to stay WAIT
  return "WAIT";
}

export async function evaluateDecisionWithAiModel(params: {
  report: EVDecisionReport;
  contextNote?: string;
  decisionId?: string | null;
  client?: OpenAICompatibleClient;
}): Promise<DecisionAiEvaluationResult> {
  const client = params.client ?? createLlmClientForRole("decision");
  const cfg = client.getConfig();
  const provider: "openrouter" | "openai-compatible" = cfg.baseUrl.includes("openrouter.ai")
    ? "openrouter"
    : "openai-compatible";

  if (!client.isConfigured()) {
    return {
      status: "unavailable",
      provider,
      model: cfg.model,
      baseUrl: cfg.baseUrl,
      review: null,
      effectiveBias: params.report.bias,
      reason:
        "DECISION_LLM_API_KEY / OPENROUTER_API_KEY belum dikonfigurasi di .env (EV Engine deterministik tetap aktif).",
    };
  }

  const systemPrompt = [
    "Anda adalah Quantitative Decision Auditor (JEV AI Reviewer) untuk instrumen XAU/USD (Deriv Multipliers Demo).",
    "Tugas Anda mengaudit output 5-pilar EV Decision Engine secara ketat.",
    "Aturan keras:",
    "- Jika EV bias = WAIT atau expectedValueR <= 0.15 atau ada event HIGH-impact dekat, Anda WAJIB memilih HOLD_WAIT atau VETO.",
    "- Anda hanya boleh memilih APPROVE_BULLISH bila EV bias == BULLISH, atau APPROVE_BEARISH bila EV bias == BEARISH.",
    "- Jawab HANYA dalam format JSON valid dengan kunci:",
    '  {"action":"APPROVE_BULLISH|APPROVE_BEARISH|HOLD_WAIT|VETO","confidenceAdjustmentPct":0,"agreeWithEv":true,"rationale":"penjelasan singkat Bahasa Indonesia","keyRisks":["risiko 1"],"recommendedStakePctOfMax":50}',
  ].join("\n");

  const userPrompt = JSON.stringify({
    contextNote: params.contextNote || null,
    evReport: {
      status: params.report.status,
      bias: params.report.bias,
      compositeScore: params.report.compositeScore,
      confidencePct: params.report.confidencePct,
      winProbability: params.report.winProbability,
      entryPrice: params.report.entryPrice,
      stopLoss: params.report.stopLoss,
      takeProfit: params.report.takeProfit,
      riskReward: params.report.riskReward,
      expectedValueR: params.report.expectedValueR,
      eventRiskWarning: params.report.eventRiskWarning,
      invalidationNote: params.report.invalidationNote,
      components: params.report.components,
    },
  });

  const completion = await client.completeChat({
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    temperature: 0.1,
    maxTokens: 600,
    stream: false,
    ...(provider === "openai-compatible" ? { responseFormat: { type: "json_object" } } : {}),
  });

  if (completion.status !== "ok") {
    return {
      status: completion.status,
      provider,
      model: cfg.model,
      baseUrl: cfg.baseUrl,
      review: null,
      effectiveBias: params.report.bias,
      reason: completion.reason || "Gagal menghubungi model pengambil keputusan.",
    };
  }

  const parsed = parseDecisionModelJson(completion.content);
  if (!parsed) {
    return {
      status: "error",
      provider,
      model: cfg.model,
      baseUrl: cfg.baseUrl,
      review: null,
      effectiveBias: params.report.bias,
      reason: "Respons model pengambil keputusan tidak menghasilkan JSON terstruktur yang valid.",
    };
  }

  const effectiveBias = resolveEffectiveBias(params.report.bias, parsed);
  const result: DecisionAiEvaluationResult = {
    status: "ok",
    provider,
    model: cfg.model,
    baseUrl: cfg.baseUrl,
    review: parsed,
    effectiveBias,
  };

  if (params.decisionId) {
    const auditLine = `[Decision AI · ${cfg.model} -> ${parsed.action} | Effective: ${effectiveBias}] ${parsed.rationale}`;
    await db
      .update(agentDecisions)
      .set({ llmNarrative: auditLine })
      .where(eq(agentDecisions.id, params.decisionId))
      .catch(() => {});
  }

  return result;
}
