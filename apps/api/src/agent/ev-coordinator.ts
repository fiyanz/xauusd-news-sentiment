/**
 * EV Decision Coordinator — memisahkan orkestrasi DB/peer fetch + evaluasi EV +
 * persistensi `agent_decisions` dari adaptor definisi tool LLM (`tools.ts`).
 */
import crypto from "node:crypto";
import { evaluateExpectedValueDecision, runEventStudy } from "@repo/core-analytics";
import {
  agentDecisions,
  createDrizzleCandleReader,
  db,
  desc,
  newsArticles,
} from "@repo/database";
import {
  createHttpSentimentPeer,
  getCandles,
  type CandleDbPort,
  type FinancialClient,
  type SentimentPeerPort,
} from "@repo/financial-clients";
import type { EVDecisionReport, OHLCV, Timeframe } from "@repo/types";
import { fetchEventStudyCandlesFromDb } from "../market/study-candles.js";
import { evaluateDecisionWithAiModel, type DecisionAiEvaluationResult } from "./decision-ai.js";

export interface EvCoordinatorContext {
  financialClient: FinancialClient;
  sentimentServiceUrl: string;
  sentimentPeer?: SentimentPeerPort;
  candleDb?: CandleDbPort;
  lastEvDecision?: { id: string; report: EVDecisionReport } | null;
  persistDecision?: boolean;
}

export interface AgentDecisionSummaryRow {
  id: string;
  triggerSource: string;
  bias: string;
  entryPrice: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  riskReward: number | null;
  expectedValueR: number | null;
  confidencePct: number | null;
  evPayloadJson: string;
  llmNarrative: string | null;
  createdAt: number;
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

export async function listRecentEvDecisions(
  limit: number = 15
): Promise<AgentDecisionSummaryRow[]> {
  const safeLimit = Math.min(Math.max(Math.trunc(limit) || 15, 1), 50);
  const rows = await db
    .select()
    .from(agentDecisions)
    .orderBy(desc(agentDecisions.createdAt))
    .limit(safeLimit)
    .catch(() => []);

  return rows.map((r) => ({
    id: r.id,
    triggerSource: r.triggerSource,
    bias: r.bias,
    entryPrice: r.entryPrice,
    stopLoss: r.stopLoss,
    takeProfit: r.takeProfit,
    riskReward: r.riskReward,
    expectedValueR: r.expectedValueR,
    confidencePct: r.confidencePct,
    evPayloadJson: r.evPayloadJson,
    llmNarrative: r.llmNarrative,
    createdAt: r.createdAt,
  }));
}

export async function computeAndOptionallyPersistEvDecision(
  ctx: EvCoordinatorContext,
  triggerSource: "chat" | "auto_news" | "pre_event" | "cli" | "manual" = "chat",
  opts: { withAiReview?: boolean; contextNote?: string } = {}
): Promise<{
  decisionId: string | null;
  report: EVDecisionReport;
  decisionModel: DecisionAiEvaluationResult | null;
}> {
  const candlePort = ctx.candleDb ?? createDrizzleCandleReader("XAUUSD");
  const sentimentPeer =
    ctx.sentimentPeer ?? createHttpSentimentPeer({ baseUrl: ctx.sentimentServiceUrl });

  const [
    candles15mWin,
    candles1hWin,
    mlPred,
    mlSig,
    eventForecastBundle,
    calendar,
    cot,
    recentNewsRows,
  ] = await Promise.all([
    getCandles("15m", 120, undefined, { db: candlePort }).catch(() => null),
    getCandles("1h", 120, undefined, { db: candlePort }).catch(() => null),
    sentimentPeer.getPrediction({ timeoutMs: 5000 }).catch(() => null),
    sentimentPeer.getSignificance({ timeoutMs: 5000 }).catch(() => null),
    sentimentPeer.getEventForecasts({ timeoutMs: 5000 }).catch(() => null),
    ctx.financialClient.fetchEconomicCalendar(40).catch(() => []),
    ctx.financialClient.fetchLatestCOTReport().catch(() => null),
    db
      .select()
      .from(newsArticles)
      .orderBy(desc(newsArticles.timePublishedUtc))
      .limit(20)
      .catch(() => []),
  ]);

  const candles15m = candles15mWin?.data ?? [];
  const candles1h = candles1hWin?.data ?? [];
  const livePrice =
    candles15m[candles15m.length - 1]?.close ??
    candles1h[candles1h.length - 1]?.close ??
    null;

  const nowSec = Math.floor(Date.now() / 1000);
  const upcomingHigh = calendar
    .filter((item) => item.impact === "HIGH" && item.dateUtc >= nowSec)
    .sort((a, b) => a.dateUtc - b.dateUtc)[0];

  const recentReleasedHigh = calendar
    .filter((item) => item.impact === "HIGH" && item.dateUtc <= nowSec && item.actual !== null)
    .sort((a, b) => b.dateUtc - a.dateUtc)[0];

  let eventStudyConsistencyPct: number | null = null;
  let eventStudyMeanPips: number | null = null;
  const focusCode = upcomingHigh?.eventCode ?? recentReleasedHigh?.eventCode ?? null;
  if (focusCode) {
    const study = await runEventStudy(focusCode, {
      candles: {
        fetchCandlesUpTo: (endUtc, limit) =>
          fetchEventStudyCandlesFromDb(endUtc, limit, candlePort),
      },
      calendar: { fetchReleases: () => ctx.financialClient.fetchEconomicCalendar(60) },
    }).catch(() => null);
    if (study?.aggregatedStats) {
      eventStudyConsistencyPct = study.aggregatedStats.directionalConsistency;
      eventStudyMeanPips = study.aggregatedStats.meanDeltaPips;
    }
  }

  let recentSurpriseZ: number | null = null;
  if (
    recentReleasedHigh &&
    recentReleasedHigh.actual !== null &&
    typeof recentReleasedHigh.historicalStdDev === "number" &&
    recentReleasedHigh.historicalStdDev > 0
  ) {
    const baseline =
      recentReleasedHigh.forecast ?? recentReleasedHigh.previous ?? recentReleasedHigh.actual;
    recentSurpriseZ = Number(
      ((recentReleasedHigh.actual - baseline) / recentReleasedHigh.historicalStdDev).toFixed(2)
    );
  }

  const scoredNews = recentNewsRows.filter((row) => typeof row.sentimentScore === "number");
  const avgSentimentScore =
    scoredNews.length > 0
      ? scoredNews.reduce((sum, r) => sum + (r.sentimentScore ?? 0), 0) / scoredNews.length
      : null;

  const sigPayload = (mlSig as { hit_ratio_sig?: number } | null) ?? null;
  const predPayload = mlPred as
    | {
        status?: string;
        predicted_return_pct?: number;
        threshold_pct?: number;
        confidence_pct?: number;
        sentiment_adds_value?: boolean;
      }
    | null;

  const primaryUpForecast =
    (eventForecastBundle?.status === "ok"
      ? eventForecastBundle.forecasts?.find((f) =>
          upcomingHigh?.eventCode
            ? upcomingHigh.eventCode.toLowerCase().includes(f.event_code.toLowerCase())
            : false
        ) ??
        eventForecastBundle.next_primary_event ??
        eventForecastBundle.forecasts?.[0]
      : undefined) ?? null;

  const upcomingForecastInput = primaryUpForecast
    ? {
        eventCode: primaryUpForecast.event_code,
        eventName: primaryUpForecast.event_name,
        releaseTimestampUtc: primaryUpForecast.release_timestamp_utc,
        expectedXauBias: primaryUpForecast.xau_impact.expected_bias,
        expectedMedianPips:
          primaryUpForecast.xau_impact.predicted_pips_p50 ??
          primaryUpForecast.xau_impact.expected_median_pips,
        predictedRangePips: primaryUpForecast.xau_impact.predicted_release_range_pips ?? null,
        predictedPipsP10: primaryUpForecast.xau_impact.predicted_pips_p10 ?? null,
        predictedPipsP90: primaryUpForecast.xau_impact.predicted_pips_p90 ?? null,
        probDirectionPct:
          primaryUpForecast.event_code === "fomc" && primaryUpForecast.fomc_probabilities
            ? Math.max(
                primaryUpForecast.fomc_probabilities.cut,
                primaryUpForecast.fomc_probabilities.hold,
                primaryUpForecast.fomc_probabilities.hike
              ) * 100
            : Math.max(primaryUpForecast.prob_above_previous, primaryUpForecast.prob_below_previous),
        probBullishPct: primaryUpForecast.xau_impact.prob_bullish_pct ?? null,
        volatilityRegime: primaryUpForecast.xau_impact.volatility_regime ?? null,
        edgeStatus: primaryUpForecast.oos_evaluation.edge_status,
        predictedSummary:
          primaryUpForecast.event_code === "fomc"
            ? `${primaryUpForecast.fomc_predicted_action ?? "HOLD"} (P50=${primaryUpForecast.predicted_p50} bps)`
            : `${primaryUpForecast.predicted_p50} ${primaryUpForecast.unit} (prev ${primaryUpForecast.previous_value})`,
      }
    : null;

  const report = evaluateExpectedValueDecision({
    candles15m: toOhlcvRows(candles15m),
    candles1h: toOhlcvRows(candles1h),
    livePrice,
    mlPrediction: predPayload
      ? {
          status: predPayload.status ?? "ok",
          predicted_return_pct: predPayload.predicted_return_pct ?? null,
          threshold_pct: predPayload.threshold_pct ?? null,
          confidence_pct: predPayload.confidence_pct ?? null,
          sentiment_adds_value: predPayload.sentiment_adds_value ?? null,
          hit_ratio_sig: sigPayload?.hit_ratio_sig ?? null,
        }
      : null,
    newsSummary: {
      avgSentimentScore,
      articleCount: recentNewsRows.length,
      relevantCount: scoredNews.length,
    },
    calendarSummary: {
      hoursToNextHighImpact: upcomingHigh
        ? Number(((upcomingHigh.dateUtc - nowSec) / 3600).toFixed(2))
        : null,
      nextEventCode: upcomingHigh?.eventCode ?? null,
      nextEventName: upcomingHigh?.eventName ?? null,
      recentSurpriseZ,
      eventStudyConsistencyPct,
      eventStudyMeanPips,
      upcomingForecast: upcomingForecastInput,
    },
    cotReport: cot
      ? {
          netPosition: cot.netPosition,
          changeNet: cot.changeNet,
          nonCommercialLong: cot.nonCommercialLong,
          nonCommercialShort: cot.nonCommercialShort,
        }
      : null,
  });

  let decisionId: string | null = null;
  if (ctx.persistDecision !== false) {
    decisionId = `dec_${crypto.randomUUID()}`;
    try {
      await db.insert(agentDecisions).values({
        id: decisionId,
        triggerSource,
        bias: report.bias,
        entryPrice: report.entryPrice,
        stopLoss: report.stopLoss,
        takeProfit: report.takeProfit,
        riskReward: report.riskReward,
        expectedValueR: report.expectedValueR,
        confidencePct: report.confidencePct,
        evPayloadJson: JSON.stringify(report),
        llmNarrative: null,
        createdAt: Math.floor(Date.now() / 1000),
      });
    } catch {
      decisionId = null;
    }
  }

  if (decisionId) {
    ctx.lastEvDecision = { id: decisionId, report };
  }

  let decisionModel: DecisionAiEvaluationResult | null = null;
  if (opts.withAiReview) {
    decisionModel = await evaluateDecisionWithAiModel({
      report,
      contextNote: opts.contextNote,
      decisionId,
    });
    if (decisionModel.status === "ok" && decisionModel.effectiveBias !== report.bias) {
      report.bias = decisionModel.effectiveBias;
      report.invalidationNote = `${report.invalidationNote} [Decision AI Review: ${decisionModel.review?.action}]`;
      if (decisionId) {
        ctx.lastEvDecision = { id: decisionId, report };
      }
    }
  }

  return { decisionId, report, decisionModel };
}
