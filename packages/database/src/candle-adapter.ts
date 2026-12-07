/**
 * Canonical Drizzle read/write adapter untuk tabel `price_candles`.
 *
 * Memusatkan seluruh invarian akses DB di satu tempat:
 * - Reader: filter `symbol`, optional `toTimestampSec` inklusif, retry 1x pada
 *   gateway TiDB CONNECTION_CLOSED, urutan naik (oldest first).
 * - Writer: id kanonik `${symbol}_${timeframe}_${timestampUtc}`, batch <= 500,
 *   retry backoff 4x pada transient error, serta guard provenance (hanya baris
 *   `deriv-cfd` yang boleh melakukan `refresh` menimpa baris lama).
 */
import type { Timeframe } from "@repo/types";
import { and, desc, eq, lte, sql } from "drizzle-orm";
import { db } from "./index.js";
import { priceCandles } from "./schema.js";

export type DrizzleCandleProvenance = "deriv-cfd" | "csv-historical";
export type DrizzleCandleConflictPolicy = "refresh" | "skip-existing";

export interface DrizzleCandleRow {
  symbol: string;
  timeframe: string;
  timestampUtc: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  source: DrizzleCandleProvenance;
}

export interface DrizzleWriteCandleRow {
  symbol: string;
  timeframe: string;
  timestampUtc: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  source: string;
}

const BATCH_SIZE = 500;
const WRITE_MAX_ATTEMPTS = 4;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function createDrizzleCandleReader(symbol = "XAUUSD") {
  return {
    async queryCandles(
      timeframe: Timeframe,
      limit: number,
      toTimestampSec?: number
    ): Promise<DrizzleCandleRow[]> {
      const conditions = [
        eq(priceCandles.symbol, symbol),
        eq(priceCandles.timeframe, timeframe),
      ];
      if (toTimestampSec !== undefined && Number.isFinite(toTimestampSec)) {
        conditions.push(lte(priceCandles.timestampUtc, toTimestampSec));
      }

      const runQuery = () =>
        db
          .select()
          .from(priceCandles)
          .where(and(...conditions))
          .orderBy(desc(priceCandles.timestampUtc))
          .limit(limit);

      let rows;
      try {
        rows = await runQuery();
      } catch {
        // Gateway TiDB Cloud kadang menutup koneksi idle; retry sekali agar tidak jatuh palsu ke CSV.
        await sleep(150);
        rows = await runQuery();
      }
      rows.reverse();
      return rows.map((row) => ({
        ...row,
        source: (row.source === "deriv-cfd" ? "deriv-cfd" : "csv-historical") as DrizzleCandleProvenance,
      }));
    },
  };
}

async function insertBatchWithRetry(
  batch: Array<DrizzleWriteCandleRow & { id: string }>,
  policy: DrizzleCandleConflictPolicy
): Promise<void> {
  if (batch.length === 0) return;
  for (let attempt = 1; ; attempt++) {
    try {
      if (policy === "refresh") {
        await db
          .insert(priceCandles)
          .values(batch)
          .onConflictDoUpdate({
            target: priceCandles.id,
            set: {
              open: sql`EXCLUDED.open`,
              high: sql`EXCLUDED.high`,
              low: sql`EXCLUDED.low`,
              close: sql`EXCLUDED.close`,
              volume: sql`EXCLUDED.volume`,
              source: sql`EXCLUDED.source`,
            },
          });
      } else {
        await db.insert(priceCandles).values(batch).onConflictDoNothing();
      }
      break;
    } catch (err) {
      if (attempt >= WRITE_MAX_ATTEMPTS) throw err;
      await sleep(500 * attempt);
    }
  }
}

export async function upsertDrizzlePriceCandles(
  rows: DrizzleWriteCandleRow[],
  policy: DrizzleCandleConflictPolicy = "skip-existing"
): Promise<number> {
  if (rows.length === 0) return 0;
  const withId = rows.map((r) => ({
    ...r,
    id: `${r.symbol}_${r.timeframe}_${r.timestampUtc}`,
  }));
  // Guard provenance: hanya `deriv-cfd` yang boleh refresh; selain itu selalu skip-existing.
  const refreshRows =
    policy === "refresh" ? withId.filter((r) => r.source === "deriv-cfd") : [];
  const skipRows =
    policy === "refresh" ? withId.filter((r) => r.source !== "deriv-cfd") : withId;

  for (let i = 0; i < refreshRows.length; i += BATCH_SIZE) {
    await insertBatchWithRetry(refreshRows.slice(i, i + BATCH_SIZE), "refresh");
  }
  for (let i = 0; i < skipRows.length; i += BATCH_SIZE) {
    await insertBatchWithRetry(skipRows.slice(i, i + BATCH_SIZE), "skip-existing");
  }
  return rows.length;
}
