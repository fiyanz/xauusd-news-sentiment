import {
  pgTable,
  text,
  integer,
  doublePrecision,
  boolean,
  timestamp,
  index,
  jsonb,
  primaryKey,
} from "drizzle-orm/pg-core";

export const eventTypes = pgTable("event_types", {
  id: text("id").primaryKey(),
  code: text("code").notNull().unique(), // NFP, CPI, FOMC, PPI
  name: text("name").notNull(),
  country: text("country").notNull().default("USD"),
  impact: text("impact").notNull().default("HIGH"), // HIGH, MEDIUM, LOW
  historicalStdDev: doublePrecision("historical_std_dev").notNull().default(0.2),
  createdAt: integer("created_at").notNull(),
});

export const economicReleases = pgTable(
  "economic_releases",
  {
    id: text("id").primaryKey(),
    eventTypeId: text("event_type_id").notNull().references(() => eventTypes.id),
    releaseDateUtc: integer("release_date_utc").notNull(),
    actual: doublePrecision("actual"),
    forecast: doublePrecision("forecast"),
    previous: doublePrecision("previous"),
    surpriseVal: doublePrecision("surprise_val"),
    zScore: doublePrecision("z_score"),
    eventName: text("event_name"),
    currency: text("currency").notNull().default("USD"),
    impact: text("impact").notNull().default("HIGH"),
    historicalStdDev: doublePrecision("historical_std_dev"),
    source: text("source"),
    forecastSource: text("forecast_source"),
    surpriseMethod: text("surprise_method"),
    isSimulated: boolean("is_simulated").notNull().default(false),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("releases_event_type_idx").on(table.eventTypeId),
    index("releases_date_idx").on(table.releaseDateUtc),
  ]
);

export const priceCandles = pgTable(
  "price_candles",
  {
    id: text("id").primaryKey(),
    symbol: text("symbol").notNull().default("XAUUSD"),
    timeframe: text("timeframe").notNull(), // 1m, 5m, 15m, 1h, 1D
    timestampUtc: integer("timestamp_utc").notNull(),
    open: doublePrecision("open").notNull(),
    high: doublePrecision("high").notNull(),
    low: doublePrecision("low").notNull(),
    close: doublePrecision("close").notNull(),
    volume: doublePrecision("volume").notNull().default(0),
    // Provenance jujur: 'deriv-cfd' (candle Deriv real), 'csv-historical'
    // (CSV historis 2010+). Nilai 'simulated' pernah dipakai untuk candle
    // sintetis — jalur itu sudah dihapus, tidak ada yang menulis lagi.
    // Default melabeli baris Deriv yang sudah ada sebelum kolom ini dibuat.
    source: text("source").notNull().default("deriv-cfd"),
  },
  (table) => [
    index("candles_sym_tf_ts_idx").on(table.symbol, table.timeframe, table.timestampUtc),
  ]
);

export const eventReactions = pgTable(
  "event_reactions",
  {
    id: text("id").primaryKey(),
    releaseId: text("release_id").notNull().references(() => economicReleases.id),
    windowMinutes: integer("window_minutes").notNull(), // 5, 15, 60
    basePrice: doublePrecision("base_price").notNull(),
    endPrice: doublePrecision("end_price").notNull(),
    deltaPips: doublePrecision("delta_pips").notNull(),
    maxSpikePips: doublePrecision("max_spike_pips").notNull(),
    maxDrawdownPips: doublePrecision("max_drawdown_pips").notNull(),
    isRetraced: boolean("is_retraced").notNull(),
    retraceMinutes: integer("retrace_minutes"),
  },
  (table) => [
    index("reactions_release_idx").on(table.releaseId),
  ]
);

export const cotReports = pgTable("cot_reports", {
  id: text("id").primaryKey(),
  reportDate: text("report_date").notNull().unique(), // YYYY-MM-DD
  nonCommercialLong: integer("non_commercial_long").notNull(),
  nonCommercialShort: integer("non_commercial_short").notNull(),
  netPosition: integer("net_position").notNull(),
  changeNet: integer("change_net").notNull(),
});

export const dailySummaries = pgTable("daily_summaries", {
  id: text("id").primaryKey(),
  reportDate: text("report_date").notNull().unique(), // YYYY-MM-DD
  openPrice: doublePrecision("open_price").notNull(),
  highPrice: doublePrecision("high_price").notNull(),
  lowPrice: doublePrecision("low_price").notNull(),
  closePrice: doublePrecision("close_price").notNull(),
  markdownContent: text("markdown_content").notNull(),
  complianceDisclaimer: text("compliance_disclaimer").notNull(),
  createdAtUtc: integer("created_at_utc").notNull(),
});

export const collectionLogs = pgTable("collection_logs", {
  id: text("id").primaryKey(),
  sourceName: text("source_name").notNull(),
  jobType: text("job_type").notNull(),
  status: text("status").notNull(), // SUCCESS, PARTIAL, FAILED
  rowsInserted: integer("rows_inserted").notNull(),
  executionMs: integer("execution_ms").notNull(),
  errorLog: text("error_log"),
  executedAtUtc: integer("executed_at_utc").notNull(),
});

/**
 * Artikel berita hasil pipeline sentiment-analysis (corpus JSONL).
 * Di-ingest worker secara incremental (watermark time_published_utc),
 * deduplikasi lewat unique url + ON CONFLICT DO NOTHING.
 */
export const newsArticles = pgTable(
  "news_articles",
  {
    id: text("id").primaryKey(),
    url: text("url").notNull().unique(),
    title: text("title").notNull(),
    summary: text("summary"),
    publisher: text("publisher"),
    sourceFeed: text("source_feed"),
    timePublishedUtc: timestamp("time_published_utc", { withTimezone: true }).notNull(),
    sentimentScore: doublePrecision("sentiment_score"),
    sentimentLabel: text("sentiment_label"),
    sentimentLm: doublePrecision("sentiment_lm"),
    topics: text("topics"), // JSON string, mis. ["commodities","forex"]
    ingestedAt: timestamp("ingested_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // Query utama: berita terbaru (ORDER BY time_published_utc DESC).
    index("news_time_published_idx").on(table.timePublishedUtc.desc()),
  ]
);

/** Sesi percakapan AI Agent (Hermes-style). */
export const agentSessions = pgTable("agent_sessions", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

/** Riwayat pesan per sesi termasuk tool calls & hasil JSON. */
export const agentMessages = pgTable(
  "agent_messages",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    role: text("role").notNull(), // user | assistant | tool
    content: text("content").notNull(),
    toolCallsJson: text("tool_calls_json"),
    decisionId: text("decision_id"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("agent_messages_session_idx").on(table.sessionId, table.createdAt),
  ]
);

/** Memori persisten Agent (preferensi user, rezim pasar, pelajaran, watchlist). */
export const agentMemories = pgTable(
  "agent_memories",
  {
    id: text("id").primaryKey(),
    scope: text("scope").notNull(), // user_pref | market_regime | lesson | watchlist
    key: text("key").notNull(),
    content: text("content").notNull(),
    importance: integer("importance").notNull().default(3),
    source: text("source").notNull().default("agent"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("agent_memories_scope_idx").on(table.scope, table.importance),
  ]
);

/** Log keputusan EV Decision Engine & Auto-Briefing Agent. */
export const agentDecisions = pgTable(
  "agent_decisions",
  {
    id: text("id").primaryKey(),
    triggerSource: text("trigger_source").notNull(), // chat | auto_news | pre_event | cli | manual
    bias: text("bias").notNull(), // BULLISH | BEARISH | WAIT
    entryPrice: doublePrecision("entry_price"),
    stopLoss: doublePrecision("stop_loss"),
    takeProfit: doublePrecision("take_profit"),
    riskReward: doublePrecision("risk_reward"),
    expectedValueR: doublePrecision("expected_value_r"),
    confidencePct: doublePrecision("confidence_pct"),
    evPayloadJson: text("ev_payload_json").notNull(),
    llmNarrative: text("llm_narrative"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("agent_decisions_created_idx").on(table.createdAt),
  ]
);

/** Proposal & eksekusi kontrak Deriv Multipliers (Demo) dengan konfirmasi 1-klik. */
export const tradeExecutions = pgTable(
  "trade_executions",
  {
    id: text("id").primaryKey(),
    decisionId: text("decision_id").references(() => agentDecisions.id),
    sessionId: text("session_id"),
    derivAccountId: text("deriv_account_id"),
    isVirtual: boolean("is_virtual").notNull().default(true),
    contractType: text("contract_type").notNull(), // MULTUP | MULTDOWN
    symbol: text("symbol").notNull().default("frxXAUUSD"),
    stakeUsd: doublePrecision("stake_usd").notNull(),
    multiplier: integer("multiplier").notNull().default(100),
    stopLossUsd: doublePrecision("stop_loss_usd"),
    takeProfitUsd: doublePrecision("take_profit_usd"),
    proposalId: text("proposal_id"),
    derivContractId: text("deriv_contract_id"),
    entrySpot: doublePrecision("entry_spot"),
    exitSpot: doublePrecision("exit_spot"),
    pnlUsd: doublePrecision("pnl_usd"),
    expectedValueR: doublePrecision("expected_value_r"),
    status: text("status").notNull().default("pending_approval"), // pending_approval | rejected | open | closed | failed
    reason: text("reason"),
    guardrailJson: text("guardrail_json"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("trade_executions_status_idx").on(table.status, table.createdAt),
  ]
);

/** Audit log revisi kalender ekonomi (perubahan konsensus forecast atau revisi actual). */
export const economicReleaseRevisions = pgTable(
  "economic_release_revisions",
  {
    id: text("id").primaryKey(),
    releaseId: text("release_id")
      .notNull()
      .references(() => economicReleases.id, { onDelete: "cascade" }),
    actual: doublePrecision("actual"),
    forecast: doublePrecision("forecast"),
    previous: doublePrecision("previous"),
    source: text("source"),
    forecastSource: text("forecast_source"),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("release_revisions_release_obs_idx").on(table.releaseId, table.observedAt.desc()),
  ]
);

/** Seri makro harian ternormalisasi (US10Y, US2Y, DXY, Oil, ZQ, FedFunds, 2s10s). */
export const macroDailyObservations = pgTable(
  "macro_daily_observations",
  {
    obsDate: text("obs_date").notNull(),
    seriesCode: text("series_code").notNull(),
    rawClose: doublePrecision("raw_close"),
    close: doublePrecision("close"),
    delta1d: doublePrecision("delta_1d"),
    delta5d: doublePrecision("delta_5d"),
    lag1d: doublePrecision("lag_1d"),
    isSimulated: boolean("is_simulated").notNull().default(false),
    source: text("source").notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.obsDate, table.seriesCode] }),
    index("macro_daily_series_date_idx").on(table.seriesCode, table.obsDate.desc()),
  ]
);

/** Indikator makro bulanan Point-in-Time (CPI, Core CPI, PPI, UNRATE, Wages). */
export const macroMonthlyIndicators = pgTable(
  "macro_monthly_indicators",
  {
    seriesId: text("series_id").notNull(),
    obsMonth: text("obs_month").notNull(),
    availableUtc: timestamp("available_utc", { withTimezone: true }).notNull(),
    value: doublePrecision("value").notNull(),
    momPct: doublePrecision("mom_pct"),
    yoyPct: doublePrecision("yoy_pct"),
    delta1m: doublePrecision("delta_1m"),
    delta3m: doublePrecision("delta_3m"),
    source: text("source").notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.seriesId, table.obsMonth] }),
    index("macro_monthly_available_idx").on(table.availableUtc.desc()),
  ]
);

/** Log eksekusi pipeline beserta manifest provenance JSONB (menggantikan provenance.json yang ketimpa). */
export const pipelineRuns = pgTable(
  "pipeline_runs",
  {
    id: text("id").primaryKey(),
    runType: text("run_type").notNull(), // full_sync | event_forecast_refresh | calendar_refresh | news_watcher_refresh | backfill
    triggerSource: text("trigger_source").notNull(), // api | worker | news_watcher | cli | manual
    status: text("status").notNull(), // running | success | partial | failed
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    durationMs: integer("duration_ms"),
    provenanceJson: jsonb("provenance_json").$type<Record<string, unknown> | null>(),
    summaryJson: jsonb("summary_json").$type<Record<string, unknown> | null>(),
    errorMessage: text("error_message"),
  },
  (table) => [
    index("pipeline_runs_type_started_idx").on(table.runType, table.startedAt.desc()),
  ]
);

/** Histori append-only hasil inferensi Event Forecaster (Stage 1 + Stage 2 + konteks makro JSONB). */
export const eventForecastRuns = pgTable(
  "event_forecast_runs",
  {
    id: text("id").primaryKey(),
    pipelineRunId: text("pipeline_run_id").references(() => pipelineRuns.id, {
      onDelete: "set null",
    }),
    eventCode: text("event_code").notNull(),
    releaseDate: text("release_date").notNull(),
    releaseTimestampUtc: timestamp("release_timestamp_utc", { withTimezone: true }).notNull(),
    inferenceMode: text("inference_mode").notNull(),
    modelEngine: text("model_engine").notNull(),
    modelName: text("model_name"),
    predictedP50: doublePrecision("predicted_p50"),
    fomcPredictedAction: text("fomc_predicted_action"),
    expectedXauBias: text("expected_xau_bias"),
    expectedMedianPips: doublePrecision("expected_median_pips"),
    volatilityRegime: text("volatility_regime"),
    isPreReleaseLock: boolean("is_pre_release_lock").notNull().default(false),
    payloadJson: jsonb("payload_json").$type<Record<string, unknown>>().notNull(),
    generatedAt: timestamp("generated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("event_forecast_runs_event_rel_idx").on(
      table.eventCode,
      table.releaseDate,
      table.generatedAt.desc()
    ),
    index("event_forecast_runs_gen_idx").on(table.generatedAt.desc()),
  ]
);

/** Arsip permanen Prediksi vs Aktual (OOS Walk-Forward & Live Pre-Release yang immutable setelah ter-grade). */
export const eventForecastArchive = pgTable(
  "event_forecast_archive",
  {
    dataset: text("dataset").notNull(), // macro | xau
    recordId: text("record_id").notNull(),
    source: text("source").notNull(), // oos_walk_forward | live_pre_release
    status: text("status").notNull(), // pending | graded
    eventCode: text("event_code").notNull(),
    releaseDate: text("release_date").notNull(),
    releaseTimestampUtc: timestamp("release_timestamp_utc", { withTimezone: true }),
    modelName: text("model_name"),
    predictedP50: doublePrecision("predicted_p50"),
    actualValue: doublePrecision("actual_value"),
    absError: doublePrecision("abs_error"),
    within80Interval: boolean("within_80_interval"),
    directionHit: boolean("direction_hit"),
    recordJson: jsonb("record_json").$type<Record<string, unknown>>().notNull(),
    forecastSavedAt: timestamp("forecast_saved_at", { withTimezone: true }),
    gradedAt: timestamp("graded_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.dataset, table.recordId] }),
    index("event_archive_filter_idx").on(
      table.dataset,
      table.source,
      table.eventCode,
      table.releaseDate.desc()
    ),
  ]
);

/** Evaluasi model walk-forward, scoreboard, dan uji signifikansi (JSONB). */
export const modelEvaluations = pgTable(
  "model_evaluations",
  {
    id: text("id").primaryKey(),
    evalType: text("eval_type").notNull(), // event_walk_forward | event_scoreboard | significance
    modelEngine: text("model_engine").notNull(),
    generatedAt: timestamp("generated_at", { withTimezone: true }).notNull().defaultNow(),
    payloadJson: jsonb("payload_json").$type<Record<string, unknown>>().notNull(),
  },
  (table) => [
    index("model_evaluations_type_gen_idx").on(table.evalType, table.generatedAt.desc()),
  ]
);
