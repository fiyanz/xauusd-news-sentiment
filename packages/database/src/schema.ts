import { pgTable, text, integer, doublePrecision, boolean, timestamp, index } from "drizzle-orm/pg-core";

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
    actual: doublePrecision("actual").notNull(),
    forecast: doublePrecision("forecast"),
    previous: doublePrecision("previous"),
    surpriseVal: doublePrecision("surprise_val").notNull(),
    zScore: doublePrecision("z_score").notNull(),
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
