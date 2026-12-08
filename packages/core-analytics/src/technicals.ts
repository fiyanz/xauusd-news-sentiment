import type { OHLCV } from "@repo/types";

export interface TechnicalSummary {
  latestClose: number;
  sma20: number | null;
  bbUpper: number | null;
  bbMiddle: number | null;
  bbLower: number | null;
  rsi14: number | null;
  atr14: number | null;
  efficiencyRatio: number | null;
  sma20SlopeAtr: number | null;
}

/** Simple Moving Average atas array angka penutupan. */
export function computeSma(values: number[], period: number = 20): Array<number | null> {
  if (period <= 0) return values.map(() => null);
  const out: Array<number | null> = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i]!;
    if (i >= period) sum -= values[i - period]!;
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

/** Bollinger Bands (SMA tengah +/- k * population SD). */
export function computeBollinger(
  values: number[],
  period: number = 20,
  k: number = 2
): { upper: Array<number | null>; middle: Array<number | null>; lower: Array<number | null> } {
  const middle = computeSma(values, period);
  const upper: Array<number | null> = new Array(values.length).fill(null);
  const lower: Array<number | null> = new Array(values.length).fill(null);
  for (let i = period - 1; i < values.length; i++) {
    const mid = middle[i];
    if (mid === null || mid === undefined) continue;
    let variance = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const diff = values[j]! - mid;
      variance += diff * diff;
    }
    const sd = Math.sqrt(variance / period);
    upper[i] = mid + k * sd;
    lower[i] = mid - k * sd;
  }
  return { upper, middle, lower };
}

/** RSI Wilder (periode default 14). */
export function computeRsi(values: number[], period: number = 14): Array<number | null> {
  const out: Array<number | null> = new Array(values.length).fill(null);
  if (values.length <= period || period <= 0) return out;

  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const delta = values[i]! - values[i - 1]!;
    if (delta > 0) avgGain += delta;
    else avgLoss -= delta;
  }
  avgGain /= period;
  avgLoss /= period;

  const toRsi = (g: number, l: number) => (l === 0 ? 100 : 100 - 100 / (1 + g / l));
  out[period] = toRsi(avgGain, avgLoss);

  for (let i = period + 1; i < values.length; i++) {
    const delta = values[i]! - values[i - 1]!;
    const gain = delta > 0 ? delta : 0;
    const loss = delta < 0 ? -delta : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = toRsi(avgGain, avgLoss);
  }
  return out;
}

/** Average True Range (ATR Wilder). */
export function computeAtr(candles: OHLCV[], period: number = 14): Array<number | null> {
  const out: Array<number | null> = new Array(candles.length).fill(null);
  if (candles.length <= period || period <= 0) return out;

  const tr: number[] = new Array(candles.length).fill(0);
  for (let i = 0; i < candles.length; i++) {
    const cur = candles[i]!;
    if (i === 0) {
      tr[i] = cur.high - cur.low;
    } else {
      const prevClose = candles[i - 1]!.close;
      tr[i] = Math.max(
        cur.high - cur.low,
        Math.abs(cur.high - prevClose),
        Math.abs(cur.low - prevClose)
      );
    }
  }

  let sum = 0;
  for (let i = 1; i <= period; i++) sum += tr[i]!;
  let prevAtr = sum / period;
  out[period] = prevAtr;

  for (let i = period + 1; i < candles.length; i++) {
    prevAtr = (prevAtr * (period - 1) + tr[i]!) / period;
    out[i] = prevAtr;
  }
  return out;
}

/** Kaufman Efficiency Ratio atas array penutupan: 0 = sideways/chop, 1 = tren murni. */
export function computeEfficiencyRatio(
  values: number[],
  period: number = 14
): number | null {
  if (!values || values.length < 3 || period <= 0) return null;
  const w = Math.min(period, values.length - 1);
  if (w <= 0) return null;
  const startIdx = values.length - 1 - w;
  const netMove = Math.abs(values[values.length - 1]! - values[startIdx]!);
  let totalPath = 0;
  for (let i = startIdx + 1; i < values.length; i++) {
    totalPath += Math.abs(values[i]! - values[i - 1]!);
  }
  if (totalPath <= 0 || !Number.isFinite(totalPath)) return 0;
  return Number(Math.min(1, Math.max(0, netMove / totalPath)).toFixed(3));
}

function lastNonNull(arr: Array<number | null>): number | null {
  for (let i = arr.length - 1; i >= 0; i--) {
    const v = arr[i];
    if (v !== null && v !== undefined && Number.isFinite(v)) return v;
  }
  return null;
}

/** Hitung ringkasan teknikal terbaru dari seri candle OHLCV terurut naik. */
export function summarizeTechnicals(candles: OHLCV[]): TechnicalSummary | null {
  if (!candles || candles.length === 0) return null;
  const sorted = [...candles].sort((a, b) => a.timestampUtc - b.timestampUtc);
  const closes = sorted.map((c) => c.close);
  const smaArr = computeSma(closes, 20);
  const bb = computeBollinger(closes, 20, 2);
  const rsiArr = computeRsi(closes, 14);
  const atrArr = computeAtr(sorted, 14);

  const sma20 = lastNonNull(smaArr);
  const atr14 = lastNonNull(atrArr);
  const efficiencyRatio = computeEfficiencyRatio(closes, 14);

  let sma20SlopeAtr: number | null = null;
  if (
    sma20 !== null &&
    atr14 !== null &&
    atr14 > 0 &&
    smaArr.length >= 6
  ) {
    const prevSma = smaArr[smaArr.length - 6];
    if (prevSma !== null && prevSma !== undefined && Number.isFinite(prevSma)) {
      sma20SlopeAtr = Number(((sma20 - prevSma) / atr14).toFixed(3));
    }
  }

  return {
    latestClose: sorted[sorted.length - 1]!.close,
    sma20,
    bbUpper: lastNonNull(bb.upper),
    bbMiddle: lastNonNull(bb.middle),
    bbLower: lastNonNull(bb.lower),
    rsi14: lastNonNull(rsiArr),
    atr14,
    efficiencyRatio,
    sma20SlopeAtr,
  };
}
