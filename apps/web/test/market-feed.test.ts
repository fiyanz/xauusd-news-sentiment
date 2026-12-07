import { describe, expect, it, vi } from "vitest";
import {
  computeAnchoredTargetPrice,
  computeDayChangePct,
  createSseFeedController,
  type LiveTick,
  type SseLike,
} from "../src/lib/market-feed";

describe("market-feed (Candidate #4)", () => {
  it("menghitung anchored target price ke harga live Deriv dan fallback ke harga model", () => {
    const anchored = computeAnchoredTargetPrice(4250, 4200, 0.5, 4221);
    expect(anchored.refPrice).toBe(4250);
    expect(anchored.targetPrice).toBe(4271.25);
    expect(anchored.deltaUsd).toBeCloseTo(21.25, 2);
    expect(anchored.deltaPips).toBeCloseTo(212.5, 1);

    const modelOnly = computeAnchoredTargetPrice(null, 4200, 1.0, null);
    expect(modelOnly.refPrice).toBe(4200);
    expect(modelOnly.targetPrice).toBe(4242);
    expect(modelOnly.deltaPips).toBe(420);
  });

  it("menghitung perubahan intraday UTC dari candle 1h", () => {
    const nowSec = Math.floor(Date.parse("2026-12-07T10:00:00Z") / 1000);
    const dayStart = Math.floor(Date.parse("2026-12-07T00:00:00Z") / 1000);
    const rows = [
      { timestampUtc: dayStart - 3600, open: 4100, close: 4150 },
      { timestampUtc: dayStart, open: 4200, close: 4210 },
      { timestampUtc: dayStart + 3600, open: 4210, close: 4242 },
    ];
    const change = computeDayChangePct(rows, nowSec);
    expect(change?.pct).toBeCloseTo(1.0, 5);
    expect(computeDayChangePct([rows[0]!], nowSec)).toBeNull();
  });

  it("mengelola koneksi SSE tunggal, fallback URL saat error, dan delivery tick", () => {
    vi.useFakeTimers();
    try {
      const openedUrls: string[] = [];
      const sockets: SseLike[] = [];
      const ticks: LiveTick[] = [];
      const statuses: Array<{ connected: boolean; usingFallback: boolean; attempt: number }> = [];

      const controller = createSseFeedController({
        primaryUrl: "/api/market/stream",
        fallbackUrl: "/api/v1/market/xauusd/stream",
        nowMs: () => 1_796_000_000_000,
        createEventSource: (url) => {
          openedUrls.push(url);
          const s: SseLike = {
            onopen: null,
            onmessage: null,
            onerror: null,
            close: vi.fn(),
          };
          sockets.push(s);
          return s;
        },
        onTick: (t) => ticks.push(t),
        onStatusChange: (st) => statuses.push(st),
      });

      controller.start();
      expect(openedUrls).toEqual(["/api/market/stream"]);

      // Simulasikan tick unavailable diabaikan, tick valid diterima
      sockets[0]!.onmessage?.(
        new MessageEvent("message", { data: JSON.stringify({ status: "unavailable" }) })
      );
      sockets[0]!.onmessage?.(
        new MessageEvent("message", {
          data: JSON.stringify({ price: 4251.25, timestampUtc: 1796000001, isSimulated: false }),
        })
      );
      expect(ticks).toHaveLength(1);
      expect(ticks[0]!.price).toBe(4251.25);

      // Error pertama memindahkan ke fallback URL setelah backoff 1000ms
      sockets[0]!.onerror?.(new Event("error"));
      vi.advanceTimersByTime(1000);
      expect(openedUrls).toEqual(["/api/market/stream", "/api/v1/market/xauusd/stream"]);
      expect(statuses.some((s) => s.usingFallback && !s.connected)).toBe(true);

      controller.stop();
      expect(controller.getState().disposed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
