import type { SeriesMarker, Time } from "lightweight-charts";

export interface MarkerCandle {
  time: Time;
}

export interface CalendarMarkerEvent {
  dateUtc?: number;
  eventCode?: string;
}

export interface BuiltChartMarkers {
  markers: SeriesMarker<Time>[];
  calendarCount: number;
}

/**
 * Cari timestamp candle terdekat menggunakan binary search.
 * Asumsi `candles` terurut naik menurut `time`.
 */
export function findNearestCandleTime(candles: MarkerCandle[], targetSec: number): Time | null {
  if (candles.length === 0) return null;
  let lo = 0;
  let hi = candles.length - 1;

  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const midTime = candles[mid]!.time as number;
    if (midTime < targetSec) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  if (lo === 0) return candles[0]!.time;
  const prevTime = candles[lo - 1]!.time as number;
  const currTime = candles[lo]!.time as number;
  return Math.abs(targetSec - prevTime) <= Math.abs(currTime - targetSec)
    ? candles[lo - 1]!.time
    : candles[lo]!.time;
}

/**
 * Bangun marker rilis berita ekonomi berdampak tinggi (CPI, NFP, FOMC, PCE)
 * di bawah candle (`belowBar`) tepat pada jam rilisnya — gaya penanda Exness.
 */
export function buildChartMarkers(
  candles: MarkerCandle[],
  calendarEvents: CalendarMarkerEvent[],
  timeframeSeconds: number
): BuiltChartMarkers {
  if (candles.length === 0) {
    return { markers: [], calendarCount: 0 };
  }

  const minTime = candles[0]!.time as number;
  const maxTime = (candles[candles.length - 1]!.time as number) + Math.max(0, timeframeSeconds);
  const markers: SeriesMarker<Time>[] = [];
  let calendarCount = 0;

  for (const ev of calendarEvents) {
    const evTime = ev.dateUtc;
    if (typeof evTime !== "number" || !Number.isFinite(evTime)) continue;
    if (evTime < minTime || evTime > maxTime) continue;
    const nearest = findNearestCandleTime(candles, evTime);
    if (nearest === null) continue;
    const code = (ev.eventCode || "MACRO").toUpperCase();
    markers.push({
      time: nearest,
      position: "belowBar",
      color: code === "CPI" || code === "NFP" ? "#F23645" : "#FFD000",
      shape: "circle",
      text: `III ${code}`,
    });
    calendarCount++;
  }

  markers.sort((a, b) => (a.time as number) - (b.time as number));
  return { markers, calendarCount };
}
