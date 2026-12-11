/**
 * Adapter candle untuk kebutuhan event study di domain market/analytics.
 * Memisahkan kepemilikan query 15m prefetched dari agent/tools.ts agar
 * route analytics tidak lagi mengimpor modul layer agent.
 */
import { createDrizzleCandleReader } from "@repo/database";
import { getCandles, type CandleDbPort } from "@repo/financial-clients";
import type { OHLCV, Timeframe } from "@repo/types";

type CandleRow = Awaited<ReturnType<CandleDbPort["queryCandles"]>>[number];

let cached15mRows: { at: number; rows: CandleRow[] } | null = null;
const STUDY_15M_CACHE_TTL_MS = 15_000;

export function createPrefetchedStudyCandleDbPort(): CandleDbPort {
  const basePort = createDrizzleCandleReader("XAUUSD");
  let loadPromise: Promise<CandleRow[]> | null = null;

  const ensureLoaded = async () => {
    if (cached15mRows && Date.now() - cached15mRows.at < STUDY_15M_CACHE_TTL_MS) {
      return cached15mRows.rows;
    }
    if (!loadPromise) {
      loadPromise = basePort
        .queryCandles("15m", 4000, undefined)
        .then((rows) => {
          cached15mRows = { at: Date.now(), rows };
          return rows;
        })
        .catch(() => []);
    }
    return loadPromise;
  };

  return {
    async queryCandles(timeframe: Timeframe, limit: number, toTimestampSec?: number) {
      if (timeframe !== "15m") {
        return basePort.queryCandles(timeframe, limit, toTimestampSec);
      }
      const all = await ensureLoaded();
      if (all.length === 0) return [];
      const minTs = all[0]!.timestampUtc;
      if (toTimestampSec !== undefined && toTimestampSec < minTs) {
        // Rilis lebih lama dari buffer 4000 bar 15m -> query langsung ke DB (15m historis atau 1h fallback).
        const older15m = await basePort.queryCandles("15m", limit, toTimestampSec).catch(() => []);
        if (older15m.length > 0) return older15m;
        return [];
      }
      const filtered =
        toTimestampSec !== undefined
          ? all.filter((r) => r.timestampUtc <= toTimestampSec)
          : all;
      return filtered.slice(-limit);
    },
  };
}

export async function fetchEventStudyCandlesFromDb(
  endUtc: number,
  limit: number,
  candleDb: CandleDbPort = createPrefetchedStudyCandleDbPort()
): Promise<Array<OHLCV & { isSimulated?: boolean }>> {
  const win = await getCandles("15m", limit, endUtc, { db: candleDb });
  return win.data.map((row) => ({
    symbol: row.symbol,
    timeframe: row.timeframe as Timeframe,
    timestampUtc: row.timestampUtc,
    open: row.open,
    high: row.high,
    low: row.low,
    close: row.close,
    volume: row.volume,
    isSimulated: String(row.source) === "simulated",
  }));
}
