/**
 * Tes route /api/market/candles DI INTERFACE HTTP (GET) — adapter tipis di
 * atas candle-repository. Kontrak: satu kosakata provenance, shape response
 * web lama dipertahankan, fallback CSV lokal (bukan proxy apps/api).
 */
import { describe, it, expect } from "vitest";
import { GET } from "../src/app/api/market/candles/route";

describe("GET /api/market/candles", () => {
  it("tf=1h&limit=50: 200, source 'csv-historical' (satu kosakata, bukan 'real')", async () => {
    const res = await GET(new Request("http://localhost:3000/api/market/candles?tf=1h&limit=50"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.source).toBe("csv-historical");
    expect(body.count).toBe(50);
    expect(body.symbol).toBe("XAUUSD");
    expect(body.timeframe).toBe("1h");
    expect(body.data).toHaveLength(50);
    // Baris candle tetap bentuk web: timestampUtc + OHLCV.
    expect(Object.keys(body.data[0]).sort()).toEqual(
      ["close", "high", "low", "open", "timestampUtc", "volume"].sort()
    );
  });

  it("window lama (to) tetap terlayani dari CSV lokal dengan kosakata baru", async () => {
    const res = await GET(
      new Request("http://localhost:3000/api/market/candles?tf=15m&limit=50&to=1735689600")
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.source).toBe("csv-historical");
    expect(body.count).toBe(50);
    // Urutan naik (terlama dulu) dan semua bar mendahului `to`.
    const ts = body.data.map((c: { timestampUtc: number }) => c.timestampUtc);
    expect([...ts].sort((a: number, b: number) => a - b)).toEqual(ts);
    expect(ts[ts.length - 1]).toBeLessThan(1735689600);
  });
});