/**
 * Indikator teknikal — fungsi murni di atas array close (tanpa DOM, testable).
 *
 * Kontrak output: array titik yang selaras dengan input (panjang sama, urutan
 * sama); posisi sebelum periode terpenuhi bernilai null. Pemakai chart
 * memetakan ke {time, value} dengan time dari candle yang bersesuaian.
 */

export interface IndicatorPoint {
  /** Indeks candle asal (untuk memetakan ke time chart). */
  index: number;
  value: number | null;
}

/** Simple Moving Average. null untuk i < period-1. */
export function sma(closes: number[], period: number): IndicatorPoint[] {
  if (period <= 0) return closes.map((_, i) => ({ index: i, value: null }));
  const out: IndicatorPoint[] = new Array(closes.length);
  let sum = 0;
  for (let i = 0; i < closes.length; i++) {
    sum += closes[i]!;
    if (i >= period) sum -= closes[i - period]!;
    out[i] = {
      index: i,
      value: i >= period - 1 ? sum / period : null,
    };
  }
  return out;
}

/**
 * Exponential Moving Average (alpha = 2/(period+1)).
 * Seed = SMA periode pertama; null sebelum seed tersedia.
 */
export function ema(closes: number[], period: number): IndicatorPoint[] {
  if (period <= 0 || closes.length < period) {
    return closes.map((_, i) => ({ index: i, value: null }));
  }
  const alpha = 2 / (period + 1);
  let seed = 0;
  for (let i = 0; i < period; i++) seed += closes[i]!;
  let prev = seed / period;
  const out: IndicatorPoint[] = new Array(closes.length);
  for (let i = 0; i < closes.length; i++) {
    if (i < period - 1) {
      out[i] = { index: i, value: null };
    } else if (i === period - 1) {
      out[i] = { index: i, value: prev };
    } else {
      prev = alpha * closes[i]! + (1 - alpha) * prev;
      out[i] = { index: i, value: prev };
    }
  }
  return out;
}

export interface BollingerResult {
  upper: IndicatorPoint[];
  middle: IndicatorPoint[];
  lower: IndicatorPoint[];
}

/**
 * Bollinger Bands (SMA periode tengah, pita = std dev populasi * k).
 * std dihitung di atas window berjalan; null sebelum periode terpenuhi.
 */
export function bollinger(closes: number[], period: number, k: number): BollingerResult {
  if (period <= 1) {
    const mid = sma(closes, Math.max(period, 1));
    return {
      upper: mid.map((p) => ({ ...p, value: p.value })),
      middle: mid,
      lower: mid.map((p) => ({ ...p, value: p.value })),
    };
  }
  const middle = sma(closes, period);
  const upper: IndicatorPoint[] = new Array(closes.length);
  const lower: IndicatorPoint[] = new Array(closes.length);
  for (let i = 0; i < closes.length; i++) {
    const mid = middle[i]!.value;
    if (mid === null || i < period - 1) {
      upper[i] = { index: i, value: null };
      lower[i] = { index: i, value: null };
      continue;
    }
    let variance = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const d = closes[j]! - mid;
      variance += d * d;
    }
    const sd = Math.sqrt(variance / period);
    upper[i] = { index: i, value: mid + k * sd };
    lower[i] = { index: i, value: mid - k * sd };
  }
  return { upper, middle, lower };
}

/**
 * RSI Wilder (periode default 14). Seed = rata-rata kenaikan/kemurahan N
 * perubahan pertama (metode Wilder), smoothing Wilder sesudahnya.
 * null sebelum seed tersedia.
 */
export function rsi(closes: number[], period: number = 14): IndicatorPoint[] {
  const out: IndicatorPoint[] = new Array(closes.length);
  for (let i = 0; i < closes.length; i++) out[i] = { index: i, value: null };
  if (closes.length <= period) return out;

  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i]! - closes[i - 1]!;
    if (diff > 0) avgGain += diff;
    else avgLoss -= diff;
  }
  avgGain /= period;
  avgLoss /= period;
  out[period] = { index: period, value: toRsi(avgGain, avgLoss) };

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i]! - closes[i - 1]!;
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = { index: i, value: toRsi(avgGain, avgLoss) };
  }
  return out;
}

function toRsi(avgGain: number, avgLoss: number): number {
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

/**
 * Peta indikator yang bisa di-toggle di chart. Satu sumber nama/periode agar
 * pop-up pemilih, perhitungan, dan panel belajar tidak menyimpang.
 */
export const INDICATORS = {
  ma: { key: "ma", label: "MA 20", color: "#FFD000", desc: "Overlay tren 20 candle terakhir" },
  bb: { key: "bb", label: "BB 20,2", color: "#B48EF0", desc: "Overlay pita volatilitas ±2 SD" },
  rsi: { key: "rsi", label: "RSI 14", color: "#37D0A5", desc: "Pane bawah momentum (0–100)" },
} as const;

export type IndicatorKey = keyof typeof INDICATORS;

/** Set toggle indikator (state di page.tsx — satu sumber untuk chart + panel belajar). */
export type IndicatorToggles = Record<IndicatorKey, boolean>;

export const DEFAULT_INDICATORS: IndicatorToggles = {
  ma: true,
  bb: false,
  rsi: false,
};

export const INDICATORS_STORAGE_KEY = "xau_indicators_v2";

export interface ChartViewSettings {
  showMacroMarkers: boolean;
  showTargetLine: boolean;
  showVolume: boolean;
  showRsi: boolean;
}

export const DEFAULT_CHART_VIEW: ChartViewSettings = {
  showMacroMarkers: true,
  showTargetLine: true,
  showVolume: false,
  showRsi: false,
};

export const CHART_VIEW_STORAGE_KEY = "xau_chart_view_v1";
