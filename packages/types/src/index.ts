import { z } from "zod";
export { z };

export const ImpactLevelSchema = z.enum(["HIGH", "MEDIUM", "LOW"]);
export type ImpactLevel = z.infer<typeof ImpactLevelSchema>;

export const TimeframeSchema = z.enum(["1m", "5m", "15m", "30m", "1h", "4h", "1D"]);
export type Timeframe = z.infer<typeof TimeframeSchema>;

export const JobStatusSchema = z.enum(["SUCCESS", "PARTIAL", "FAILED"]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export const OHLCVSchema = z.object({
  symbol: z.string().default("XAUUSD"),
  timeframe: TimeframeSchema,
  timestampUtc: z.number().describe("Unix timestamp in seconds UTC"),
  open: z.number(),
  high: z.number(),
  low: z.number(),
  close: z.number(),
  volume: z.number().default(0),
});
export type OHLCV = z.infer<typeof OHLCVSchema>;

export const EventTypeSchema = z.object({
  id: z.string().uuid(),
  code: z.string().describe("e.g. NFP, CPI, FOMC, PPI"),
  name: z.string(),
  country: z.string().default("USD"),
  impact: ImpactLevelSchema,
  historicalStdDev: z.number().default(0.2),
});
export type EventType = z.infer<typeof EventTypeSchema>;

export const EconomicReleaseSchema = z.object({
  id: z.string().uuid(),
  eventTypeId: z.string().uuid(),
  releaseDateUtc: z.number().describe("Unix timestamp in seconds UTC"),
  actual: z.number(),
  forecast: z.number().nullable(),
  previous: z.number().nullable(),
  surpriseVal: z.number().describe("Actual - Forecast (or fallback Actual - Previous)"),
  zScore: z.number().describe("Standardized Surprise Score"),
});
export type EconomicRelease = z.infer<typeof EconomicReleaseSchema>;

export const EventReactionSchema = z.object({
  id: z.string().uuid(),
  releaseId: z.string().uuid(),
  windowMinutes: z.number().describe("e.g. 5, 15, 60"),
  basePrice: z.number().describe("Close price at T - 1m"),
  endPrice: z.number().describe("Close price at T + window"),
  deltaPips: z.number().describe("(endPrice - basePrice) * 10 for Gold"),
  maxSpikePips: z.number(),
  maxDrawdownPips: z.number(),
  isRetraced: z.boolean(),
  retraceMinutes: z.number().nullable(),
});
export type EventReaction = z.infer<typeof EventReactionSchema>;

export const COTReportSchema = z.object({
  id: z.string().uuid(),
  reportDate: z.string().describe("YYYY-MM-DD"),
  nonCommercialLong: z.number(),
  nonCommercialShort: z.number(),
  netPosition: z.number(),
  changeNet: z.number(),
});
export type COTReport = z.infer<typeof COTReportSchema>;

export const DailyDigestSchema = z.object({
  id: z.string().uuid(),
  reportDate: z.string().describe("YYYY-MM-DD"),
  openPrice: z.number(),
  highPrice: z.number(),
  lowPrice: z.number(),
  closePrice: z.number(),
  markdownContent: z.string(),
  complianceDisclaimer: z.string(),
  createdAtUtc: z.number(),
});
export type DailyDigest = z.infer<typeof DailyDigestSchema>;

export const CollectionLogSchema = z.object({
  id: z.string().uuid(),
  sourceName: z.string(),
  jobType: z.string(),
  status: JobStatusSchema,
  rowsInserted: z.number(),
  executionMs: z.number(),
  errorLog: z.string().nullable(),
  executedAtUtc: z.number(),
});
export type CollectionLog = z.infer<typeof CollectionLogSchema>;

export const COMPLIANCE_DISCLAIMER_FR10 =
  "Pemberitahuan Kepatuhan (FR-10): Seluruh data, grafik, dan analisis historis yang disajikan dalam sistem ini bertujuan murni sebagai materi edukasi dan informasi riset internal pasar. Sistem ini tidak memberikan sinyal perdagangan, rekomendasi investasi, maupun ajakan untuk bertransaksi derivatif keuangan. Penyedia sistem tidak bertanggung jawab atas keputusan finansial independen pengguna.";

// ---------------------------------------------------------------------------
// AI Agent, Expected Value Decision Engine & Deriv Demo Trade Contracts
// ---------------------------------------------------------------------------

export const DecisionBiasSchema = z.enum(["BULLISH", "BEARISH", "WAIT"]);
export type DecisionBias = z.infer<typeof DecisionBiasSchema>;

export const DecisionSignalComponentSchema = z.object({
  name: z.string(),
  label: z.string(),
  weight: z.number(),
  score: z.number().min(-1).max(1),
  available: z.boolean(),
  summary: z.string(),
});
export type DecisionSignalComponent = z.infer<typeof DecisionSignalComponentSchema>;

export const EVDecisionReportSchema = z.object({
  status: z.enum(["ok", "unavailable"]),
  reason: z.string().nullable(),
  bias: DecisionBiasSchema,
  compositeScore: z.number(),
  confidencePct: z.number(),
  winProbability: z.number(),
  entryPrice: z.number().nullable(),
  stopLoss: z.number().nullable(),
  takeProfit: z.number().nullable(),
  stopLossPips: z.number().nullable(),
  takeProfitPips: z.number().nullable(),
  riskReward: z.number().nullable(),
  expectedValueR: z.number().nullable(),
  expectedValuePips: z.number().nullable(),
  atr14: z.number().nullable(),
  invalidationNote: z.string(),
  eventRiskWarning: z.string().nullable(),
  components: z.array(DecisionSignalComponentSchema),
  generatedAtUtc: z.string(),
  disclaimer: z.string(),
});
export type EVDecisionReport = z.infer<typeof EVDecisionReportSchema>;

export const AgentMemoryScopeSchema = z.enum([
  "user_pref",
  "market_regime",
  "lesson",
  "watchlist",
]);
export type AgentMemoryScope = z.infer<typeof AgentMemoryScopeSchema>;

export const AgentMemorySchema = z.object({
  id: z.string(),
  scope: AgentMemoryScopeSchema,
  key: z.string(),
  content: z.string(),
  importance: z.number().int().min(1).max(5),
  source: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type AgentMemory = z.infer<typeof AgentMemorySchema>;

export const TradeContractTypeSchema = z.enum(["MULTUP", "MULTDOWN"]);
export type TradeContractType = z.infer<typeof TradeContractTypeSchema>;

export const TradeExecutionStatusSchema = z.enum([
  "pending_approval",
  "rejected",
  "open",
  "closed",
  "failed",
]);
export type TradeExecutionStatus = z.infer<typeof TradeExecutionStatusSchema>;

export const TradeProposalSchema = z.object({
  id: z.string(),
  decisionId: z.string().nullable(),
  sessionId: z.string().nullable(),
  derivAccountId: z.string().nullable(),
  isVirtual: z.boolean(),
  contractType: TradeContractTypeSchema,
  symbol: z.string(),
  stakeUsd: z.number(),
  multiplier: z.number(),
  stopLossUsd: z.number().nullable(),
  takeProfitUsd: z.number().nullable(),
  proposalId: z.string().nullable(),
  derivContractId: z.string().nullable(),
  entrySpot: z.number().nullable(),
  exitSpot: z.number().nullable(),
  pnlUsd: z.number().nullable(),
  expectedValueR: z.number().nullable(),
  status: TradeExecutionStatusSchema,
  reason: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type TradeProposal = z.infer<typeof TradeProposalSchema>;

// ---------------------------------------------------------------------------
// Pre-Event Macro Forecaster & Direct XAU/USD On-Release Impact Contracts
// ---------------------------------------------------------------------------

export interface EventScenarioImpact {
  scenario: "hawkish" | "inline" | "dovish";
  label: string;
  trigger_condition: string;
  probability_pct: number;
  expected_bias: "BULLISH" | "BEARISH" | "NEUTRAL";
  median_pips: number;
  p25_pips: number;
  p75_pips: number;
  typical_range_pips: number;
  directional_consistency_pct: number | null;
  sample_count: number;
  dl_prob_bullish_pct?: number;
  dl_predicted_pips_p50?: number;
  dl_predicted_pips_p10?: number;
  dl_predicted_pips_p90?: number;
  dl_predicted_range_pips?: number;
  macro_theory_bias?: "BULLISH" | "BEARISH" | "NEUTRAL" | string;
  macro_theory_pips_p50?: number;
}

export interface TrainingEpochPoint {
  epoch: number;
  train_loss: number;
  val_loss: number | null;
}

export interface TrainingHistorySummary {
  best_epoch: number;
  best_val_loss: number | null;
  epochs: TrainingEpochPoint[];
}

export interface WalkForwardFoldSummary {
  fold: number;
  train_n: number;
  val_n: number;
  test_n: number;
  train_span: string;
  test_span: string;
  oos_metric_name: string;
  oos_metric: number;
  baseline_metric?: number;
  oos_range_mae?: number;
}

export interface EventForecastCandidateMetrics {
  mae?: number;
  rmse?: number;
  mae_skill_pct?: number;
  pinball_loss?: number;
  direction_hit_rate_pct?: number | null;
  direction_pvalue?: number | null;
  interval_80_coverage_pct?: number;
  brier_score?: number;
  accuracy_pct?: number;
}

export interface EventForecastMetrics {
  model_engine?: string;
  selected_model: string;
  selected_backbone?: string;
  n_oos: number;
  mae_model: number | null;
  mae_baseline: number | null;
  rmse_model: number | null;
  rmse_baseline: number | null;
  mae_skill_pct: number;
  direction_hit_rate_pct: number | null;
  direction_pvalue: number | null;
  interval_80_coverage_pct: number | null;
  brier_score: number | null;
  baseline_brier_score: number | null;
  beats_baseline: boolean;
  edge_status: "strong" | "moderate" | "weak" | "baseline_only";
  candidates?: Record<string, EventForecastCandidateMetrics>;
  training_history?: TrainingHistorySummary;
  fold_history?: WalkForwardFoldSummary[];
  oos_history?: Array<Record<string, unknown>>;
}

export interface XauOosEvaluation {
  prediction_mode?: string;
  selected_model: string;
  n_oos: number;
  pips_mae?: number;
  pips_baseline_mae?: number;
  pips_skill_pct?: number;
  pips_rmse?: number;
  pips_pinball_loss?: number;
  pips_rank_ic?: number;
  pips_rank_ic_pvalue?: number;
  bps_mae?: number;
  bps_baseline_mae?: number;
  bps_skill_pct?: number;
  interval_80_coverage_pct?: number;
  direction_accuracy_pct: number;
  direction_pvalue: number;
  direction_brier?: number;
  range_mae_pips: number;
  range_baseline_mae_pips: number;
  range_skill_pct: number;
  range_rank_ic: number;
  range_rank_ic_pvalue: number;
  range_bps_mae?: number;
  range_bps_skill_pct?: number;
  range_bps_rank_ic?: number;
  cqr_margin_bps?: number;
  abs_move_mae_pips?: number;
  abs_move_skill_pct?: number;
  candidates?: Record<string, Record<string, number>>;
  training_history?: TrainingHistorySummary;
  fold_history?: WalkForwardFoldSummary[];
  oos_history?: Array<Record<string, unknown>>;
}

export interface EventForecastDriver {
  feature: string;
  value: number;
  impact: number;
  direction: string;
}

export interface FedWatchMarketImplied {
  source: string;
  zq_price: number | null;
  implied_rate_pct: number;
  current_target_mid_pct: number;
  implied_delta_bps: number | null;
  us2y_yield_pct: number | null;
  us2y_minus_fed_rate_pct: number | null;
  yield_curve_2s10s_pct: number | null;
  probabilities: { cut: number; hold: number; hike: number } | null;
}

export interface MacroContextSnapshot {
  cpi_yoy_pct: number | null;
  core_cpi_mom_pct: number | null;
  core_cpi_yoy_pct: number | null;
  ppi_mom_pct: number | null;
  ppi_yoy_pct: number | null;
  unrate_pct: number | null;
  wage_mom_pct: number | null;
  wage_yoy_pct: number | null;
  us2y_yield_pct: number | null;
  us10y_yield_pct: number | null;
  yield_curve_2s10s_pct: number | null;
  fedfunds_implied_rate_pct: number | null;
}

export interface UpcomingEventForecast {
  event_code: "nfp" | "cpi" | "pce" | "fomc" | string;
  event_name: string;
  release_timestamp_utc: string;
  is_scheduled_estimate: boolean;
  model_engine?: string;
  target_type: "continuous" | "discrete_fomc";
  unit: string;
  previous_value: number;
  predicted_p50: number;
  predicted_p10: number;
  predicted_p25: number;
  predicted_p75: number;
  predicted_p90: number;
  predicted_rate_p50: number | null;
  expected_delta_vs_previous: number;
  prob_above_previous: number;
  prob_below_previous: number;
  direction_bias: string;
  fomc_probabilities: { cut: number; hold: number; hike: number } | null;
  fomc_predicted_action: "CUT" | "HOLD" | "HIKE" | null;
  top_drivers: EventForecastDriver[];
  fedwatch_market_implied?: FedWatchMarketImplied | null;
  macro_context_snapshot?: MacroContextSnapshot | null;
  xau_impact: {
    prediction_mode?: string;
    dl_model_name?: string;
    reference_spot_usd?: number;
    predicted_bps_p50?: number;
    predicted_range_bps?: number;
    predicted_pips_p10?: number;
    predicted_pips_p25?: number;
    predicted_pips_p50?: number;
    predicted_pips_p75?: number;
    predicted_pips_p90?: number;
    predicted_usd_p10?: number;
    predicted_usd_p50?: number;
    predicted_usd_p90?: number;
    prob_bullish_pct?: number;
    prob_bearish_pct?: number;
    expected_bias: "BULLISH" | "BEARISH" | "NEUTRAL";
    expected_median_pips: number;
    expected_abs_move_pips?: number;
    predicted_release_range_pips?: number;
    predicted_release_range_usd?: number;
    beta_pips_per_sigma: number;
    typical_release_range_pips: number;
    volatility_regime?: "TINGGI" | "NORMAL" | "RENDAH" | string;
    volatility_scope?: string;
    macro_theory_bias?: "BULLISH" | "BEARISH" | "NEUTRAL" | string;
    macro_theory_pips_p50?: number;
    direction_alignment?: "ALIGNED" | "DIVERGENT_PRICED_IN" | string;
    alignment_explanation?: string | null;
    scenarios: EventScenarioImpact[];
    xau_oos_evaluation?: XauOosEvaluation;
  };
  oos_evaluation: EventForecastMetrics;
}

export interface EventForecastScoreboardRecord {
  event_code: string;
  release_timestamp_utc: string;
  actual_value: number;
  previous_value: number;
  predicted_p50: number;
  predicted_p10: number;
  predicted_p90: number;
  abs_error: number;
  within_80_interval: boolean;
  direction_hit: boolean | null;
  source: "live" | "oos_walk_forward";
}

export interface EventForecastBundleResponse {
  status: "ok" | "unavailable";
  model_engine?: string;
  reason?: string;
  generated_at_utc?: string;
  next_primary_event?: UpcomingEventForecast | null;
  forecasts: UpcomingEventForecast[];
  scoreboard?: {
    live_graded_count: number;
    live_records: EventForecastScoreboardRecord[];
    recent_oos_records: EventForecastScoreboardRecord[];
  };
  archive?: {
    macro_total_rows: number;
    macro_graded_rows: number;
    macro_live_graded_rows?: number;
    macro_live_pending_rows: number;
    xau_total_rows: number;
    xau_graded_rows: number;
    xau_live_graded_rows?: number;
    xau_live_pending_rows: number;
    snapshots_total_rows: number;
    updated_at_utc?: string;
  };
  disclaimer?: string;
}

/**
 * Petakan baris kalender makro ke kode forecast Stage-1 kanonik (`nfp | cpi | pce | fomc`).
 * Mengecualikan sub-seri CPI (`Core CPI m/m`, `CPI y/y`, `Core CPI y/y`) agar prediksi headline
 * `CPI m/m` tidak tertempel ganda ke baris inti/tahunan.
 */
export function mapCalendarForecastEventCode(
  eventCode: string | null | undefined,
  eventName: string | null | undefined
): "" | "nfp" | "cpi" | "pce" | "fomc" {
  const code = (eventCode ?? "").trim().toLowerCase();
  const name = (eventName ?? "").trim().toLowerCase();
  const combined = `${code} ${name}`.trim();
  if (!combined) return "";
  if (combined.includes("nfp") || combined.includes("non-farm")) return "nfp";
  if (combined.includes("pce")) return "pce";
  if (combined.includes("fomc") || combined.includes("rate decision")) return "fomc";
  if (combined.includes("cpi")) {
    if (name) {
      if (name.includes("core")) return "";
      if (name.includes("cpi m/m") || name === "cpi" || name === "cpi (mom)") return "cpi";
      return "";
    }
    return code === "cpi" ? "cpi" : "";
  }
  return "";
}
