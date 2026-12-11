import { agentDecisions, db, eq } from "@repo/database";
import { z, type EVDecisionReport } from "@repo/types";
import {
  createLlmClientForRole,
  isDecisionsApiModel,
  resolveDecisionsEndpointUrl,
  type DecisionQuestionAnswer,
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

function buildEvStatePayload(report: EVDecisionReport, contextNote?: string) {
  return {
    contextNote: contextNote || null,
    evReport: {
      status: report.status,
      bias: report.bias,
      compositeScore: report.compositeScore,
      confidencePct: report.confidencePct,
      winProbability: report.winProbability,
      entryPrice: report.entryPrice,
      stopLoss: report.stopLoss,
      takeProfit: report.takeProfit,
      riskReward: report.riskReward,
      expectedValueR: report.expectedValueR,
      eventRiskWarning: report.eventRiskWarning,
      invalidationNote: report.invalidationNote,
      components: report.components,
    },
  };
}

function mapDecisionAnswersToReview(
  answers: Record<string, DecisionQuestionAnswer>,
  report: EVDecisionReport
): DecisionAiReview | null {
  const actionAns = answers.action;
  if (!actionAns) return null;

  let chosen = actionAns.choice;
  const actionProbs = actionAns.probabilities ?? {};
  if (!chosen || !DecisionAiActionSchema.safeParse(chosen).success) {
    const ranked = Object.entries(actionProbs)
      .filter(([k]) => DecisionAiActionSchema.safeParse(k).success)
      .sort((a, b) => Number(b[1]) - Number(a[1]));
    chosen = ranked[0]?.[0];
  }
  const actionParsed = DecisionAiActionSchema.safeParse(chosen);
  if (!actionParsed.success) return null;

  const action = actionParsed.data;
  const actionProb =
    typeof actionProbs[action] === "number" && Number.isFinite(actionProbs[action])
      ? actionProbs[action]
      : 0.5;

  const agreeAns = answers.agree_with_ev;
  const agreeProb =
    typeof agreeAns?.noul === "number"
      ? agreeAns.noul
      : typeof agreeAns?.probabilities?.true === "number"
      ? agreeAns.probabilities.true
      : 0.5;
  const actionMatchesBias =
    (action === "APPROVE_BULLISH" && report.bias === "BULLISH") ||
    (action === "APPROVE_BEARISH" && report.bias === "BEARISH") ||
    (action === "HOLD_WAIT" && report.bias === "WAIT");
  const agreeWithEv = action === "VETO" ? false : actionMatchesBias || agreeProb >= 0.5;

  const stakeScore = Number(answers.recommended_stake_tier?.score ?? 2);
  const rawStakePct = Number.isFinite(stakeScore)
    ? Math.round(Math.min(100, Math.max(0, (stakeScore / 4) * 100)))
    : 50;
  const recommendedStakePctOfMax = action === "VETO" ? 0 : action === "HOLD_WAIT" ? Math.min(rawStakePct, 25) : rawStakePct;

  const rawAdj =
    action === "VETO"
      ? -15
      : action === "HOLD_WAIT"
      ? -5
      : Math.round((actionProb - 0.5) * 20);
  const confidenceAdjustmentPct = Math.max(-25, Math.min(25, rawAdj));

  const keyRisks: string[] = [];
  if (report.eventRiskWarning) keyRisks.push(report.eventRiskWarning.slice(0, 180));
  for (const comp of report.components) {
    if (keyRisks.length >= 5) break;
    if (comp.available && comp.score < -0.15) {
      keyRisks.push(`${comp.label}: skor ${comp.score.toFixed(2)}`.slice(0, 180));
    }
  }
  if (keyRisks.length === 0) {
    keyRisks.push(`Probabilitas keputusan ${action} = ${(actionProb * 100).toFixed(0)}%`);
  }

  const evLabel =
    report.expectedValueR != null && Number.isFinite(report.expectedValueR)
      ? `EV ${report.expectedValueR >= 0 ? "+" : ""}${report.expectedValueR.toFixed(2)}R`
      : "EV n/a";
  const rationale = [
    `Decisions API: ${action} (${(actionProb * 100).toFixed(0)}%)`,
    `selaras EV ${(agreeProb * 100).toFixed(0)}%`,
    evLabel,
    `stake saran ${recommendedStakePctOfMax}% maks`,
    report.eventRiskWarning ? `waspada event risiko` : null,
  ]
    .filter(Boolean)
    .join(" · ")
    .slice(0, 780);

  const validated = DecisionAiReviewSchema.safeParse({
    action,
    confidenceAdjustmentPct,
    agreeWithEv,
    rationale,
    keyRisks,
    recommendedStakePctOfMax,
  });
  return validated.success ? validated.data : null;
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

  const stateObj = buildEvStatePayload(params.report, params.contextNote);
  let parsed: DecisionAiReview | null = null;
  let usedBaseUrl = cfg.baseUrl;

  if (isDecisionsApiModel(cfg.model, cfg.baseUrl)) {
    usedBaseUrl = resolveDecisionsEndpointUrl(cfg.baseUrl);
    const decRes = await client.completeDecision({
      state: JSON.stringify(stateObj),
      questions: {
        action: {
          type: "choice",
          instructions:
            "As Quantitative Decision Auditor (JEV AI) for XAU/USD, pick the final decision strictly obeying EV rules: if EV bias is WAIT or expectedValueR <= 0.15 or high-impact event risk is active, choose HOLD_WAIT or VETO; APPROVE_BULLISH only when EV bias == BULLISH; APPROVE_BEARISH only when EV bias == BEARISH.",
          criteria: {
            APPROVE_BULLISH: "EV bias is BULLISH, expectedValueR > 0.15, and multi-pillar signals justify long entry.",
            APPROVE_BEARISH: "EV bias is BEARISH, expectedValueR > 0.15, and multi-pillar signals justify short entry.",
            HOLD_WAIT: "EV bias is WAIT, expectedValueR <= 0.15, or conviction is insufficient right now.",
            VETO: "Active macro event risk or severe cross-pillar conflict warrants blocking entry.",
          },
        },
        agree_with_ev: {
          type: "noul",
          instructions: "Do you agree with the EV Decision Engine quantitative bias?",
          criteria: {
            true: "EV bias aligns with pillar scores and risk constraints.",
            false: "Evidence conflicts or risk warning requires restraint.",
          },
        },
        recommended_stake_tier: {
          type: "score",
          instructions: "Select recommended position sizing tier as percentage of max allowed stake.",
          criteria: [
            "0% of max stake — block or veto trade",
            "25% of max stake — defensive small allocation",
            "50% of max stake — standard balanced allocation",
            "75% of max stake — strong multi-pillar alignment",
            "100% of max stake — highest conviction setup",
          ],
        },
      },
    });
    if (decRes.status !== "ok") {
      return {
        status: decRes.status,
        provider,
        model: cfg.model,
        baseUrl: usedBaseUrl,
        review: null,
        effectiveBias: params.report.bias,
        reason: decRes.reason || "Gagal menghubungi OpenRouter Decisions API.",
      };
    }
    parsed = mapDecisionAnswersToReview(decRes.answers, params.report);
  } else {
    const systemPrompt = [
      "Anda adalah Quantitative Decision Auditor (JEV AI Reviewer) untuk instrumen XAU/USD (Deriv Multipliers Demo).",
      "Tugas Anda mengaudit output 5-pilar EV Decision Engine secara ketat.",
      "Aturan keras:",
      "- Jika EV bias = WAIT atau expectedValueR <= 0.15 atau ada event HIGH-impact dekat, Anda WAJIB memilih HOLD_WAIT atau VETO.",
      "- Anda hanya boleh memilih APPROVE_BULLISH bila EV bias == BULLISH, atau APPROVE_BEARISH bila EV bias == BEARISH.",
      "- Jawab HANYA dalam format JSON valid dengan kunci:",
      '  {"action":"APPROVE_BULLISH|APPROVE_BEARISH|HOLD_WAIT|VETO","confidenceAdjustmentPct":0,"agreeWithEv":true,"rationale":"penjelasan singkat Bahasa Indonesia","keyRisks":["risiko 1"],"recommendedStakePctOfMax":50}',
    ].join("\n");

    const completion = await client.completeChat({
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: JSON.stringify(stateObj) },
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
        baseUrl: usedBaseUrl,
        review: null,
        effectiveBias: params.report.bias,
        reason: completion.reason || "Gagal menghubungi model pengambil keputusan.",
      };
    }
    parsed = parseDecisionModelJson(completion.content);
  }

  if (!parsed) {
    return {
      status: "error",
      provider,
      model: cfg.model,
      baseUrl: usedBaseUrl,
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
    baseUrl: usedBaseUrl,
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
