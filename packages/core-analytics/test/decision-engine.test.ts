import { describe, expect, it } from "vitest";
import type { OHLCV } from "@repo/types";
import { evaluateExpectedValueDecision } from "../src/decision-engine.js";

function makeTrendCandles(count: number, startPrice: number, stepPerBar: number, tf: "15m" | "1h" = "1h"): OHLCV[] {
  const baseTs = 1_796_300_000;
  const tfSec = tf === "15m" ? 900 : 3600;
  return Array.from({ length: count }, (_, i) => {
    const open = startPrice + i * stepPerBar;
    const close = open + stepPerBar * 0.9;
    const high = Math.max(open, close) + 3.5;
    const low = Math.min(open, close) - 3.0;
    return {
      symbol: "XAUUSD",
      timeframe: tf,
      timestampUtc: baseTs + i * tfSec,
      open,
      high,
      low,
      close,
      volume: 0,
    };
  });
}

describe("evaluateExpectedValueDecision", () => {
  it("menghasilkan setup BULLISH ber-EV positif saat semua pilar selaras naik", () => {
    const c1h = makeTrendCandles(30, 3600, 3.0, "1h");
    const c15m = makeTrendCandles(30, 3660, 1.0, "15m");
    const lastClose = c15m[c15m.length - 1]!.close;

    const report = evaluateExpectedValueDecision({
      candles1h: c1h,
      candles15m: c15m,
      livePrice: lastClose,
      newsSummary: { avgSentimentScore: 0.35, articleCount: 5, relevantCount: 4 },
      calendarSummary: {
        hoursToNextHighImpact: 12,
        eventStudyMeanPips: 35,
        eventStudyConsistencyPct: 75,
        upcomingForecast: {
          eventCode: "cpi",
          eventName: "CPI m/m & y/y",
          releaseTimestampUtc: "2026-12-10T13:30:00Z",
          expectedXauBias: "BULLISH",
          expectedMedianPips: 40,
          predictedRangePips: 120,
          probDirectionPct: 68,
          edgeStatus: "strong",
          directionAlignment: "ALIGNED",
          predictedSummary: "0.28% vs prev 0.35%",
        },
      },
      cotReport: { nonCommercialLong: 210000, nonCommercialShort: 45000, netPosition: 165000, changeNet: 12000 },
    });

    expect(report.status).toBe("ok");
    expect(report.bias).toBe("BULLISH");
    expect(report.components.some((c) => c.name === "ml_4h")).toBe(false);
    expect(report.components.some((c) => c.name === "event_forecast_dl")).toBe(true);
    expect(report.entryPrice).toBeCloseTo(lastClose, 2);
    expect(report.stopLoss).not.toBeNull();
    expect(report.takeProfit).not.toBeNull();
    expect(report.stopLoss!).toBeLessThan(report.entryPrice!);
    expect(report.takeProfit!).toBeGreaterThan(report.entryPrice!);
    expect(report.expectedValueR!).toBeGreaterThan(0.15);
    expect(report.riskReward!).toBeGreaterThanOrEqual(1.5);
  });

  it("menahan entry (WAIT) jika rilis High-Impact <= 2 jam ke depan", () => {
    const c1h = makeTrendCandles(30, 3600, 3.0, "1h");
    const c15m = makeTrendCandles(30, 3660, 1.0, "15m");

    const report = evaluateExpectedValueDecision({
      candles1h: c1h,
      candles15m: c15m,
      mlPrediction: { status: "ok", predicted_return_pct: 0.5, threshold_pct: 0.18 },
      calendarSummary: { hoursToNextHighImpact: 1.2, nextEventCode: "NFP" },
    });

    expect(report.status).toBe("ok");
    expect(report.bias).toBe("WAIT");
    expect(report.stopLoss).toBeNull();
    expect(report.takeProfit).toBeNull();
    expect(report.eventRiskWarning).toContain("NFP");
  });

  it("mengembalikan status unavailable bila candle tidak mencukupi untuk ATR14", () => {
    const shortCandles = makeTrendCandles(5, 3600, 1.0, "1h");
    const report = evaluateExpectedValueDecision({
      candles1h: shortCandles,
      candles15m: [],
    });

    expect(report.status).toBe("unavailable");
    expect(report.bias).toBe("WAIT");
  });

  it("menghasilkan setup BEARISH saat sinyal komposit turun kuat", () => {
    const c1h = makeTrendCandles(30, 3720, -3.5, "1h");
    const c15m = makeTrendCandles(30, 3650, -1.2, "15m");
    const lastClose = c15m[c15m.length - 1]!.close;

    const report = evaluateExpectedValueDecision({
      candles1h: c1h,
      candles15m: c15m,
      livePrice: lastClose,
      newsSummary: { avgSentimentScore: -0.4, articleCount: 4, relevantCount: 4 },
      calendarSummary: {
        hoursToNextHighImpact: 12,
        eventStudyMeanPips: -28,
        eventStudyConsistencyPct: 72,
        upcomingForecast: {
          eventCode: "nfp",
          eventName: "Non-Farm Payrolls",
          releaseTimestampUtc: "2027-01-08T13:30:00Z",
          expectedXauBias: "BEARISH",
          expectedMedianPips: -42,
          predictedRangePips: 140,
          probDirectionPct: 65,
          edgeStatus: "strong",
          directionAlignment: "ALIGNED",
          predictedSummary: "215K vs prev 160K",
        },
      },
      cotReport: { nonCommercialLong: 60000, nonCommercialShort: 160000, netPosition: -100000, changeNet: -15000 },
    });

    expect(report.status).toBe("ok");
    expect(report.bias).toBe("BEARISH");
    expect(report.stopLoss!).toBeGreaterThan(report.entryPrice!);
    expect(report.takeProfit!).toBeLessThan(report.entryPrice!);
  });

  it("memasukkan upcomingForecast ke pilar event_forecast_dl dan memoderasi edge lemah serta divergen priced-in", () => {
    const c1h = makeTrendCandles(30, 3600, 1.0, "1h");
    const c15m = makeTrendCandles(30, 3620, 0.3, "15m");

    const strongReport = evaluateExpectedValueDecision({
      candles1h: c1h,
      candles15m: c15m,
      calendarSummary: {
        hoursToNextHighImpact: 48,
        nextEventCode: "CPI",
        upcomingForecast: {
          eventCode: "cpi",
          eventName: "CPI m/m & y/y",
          releaseTimestampUtc: "2026-12-15T13:30:00Z",
          expectedXauBias: "BULLISH",
          expectedMedianPips: 32,
          probDirectionPct: 68,
          edgeStatus: "strong",
          directionAlignment: "ALIGNED",
          predictedSummary: "0.09% vs prev 0.35%",
        },
      },
    });

    const divergentReport = evaluateExpectedValueDecision({
      candles1h: c1h,
      candles15m: c15m,
      calendarSummary: {
        hoursToNextHighImpact: 48,
        nextEventCode: "FOMC",
        upcomingForecast: {
          eventCode: "fomc",
          eventName: "FOMC Rate Decision",
          releaseTimestampUtc: "2026-12-10T19:00:00Z",
          expectedXauBias: "BULLISH",
          expectedMedianPips: 32,
          probDirectionPct: 48,
          edgeStatus: "strong",
          directionAlignment: "DIVERGENT_PRICED_IN",
          predictedSummary: "HIKE (P50=+10.2 bps)",
        },
      },
    });

    const weakReport = evaluateExpectedValueDecision({
      candles1h: c1h,
      candles15m: c15m,
      calendarSummary: {
        hoursToNextHighImpact: 48,
        nextEventCode: "CPI",
        upcomingForecast: {
          eventCode: "cpi",
          eventName: "CPI m/m & y/y",
          releaseTimestampUtc: "2026-12-15T13:30:00Z",
          expectedXauBias: "BULLISH",
          expectedMedianPips: 32,
          probDirectionPct: 68,
          edgeStatus: "baseline_only",
          directionAlignment: "ALIGNED",
          predictedSummary: "0.09% vs prev 0.35%",
        },
      },
    });

    const strongDl = strongReport.components.find((c) => c.name === "event_forecast_dl")!;
    const divDl = divergentReport.components.find((c) => c.name === "event_forecast_dl")!;
    const weakDl = weakReport.components.find((c) => c.name === "event_forecast_dl")!;
    expect(strongDl.available).toBe(true);
    expect(strongDl.summary).toContain("Proyeksi CPI");
    expect(strongDl.score).toBeGreaterThan(divDl.score);
    expect(divDl.summary).toContain("divergen priced-in");
    expect(strongDl.score).toBeGreaterThan(weakDl.score);
  });

  it("menahan sinyal (WAIT) saat market sideways/choppy meski harga sedikit di atas MA20 dan COT struktural long", () => {
    const baseTs = 1_796_630_000;
    const makeSidewaysCandles = (count: number, tf: "15m" | "1h"): OHLCV[] => {
      const tfSec = tf === "15m" ? 900 : 3600;
      const pattern = [3778, 3786, 3774, 3783, 3776, 3788, 3779, 3785];
      return Array.from({ length: count }, (_, i) => {
        const close = i === count - 1 ? 3785.4 : pattern[i % pattern.length]!;
        const open = pattern[(i + 1) % pattern.length]!;
        return {
          symbol: "XAUUSD",
          timeframe: tf,
          timestampUtc: baseTs + i * tfSec,
          open,
          high: Math.max(open, close) + 4,
          low: Math.min(open, close) - 4,
          close,
          volume: 0,
        };
      });
    };

    const report = evaluateExpectedValueDecision({
      candles1h: makeSidewaysCandles(30, "1h"),
      candles15m: makeSidewaysCandles(30, "15m"),
      livePrice: 3785.43,
      newsSummary: { avgSentimentScore: -0.01, articleCount: 20, relevantCount: 2 },
      calendarSummary: {
        hoursToNextHighImpact: 48,
        nextEventCode: "FOMC",
        recentSurpriseZ: -1.06,
        upcomingForecast: {
          eventCode: "fomc",
          eventName: "FOMC Rate Decision",
          releaseTimestampUtc: "2026-12-10T19:00:00Z",
          expectedXauBias: "NEUTRAL",
          expectedMedianPips: 11.3,
          predictedRangePips: 160,
          probDirectionPct: 50,
          edgeStatus: "strong",
          directionAlignment: "DIVERGENT_PRICED_IN",
          predictedSummary: "HIKE (P50=13.7 bps)",
        },
      },
      cotReport: {
        nonCommercialLong: 190000,
        nonCommercialShort: 38762,
        netPosition: 151238,
        changeNet: -6111,
      },
    });

    expect(report.status).toBe("ok");
    expect(report.bias).toBe("WAIT");
    expect(report.stopLoss).toBeNull();
    expect(report.takeProfit).toBeNull();
    expect(report.invalidationNote.toLowerCase()).toContain("sideways");
  });
});
