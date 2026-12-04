import { describe, expect, it } from "vitest";
import type { Time } from "lightweight-charts";
import { buildChartMarkers, findNearestCandleTime } from "../src/lib/chart-markers";

const makeCandles = (startSec: number, count: number, stepSec = 3600) =>
  Array.from({ length: count }, (_, i) => ({
    time: (startSec + i * stepSec) as Time,
  }));

describe("findNearestCandleTime", () => {
  it("memilih candle terdekat termasuk ujung awal/akhir", () => {
    const candles = makeCandles(1000, 3, 100);
    expect(findNearestCandleTime([], 1050)).toBeNull();
    expect(findNearestCandleTime(candles, 900)).toBe(1000);
    expect(findNearestCandleTime(candles, 1040)).toBe(1000);
    expect(findNearestCandleTime(candles, 1080)).toBe(1100);
    expect(findNearestCandleTime(candles, 1500)).toBe(1200);
  });
});

describe("buildChartMarkers", () => {
  const base = 1_764_806_400;
  const candles = makeCandles(base, 5, 3600);

  it("hanya menampilkan marker rilis makro (CPI/NFP/FOMC/PCE) di belowBar sesuai jam rilis", () => {
    const res = buildChartMarkers(
      candles,
      [
        { dateUtc: base + 3 * 3600 + 1800, eventCode: "CPI" }, // 3.5h -> ke candle +3h atau +4h
        { dateUtc: base + 1 * 3600, eventCode: "FOMC" },
        { dateUtc: base + 10 * 3600, eventCode: "NFP" }, // di luar jendela candle -> diabaikan
      ],
      3600
    );

    expect(res.calendarCount).toBe(2);
    expect(res.markers).toHaveLength(2);
    expect(res.markers[0]).toMatchObject({
      time: base + 3600,
      position: "belowBar",
      shape: "circle",
      color: "#FFD000",
      text: "III FOMC",
    });
    expect(res.markers[1]).toMatchObject({
      position: "belowBar",
      shape: "circle",
      color: "#F23645",
      text: "III CPI",
    });
  });

  it("mengabaikan event dengan dateUtc tidak valid", () => {
    const res = buildChartMarkers(candles, [{ eventCode: "CPI" }], 3600);
    expect(res.markers).toEqual([]);
    expect(res.calendarCount).toBe(0);
  });
});
