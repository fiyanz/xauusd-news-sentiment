/**
 * candle-cache — adapter tipis di atas candle-repository (satu engine deep).
 *
 * Seluruh mesin candle (parser CSV kanonik, cache file TTL 5 menit + mtime,
 * agregasi 4h/1D, subdivisi estimasi H1, resolusi window, fallback sintetis)
 * tinggal di packages/financial-clients/src/candle-repository.ts. Di sini
 * hanya tersisa pemetaan bentuk response web lama (symbol/count/estimatedCount/
 * disclaimer) di atas `fetchExpertCandles` — jalur CSV LOKAL langsung baca
 * file, bukan proxy ke apps/api (yang lambat ~5s TiDB), jadi fallback chart
 * tetap cepat saat API utama timeout.
 *
 * Kosakata provenance TUNGGAL: 'deriv-cfd' | 'csv-historical' | 'simulated'.
 * Kosakata lama 'real'/'estimated'/'unknown' dihapus — market-chart tidak
 * perlu lagi menerjemahkan antar dua kosakata.
 *
 * Duplikat parser/aggregate/subdivide/binarySearch + state global
 * getLastCachedPrice/getLastCandleSource dihapus (deletion test: 0 pemanggil).
 */
// Impor modul kanonik langsung (subpath package, tanpa ekstensi): Next 15
// webpack tidak me-remap impor NodeNext './x.js' -> './x.ts' di barrel
// @repo/financial-clients (butuh experimental.extensionAlias di next.config).
// candle-repository.ts tidak punya impor relatif, jadi jalur ini bersih.
import { fetchExpertCandles } from "@repo/financial-clients/src/candle-repository";
import type { CandleProvenance } from "@repo/financial-clients/src/candle-repository";
import type { Timeframe } from "@repo/types";

/** Baris candle bentuk response web (timestampUtc + OHLCV). */
export interface CandleData {
  timestampUtc: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** Satu kosakata provenance untuk seluruh sistem (alias tipe kanonik). */
export type CandleSource = CandleProvenance;

export interface CandleSeriesResult {
  symbol: string;
  timeframe: string;
  count: number;
  data: CandleData[];
  source: CandleSource;
  /**
   * Dipertahankan demi bentuk response lama. Engine kanonik tidak lagi
   * menandai bar per-baris (isEstimated); provenance ada di `source`
   * top-level, jadi nilainya selalu 0.
   */
  estimatedCount: number;
  disclaimer: string;
}

export const CANDLE_SERIES_DISCLAIMER = "FR-10: Research Analytics Only • Non-Advisory";

const DEFAULT_LIMIT = 250;
const MAX_LIMIT = 5000;

function clampLimit(limit: number): number {
  const value = Math.floor(Number(limit));
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_LIMIT;
  return Math.min(value, MAX_LIMIT);
}

/**
 * Window candle XAUUSD untuk chart fallback. Interface kecil: tf/limit/to ->
 * CandleSeriesResult. Resolusi penuh (CSV H1/intraday -> estimasi H1 ->
 * sintetis berlabel) disembunyikan engine kanonik; `to` eksklusif.
 *
 * tf di luar enum Timeframe diteruskan apa adanya: engine memperlakukannya
 * sebagai H1 (perilaku lama dipertahankan), dan label waktu response tetap
 * mengikuti permintaan pemanggil.
 */
export async function getCandles(
  tf: string,
  limit: number,
  to?: number
): Promise<CandleSeriesResult> {
  const safeLimit = clampLimit(limit);
  const candles = await fetchExpertCandles(tf as Timeframe, safeLimit, to);

  // Sintetis hanya bila SELURUH bar ditandai isSimulated (kontrak engine).
  const isSimulated = candles.length > 0 && candles.every((c) => c.isSimulated === true);
  const source: CandleSource = isSimulated ? "simulated" : "csv-historical";

  const data: CandleData[] = candles.map((c) => ({
    timestampUtc: c.timestampUtc,
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
    volume: c.volume,
  }));

  return {
    symbol: "XAUUSD",
    timeframe: tf,
    count: data.length,
    data,
    source,
    estimatedCount: 0,
    disclaimer: CANDLE_SERIES_DISCLAIMER,
  };
}