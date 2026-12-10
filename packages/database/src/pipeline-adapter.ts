/**
 * Canonical Drizzle read adapters untuk data live & pipeline di PostgreSQL:
 * - Kalender ekonomi (`economic_releases` JOIN `event_types`)
 * - Histori & proyeksi Event Forecaster (`event_forecast_runs` + `model_evaluations`)
 * - Seri makro harian (`macro_daily_observations`)
 * - Log eksekusi pipeline (`pipeline_runs`)
 *
 * Mempertahankan pola retry 1x untuk idle disconnect TiDB Cloud PG seperti
 * `candle-adapter.ts`.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { and, desc, eq, inArray, asc, type SQL } from "drizzle-orm";
import { db } from "./index.js";
import {
  economicReleases,
  eventTypes,
  eventForecastRuns,
  macroDailyObservations,
  modelEvaluations,
  pipelineRuns,
} from "./schema.js";

const RETRY_DELAY_MS = 150;

function clampPositiveInt(value: number | undefined, fallback: number, max: number): number {
  const candidate = value ?? fallback;
  if (!Number.isFinite(candidate)) return fallback;
  return Math.min(max, Math.max(1, Math.trunc(candidate)));
}

async function withDbRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch {
    await sleep(RETRY_DELAY_MS);
    return await fn();
  }
}

export interface DbEconomicCalendarRow {
  eventCode: string;
  eventName: string;
  dateUtc: number;
  actual: number | null;
  forecast: number | null;
  previous: number | null;
  impact: "HIGH" | "MEDIUM" | "LOW";
  currency?: string;
  historicalStdDev?: number | null;
  source?: string | null;
  forecastSource?: string | null;
  surpriseMethod?: string | null;
  isSimulated?: boolean;
}

export async function queryEconomicCalendarFromDb(
  limit?: number
): Promise<DbEconomicCalendarRow[]> {
  const rows = await withDbRetry(async () => {
    const baseQuery = db
      .select({
        eventCode: eventTypes.code,
        eventTypeName: eventTypes.name,
        eventTypeImpact: eventTypes.impact,
        eventTypeCurrency: eventTypes.country,
        eventTypeStdDev: eventTypes.historicalStdDev,
        dateUtc: economicReleases.releaseDateUtc,
        actual: economicReleases.actual,
        forecast: economicReleases.forecast,
        previous: economicReleases.previous,
        eventName: economicReleases.eventName,
        currency: economicReleases.currency,
        impact: economicReleases.impact,
        historicalStdDev: economicReleases.historicalStdDev,
        source: economicReleases.source,
        forecastSource: economicReleases.forecastSource,
        surpriseMethod: economicReleases.surpriseMethod,
        isSimulated: economicReleases.isSimulated,
      })
      .from(economicReleases)
      .innerJoin(eventTypes, eq(economicReleases.eventTypeId, eventTypes.id));

    if (limit !== undefined && limit > 0) {
      const descRows = await baseQuery
        .orderBy(desc(economicReleases.releaseDateUtc))
        .limit(limit);
      descRows.reverse();
      return descRows;
    }

    return await baseQuery.orderBy(asc(economicReleases.releaseDateUtc));
  });

  return rows.map((row) => {
    const rawImpact = (row.impact || row.eventTypeImpact || "HIGH").toUpperCase();
    const impact: "HIGH" | "MEDIUM" | "LOW" =
      rawImpact === "LOW" || rawImpact === "MEDIUM" ? rawImpact : "HIGH";
    return {
      eventCode: row.eventCode,
      eventName: row.eventName || row.eventTypeName,
      dateUtc: row.dateUtc,
      actual: row.actual ?? null,
      forecast: row.forecast ?? null,
      previous: row.previous ?? null,
      impact,
      currency: row.currency || row.eventTypeCurrency || "USD",
      historicalStdDev: row.historicalStdDev ?? row.eventTypeStdDev ?? null,
      source: row.source ?? null,
      forecastSource: row.forecastSource ?? null,
      surpriseMethod: row.surpriseMethod ?? null,
      isSimulated: Boolean(row.isSimulated),
    };
  });
}

export interface DbEventForecastPayload {
  status: "ok";
  model_engine: string;
  inference_mode: string;
  generated_at_utc: string;
  next_primary_event: Record<string, unknown> | null;
  forecasts: Array<Record<string, unknown>>;
  scoreboard: Record<string, unknown> | null;
  source: "postgres";
}

export async function queryLatestEventForecastsFromDb(): Promise<DbEventForecastPayload | null> {
  const recentRuns = await withDbRetry(() =>
    db
      .select()
      .from(eventForecastRuns)
      .orderBy(desc(eventForecastRuns.generatedAt))
      .limit(40)
  );

  if (recentRuns.length === 0) return null;

  // `recentRuns` sudah terurut `generatedAt DESC`, sehingga kemunculan pertama
  // per `eventCode` otomatis mewakili batch inferensi terbaru per event.
  const latestByCode = new Map<string, (typeof recentRuns)[number]>();
  for (const row of recentRuns) {
    const code = row.eventCode.toLowerCase();
    if (!latestByCode.has(code)) {
      latestByCode.set(code, row);
    }
  }

  const ordered = Array.from(latestByCode.values()).sort(
    (a, b) => a.releaseTimestampUtc.getTime() - b.releaseTimestampUtc.getTime()
  );
  const forecasts = ordered.map((r) => r.payloadJson);
  const newest = ordered.reduce((acc, cur) =>
    cur.generatedAt.getTime() > acc.generatedAt.getTime() ? cur : acc
  );

  const evalRows = await withDbRetry(() =>
    db
      .select()
      .from(modelEvaluations)
      .where(eq(modelEvaluations.evalType, "event_scoreboard"))
      .orderBy(desc(modelEvaluations.generatedAt))
      .limit(1)
  );

  return {
    status: "ok",
    model_engine: newest.modelEngine,
    inference_mode: newest.inferenceMode,
    generated_at_utc: newest.generatedAt.toISOString(),
    next_primary_event: forecasts[0] ?? null,
    forecasts,
    scoreboard: evalRows[0]?.payloadJson ?? null,
    source: "postgres",
  };
}

export async function queryEventForecastHistoryFromDb(
  options: {
    eventCode?: string;
    releaseDate?: string;
    limit?: number;
  } = {}
) {
  const safeLimit = clampPositiveInt(options.limit, 50, 200);
  const conditions: SQL[] = [];
  if (options.eventCode && options.eventCode.trim() && options.eventCode !== "all") {
    conditions.push(eq(eventForecastRuns.eventCode, options.eventCode.trim().toLowerCase()));
  }
  if (options.releaseDate && options.releaseDate.trim()) {
    conditions.push(eq(eventForecastRuns.releaseDate, options.releaseDate.trim()));
  }

  return withDbRetry(() =>
    db
      .select()
      .from(eventForecastRuns)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(eventForecastRuns.generatedAt))
      .limit(safeLimit)
  );
}

export async function queryMacroDailyFromDb(
  options: {
    seriesCodes?: string[];
    limitDays?: number;
  } = {}
) {
  const safeDays = clampPositiveInt(options.limitDays, 365, 5000);
  const codes = options.seriesCodes?.filter((c) => c.trim().length > 0);
  const seriesCount = codes && codes.length > 0 ? codes.length : 7;

  return withDbRetry(() =>
    db
      .select()
      .from(macroDailyObservations)
      .where(
        codes && codes.length > 0
          ? inArray(macroDailyObservations.seriesCode, codes)
          : undefined
      )
      .orderBy(desc(macroDailyObservations.obsDate))
      .limit(safeDays * seriesCount)
  );
}

export async function queryPipelineRunsFromDb(limit: number = 20) {
  const safeLimit = clampPositiveInt(limit, 20, 100);
  return withDbRetry(() =>
    db
      .select()
      .from(pipelineRuns)
      .orderBy(desc(pipelineRuns.startedAt))
      .limit(safeLimit)
  );
}

export async function queryLatestModelEvaluationFromDb(
  evalType: string
): Promise<Record<string, unknown> | null> {
  const cleanType = evalType.trim();
  if (!cleanType) return null;
  const rows = await withDbRetry(() =>
    db
      .select()
      .from(modelEvaluations)
      .where(eq(modelEvaluations.evalType, cleanType))
      .orderBy(desc(modelEvaluations.generatedAt))
      .limit(1)
  );
  return rows[0]?.payloadJson ?? null;
}
