/**
 * Tes candle-cache DI INTERFACE (`getCandles`) — seam yang sama dengan route
 * /api/market/candles. Kontrak: adapter tipis di atas engine kanonik
 * candle-repository, SATU kosakata provenance ('deriv-cfd'|'csv-historical'|
 * 'simulated'), nilai candle identik dengan engine (bukan parser duplikat).
 *
 * Tanpa mock: engine kanonik dipakai sebagai oracle nilai lewat file CSV asli.
 */
import { describe, it, expect } from "vitest";
import { fetchExpertCandles } from "@repo/financial-clients";
import { getCandles, CANDLE_SERIES_DISCLAIMER } from "../src/lib/candle-cache";

/** Tuple OHLCV+ts untuk perbandingan nilai (urutan = bagian dari kontrak). */
function values(candles: Array<{ timestampUtc: number; open: number; high: number; low: number; close: number; volume: number }>) {
  return candles.map((c) => [c.timestampUtc, c.open, c.high, c.low, c.close, c.volume]);
}

describe("getCandles (adapter candle-repository)", () => {
  it("1h recent: provenance satu kosakata 'csv-historical', bukan 'real'", async () => {
    const result = await getCandles("1h", 50);
    expect(result.source).toBe("csv-historical");
  });

  it("1h recent: nilai candle + count + urutan identik dengan engine kanonik", async () => {
    const result = await getCandles("1h", 50);
    const canonical = await fetchExpertCandles("1h", 50);
    expect(result.count).toBe(canonical.length);
    expect(values(result.data)).toEqual(values(canonical));
  });

  it("4h: agregasi engine kanonik, nilai identik (bukan aggregate duplikat)", async () => {
    const result = await getCandles("4h", 50);
    const canonical = await fetchExpertCandles("4h", 50);
    expect(result.source).toBe("csv-historical");
    expect(values(result.data)).toEqual(values(canonical));
  });

  it("15m window lama (to sebelum CSV intraday): estimasi H1 berlabel 'csv-historical', nilai identik", async () => {
    // 2025-01-01 UTC — mendahului CSV intraday nyata (mulai 2026-10-18),
    // sehingga engine menurunkan bar dari H1 (subdivisi kanonik).
    const to = 1735689600;
    const result = await getCandles("15m", 50, to);
    const canonical = await fetchExpertCandles("15m", 50, to);
    expect(result.source).toBe("csv-historical");
    expect(result.count).toBe(50);
    expect(values(result.data)).toEqual(values(canonical));
  });

  it("15m recent: CSV intraday nyata, nilai identik dengan engine kanonik", async () => {
    const result = await getCandles("15m", 50);
    const canonical = await fetchExpertCandles("15m", 50);
    expect(result.source).toBe("csv-historical");
    expect(values(result.data)).toEqual(values(canonical));
  });

  it("shape response web dipertahankan (symbol/timeframe/count/data/source/estimatedCount/disclaimer)", async () => {
    const result = await getCandles("1h", 10);
    expect(Object.keys(result).sort()).toEqual(
      ["count", "data", "disclaimer", "estimatedCount", "source", "symbol", "timeframe"].sort()
    );
    expect(result.symbol).toBe("XAUUSD");
    expect(result.timeframe).toBe("1h");
    expect(result.disclaimer).toBe(CANDLE_SERIES_DISCLAIMER);
    expect(result.count).toBe(result.data.length);
  });

  it("limit tidak valid -> default 250; limit raksasa -> clamp 5000", async () => {
    const fallback = await getCandles("1h", 0);
    expect(fallback.count).toBe(250);
    const clamped = await getCandles("1h", 999999);
    expect(clamped.count).toBe(5000);
  });
});