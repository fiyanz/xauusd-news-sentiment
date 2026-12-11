/**
 * Entrypoint proses worker (timer + wiring port produksi di atas `orchestrator.ts`).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import {
  FinancialClient,
  DerivClient,
  createHttpSentimentPeer,
  getCandles,
  runSentimentSyncAndWait,
  type CandleDbPort,
} from "@repo/financial-clients";
import type { Timeframe } from "@repo/types";
import {
  db,
  sql,
  createDrizzleCandleReader,
  purgeUnalignedCandlesFromDb,
  queryEconomicCalendarFromDb,
  eventTypes,
  economicReleases,
  eventReactions,
  collectionLogs,
} from "@repo/database";
import type { EventStudyReport } from "@repo/core-analytics";
import { ingestNewsCorpus } from "./news-db.js";
import { healAllCandleGaps } from "./candle-gap-service.js";
import { createWorkerOrchestrator, type CollectionLogInput } from "./orchestrator.js";

const client = new FinancialClient({
  calendarDbLoader: queryEconomicCalendarFromDb,
  candleDbPort: createDrizzleCandleReader("XAUUSD"),
});
const sentimentPeer = createHttpSentimentPeer();

const API_INTERNAL_URL = (
  process.env.API_INTERNAL_URL || "http://127.0.0.1:4000"
).replace(/\/+$/, "");
const AGENT_BRIEFING_COOLDOWN_MS = 30 * 60 * 1000;
let lastAgentBriefingAt = 0;

const DERIV_APP_ID = process.env.DERIV_APP_ID ?? "";
const DERIV_SYMBOL = "frxXAUUSD";
const SYNC_POLL_INTERVAL_MS = 10_000;
const SYNC_TIMEOUT_MS = 20 * 60 * 1000;
const HEARTBEAT_PATH = "/tmp/worker-heartbeat";

const workerCandleDbPort: CandleDbPort = createDrizzleCandleReader("XAUUSD");

async function triggerAgentAutoBriefing(
  triggerSource: "auto_news" | "pre_event",
  headlineContext: string
): Promise<void> {
  if (process.env.AGENT_AUTO_BRIEFING === "false") return;
  const now = Date.now();
  if (now - lastAgentBriefingAt < AGENT_BRIEFING_COOLDOWN_MS) return;

  try {
    const res = await fetch(`${API_INTERNAL_URL}/api/v1/agent/briefings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ triggerSource, headlineContext }),
      signal: AbortSignal.timeout(20_000),
    });
    if (res.ok) {
      lastAgentBriefingAt = now;
      console.log(`[Worker] Agent Auto-Briefing tersimpan (${triggerSource}): ${headlineContext}`);
    }
  } catch (err) {
    console.warn(
      `[Worker] Gagal trigger Agent Auto-Briefing: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

async function logCollectionRun(entry: CollectionLogInput): Promise<void> {
  try {
    await db.insert(collectionLogs).values({
      id: `log-${crypto.randomUUID()}`,
      sourceName: entry.sourceName,
      jobType: entry.jobType,
      status: entry.status,
      rowsInserted: entry.rowsInserted,
      executionMs: Math.max(0, Math.round(entry.executionMs)),
      errorLog: entry.errorLog ?? null,
      executedAtUtc: Math.floor(Date.now() / 1000),
    });
  } catch (error) {
    console.warn(
      `[Worker] Gagal menulis collection_logs (${entry.sourceName}): ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

function writeHeartbeat(): void {
  try {
    fs.writeFileSync(HEARTBEAT_PATH, String(Date.now()));
  } catch (error) {
    console.warn(
      `[Worker] Gagal menulis heartbeat: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

async function syncOpenTrades(): Promise<{ synced: boolean }> {
  const listRes = await fetch(`${API_INTERNAL_URL}/api/v1/agent/trades?limit=20`, {
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  if (!listRes || !listRes.ok) return { synced: false };
  const listJson = (await listRes.json().catch(() => null)) as {
    configured?: boolean;
    trades?: Array<{ status?: string }>;
  } | null;
  if (!listJson?.configured || !Array.isArray(listJson.trades)) {
    return { synced: false };
  }
  const hasOpen = listJson.trades.some((t) => t.status === "open");
  if (!hasOpen) return { synced: false };

  const syncRes = await fetch(`${API_INTERNAL_URL}/api/v1/agent/trades/sync`, {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
  });
  if (!syncRes.ok) {
    throw new Error(`HTTP ${syncRes.status}`);
  }
  console.log("[Worker] Auto-synced open Deriv Demo positions with DB.");
  return { synced: true };
}

let purgedUnalignedCandlesOnce = false;
let repairedRecentHistoryOnce = false;

async function syncDerivCandles(): Promise<{ filled: number; skipped: boolean }> {
  if (!DERIV_APP_ID) {
    console.warn("[Worker] DERIV_APP_ID kosong — candle Deriv dilewati.");
    return { filled: 0, skipped: true };
  }

  let purgedCount = 0;
  if (!purgedUnalignedCandlesOnce) {
    purgedUnalignedCandlesOnce = true;
    try {
      purgedCount = await purgeUnalignedCandlesFromDb("XAUUSD");
      console.log(`[Worker] Bersihkan ${purgedCount} baris candle unaligned dari price_candles.`);
    } catch (err) {
      purgedUnalignedCandlesOnce = false;
      console.warn(
        `[Worker] Gagal membersihkan candle unaligned: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  const shouldRepairWindow = !repairedRecentHistoryOnce || purgedCount > 0;
  const deriv = new DerivClient({ appId: DERIV_APP_ID, symbol: DERIV_SYMBOL });
  try {
    const results = await healAllCandleGaps(deriv, DERIV_SYMBOL, {
      repairRecentCount: shouldRepairWindow ? 1000 : 3,
    });
    if (shouldRepairWindow && results.length > 0) {
      repairedRecentHistoryOnce = true;
    }
    const filled = results.reduce((sum, r) => sum + (r.filled ?? 0), 0);
    return { filled, skipped: false };
  } finally {
    deriv.close();
  }
}

async function persistEventStudy(
  report: EventStudyReport
): Promise<{ releases: number; reactions: number }> {
  const studied = report.releaseResults.filter((r) => !r.isFuture);
  const first = studied.find((r) => r.release.actual !== null && r.surprise !== null);
  if (!first || first.release.actual === null || first.surprise === null) {
    return { releases: 0, reactions: 0 };
  }
  const stdDev = first.release.historicalStdDev;
  if (stdDev == null || stdDev <= 0) return { releases: 0, reactions: 0 };

  const nowSec = Math.floor(Date.now() / 1000);
  const eventTypeId = `evt-${report.eventCode}`;
  await db
    .insert(eventTypes)
    .values({
      id: eventTypeId,
      code: report.eventCode,
      name: first.release.eventName,
      country: "USD",
      impact: "HIGH",
      historicalStdDev: stdDev,
      createdAt: nowSec,
    })
    .onConflictDoUpdate({
      target: eventTypes.id,
      set: { name: first.release.eventName, historicalStdDev: stdDev },
    });

  let releases = 0;
  let reactions = 0;
  for (const r of studied) {
    if (r.release.actual === null || r.surprise === null) continue;
    await db
      .insert(economicReleases)
      .values({
        id: r.releaseId,
        eventTypeId,
        releaseDateUtc: r.release.dateUtc,
        actual: r.release.actual,
        forecast: r.release.forecast,
        previous: r.release.previous,
        surpriseVal: r.surprise.surpriseVal,
        zScore: r.surprise.zScore,
      })
      .onConflictDoNothing();
    releases++;
    if (r.reactions.length > 0) {
      const rows = r.reactions.map((x) => ({
        id: x.id,
        releaseId: x.releaseId,
        windowMinutes: x.windowMinutes,
        basePrice: x.basePrice,
        endPrice: x.endPrice,
        deltaPips: x.deltaPips,
        maxSpikePips: x.maxSpikePips,
        maxDrawdownPips: x.maxDrawdownPips,
        isRetraced: x.isRetraced,
        retraceMinutes: x.retraceMinutes,
      }));
      await db
        .insert(eventReactions)
        .values(rows)
        .onConflictDoUpdate({
          target: eventReactions.id,
          set: {
            basePrice: sql`EXCLUDED.base_price`,
            endPrice: sql`EXCLUDED.end_price`,
            deltaPips: sql`EXCLUDED.delta_pips`,
            maxSpikePips: sql`EXCLUDED.max_spike_pips`,
            maxDrawdownPips: sql`EXCLUDED.max_drawdown_pips`,
            isRetraced: sql`EXCLUDED.is_retraced`,
            retraceMinutes: sql`EXCLUDED.retrace_minutes`,
          },
        });
      reactions += rows.length;
    }
  }
  return { releases, reactions };
}

const STATELESS_DB_ONLY = process.env.WORKER_STATELESS_DB_ONLY === "true";

const orchestrator = createWorkerOrchestrator({
  syncDerivCandles,
  fetchEconomicCalendar: () => client.fetchEconomicCalendar(),
  fetchLatestCOTReport: () => client.fetchLatestCOTReport(),
  refreshCalendarOnService: async () => {
    const res = await sentimentPeer.refreshCalendar({
      forceRefresh: true,
      stateless: STATELESS_DB_ONLY,
      timeoutMs: STATELESS_DB_ONLY ? 90_000 : 30_000,
    });
    return res.ok;
  },
  syncSentimentPipeline: () =>
    runSentimentSyncAndWait(sentimentPeer, {
      stateless: STATELESS_DB_ONLY,
      pollIntervalMs: SYNC_POLL_INTERVAL_MS,
      timeoutMs: SYNC_TIMEOUT_MS,
    }),
  ingestNewsCorpus,
  triggerAgentAutoBriefing,
  fetchStudyCandlesUpTo: async (endUtc, limit) => {
    const win = await getCandles("15m", limit, endUtc, { db: workerCandleDbPort });
    return win.data.map((c) => ({
      symbol: c.symbol,
      timeframe: c.timeframe as Timeframe,
      timestampUtc: c.timestampUtc,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: c.volume,
      isSimulated: String(c.source) === "simulated",
    }));
  },
  persistEventStudy,
  logCollectionRun,
  writeHeartbeat,
  syncOpenTrades,
  statelessDbOnly: STATELESS_DB_ONLY,
});

let isJobRunning = false;
let isCandleTailRunning = false;

async function scheduleTailCandleSync() {
  if (!isJobRunning && !isCandleTailRunning) {
    isCandleTailRunning = true;
    try {
      await orchestrator.runTailCycle();
    } finally {
      isCandleTailRunning = false;
    }
  }
  setTimeout(scheduleTailCandleSync, 60_000);
}

async function scheduleNextJob() {
  if (isJobRunning) {
    console.warn("[Worker] Ingestion job already running, skipping overlapping execution.");
    return;
  }
  isJobRunning = true;
  try {
    await orchestrator.runFullCycle();
  } finally {
    isJobRunning = false;
    const intervalSec = process.env.NODE_ENV === "production" ? 15 * 60 : 5 * 60;
    setTimeout(scheduleNextJob, intervalSec * 1000);
  }
}

void scheduleNextJob();
setTimeout(scheduleTailCandleSync, 60_000);
