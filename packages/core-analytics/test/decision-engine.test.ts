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
      mlPrediction: {
        status: "ok",
        predicted_return_pct: 0.42,
        threshold_pct: 0.19,
        hit_ratio_sig: 0.56,
        sentiment_adds_value: true,
      },
      newsSummary: { avgSentimentScore: 0.35, articleCount: 5, relevantCount: 4 },
      calendarSummary: { hoursToNextHighImpact: 12, eventStudyMeanPips: 35, eventStudyConsistencyPct: 75 },
      cotReport: { nonCommercialLong: 210000, nonCommercialShort: 45000, netPosition: 165000, changeNet: 12000 },
    });

    expect(report.status).toBe("ok");
    expect(report.bias).toBe("BULLISH");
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
      mlPrediction: {
        status: "ok",
        predicted_return_pct: -0.45,
        threshold_pct: 0.19,
        hit_ratio_sig: 0.55,
      },
      newsSummary: { avgSentimentScore: -0.4, articleCount: 4, relevantCount: 4 },
      cotReport: { nonCommercialLong: 60000, nonCommercialShort: 160000, netPosition: -100000, changeNet: -15000 },
    });

    expect(report.status).toBe("ok");
    expect(report.bias).toBe("BEARISH");
    expect(report.stopLoss!).toBeGreaterThan(report.entryPrice!);
    expect(report.takeProfit!).toBeLessThan(report.entryPrice!);
  });

  it("memasukkan upcomingForecast proaktif ke pilar macro_event dan mendamp edge lemah", () => {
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
          predictedSummary: "0.09% vs prev 0.35%",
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
          predictedSummary: "0.09% vs prev 0.35%",
        },
      },
    });

    const strongMacro = strongReport.components.find((c) => c.name === "macro_event")!;
    const weakMacro = weakReport.components.find((c) => c.name === "macro_event")!;
    expect(strongMacro.available).toBe(true);
    expect(strongMacro.summary).toContain("Proyeksi CPI");
    expect(strongMacro.score).toBeGreaterThan(weakMacro.score);
  });
});
