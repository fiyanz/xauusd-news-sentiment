import { createHash } from "node:crypto";
import type { Timeframe, COTReport } from "@repo/types";
import { fetchExpertCandles, getCandles, parseCsvLine, type CandleDbPort } from "./candle-repository.js";
import type { XauusdCandle } from "./candle-repository.js";
import {
  loadEconomicCalendarFromCsv,
  toEconomicCalendarRaw,
  type EconomicCalendarRaw,
} from "./calendar-repository.js";

export * from "./candle-repository.js";
export * from "./calendar-repository.js";
export * from "./sentiment-peer.js";
export * from "./gap-recovery.js";
export * from "./deriv.js";

/**
 * Candle XAUUSD (tipe didefinisikan di candle-repository, di-re-export di sini).
 * Hanya data nyata / estimasi berlabel — tidak ada lagi candle sintetis.
 */
export type { XauusdCandle } from "./candle-repository.js";

// CFTC "Futures Only" weekly report (layout legacy, semua komoditas).
// Emas = baris "GOLD - COMMODITY EXCHANGE INC." dengan non-commercial long/short
// dan kolom perubahan mingguan. Sumber keyless, tanpa API key.
const COT_SOURCE_URL = "https://www.cftc.gov/dea/newcot/deafut.txt";
const COT_FETCH_TIMEOUT_MS = 12_000;
const COT_SUCCESS_CACHE_MS = 6 * 60 * 60 * 1000;
const COT_FAILURE_CACHE_MS = 5 * 60 * 1000;

let cotCache: { report: COTReport | null; fetchedAt: number } | null = null;

function parseOptionalNumber(value: string | undefined): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "nan") return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Parser CFTC "Futures Only" (deafut.txt). Layout kolom yang dipakai (0-index):
 *   2  = tanggal laporan (YYYY-MM-DD)
 *   8  = non-commercial long (all)
 *   9  = non-commercial short (all)
 *   38 = perubahan non-commercial long
 *   39 = perubahan non-commercial short
 */
function parseCotReport(text: string): COTReport | null {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('"')) continue;
    if (!/^"GOLD\b.*COMMODITY EXCHANGE/i.test(line)) continue;

    const cells = parseCsvLine(line).map((cell) => cell.trim());
    const reportDate = cells[2] ?? "";
    const nonCommercialLong = parseOptionalNumber(cells[8]);
    const nonCommercialShort = parseOptionalNumber(cells[9]);
    if (nonCommercialLong === null || nonCommercialShort === null) return null;

    const changeLong = parseOptionalNumber(cells[38]);
    const changeShort = parseOptionalNumber(cells[39]);
    const netPosition = nonCommercialLong - nonCommercialShort;
    const changeNet = (changeLong ?? 0) - (changeShort ?? 0);

    // UUID deterministik (v5-like) supaya tetap cocok dengan COTReportSchema.
    const hex = createHash("sha1").update(`cot-gold-${reportDate}`).digest("hex");
    const id = [
      hex.slice(0, 8),
      hex.slice(8, 12),
      `5${hex.slice(13, 16)}`,
      `${((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}`,
      hex.slice(20, 32),
    ].join("-");

    return {
      id,
      reportDate,
      nonCommercialLong,
      nonCommercialShort,
      netPosition,
      changeNet,
    };
  }

  return null;
}

export interface FinancialClientPorts {
  calendarDbLoader?: (limit?: number) => Promise<EconomicCalendarRaw[]>;
  candleDbPort?: CandleDbPort;
}

export class FinancialClient {
  private readonly calendarDbLoader?: (limit?: number) => Promise<EconomicCalendarRaw[]>;
  private readonly candleDbPort?: CandleDbPort;

  constructor(ports: FinancialClientPorts = {}) {
    this.calendarDbLoader = ports.calendarDbLoader;
    this.candleDbPort = ports.candleDbPort;
  }

  /**
   * Delegate ke candle-repository: DB PostgreSQL (bila port disuntikkan) -> CSV -> estimasi H1.
   */
  async fetchXauusdCandles(
    timeframe: Timeframe = "15m",
    limit: number = 300,
    to?: number
  ): Promise<XauusdCandle[]> {
    if (this.candleDbPort) {
      const win = await getCandles(timeframe, limit, to, { db: this.candleDbPort });
      if (win.data.length > 0) {
        return win.data as unknown as XauusdCandle[];
      }
    }
    return fetchExpertCandles(timeframe, limit, to);
  }

  /**
   * Kalender ekonomi: DB PostgreSQL (bila loader disuntikkan) -> fallback CSV repository.
   */
  async fetchEconomicCalendar(limit?: number): Promise<EconomicCalendarRaw[]> {
    if (this.calendarDbLoader) {
      try {
        const rows = await this.calendarDbLoader(limit);
        if (rows.length > 0) {
          return rows;
        }
      } catch {
        // Fallback ke CSV repository bila DB sementara tidak tersedia.
      }
    }
    return loadEconomicCalendarFromCsv({ limit }).map(toEconomicCalendarRaw);
  }

  /**
   * Laporan COT emas mingguan dari CFTC (keyless).
   * Mengembalikan null bila sumber tidak bisa diakses / baris emas tidak ada.
   */
  async fetchLatestCOTReport(): Promise<COTReport | null> {
    const now = Date.now();
    if (cotCache) {
      const ttl = cotCache.report ? COT_SUCCESS_CACHE_MS : COT_FAILURE_CACHE_MS;
      if (now - cotCache.fetchedAt < ttl) return cotCache.report;
    }

    let report: COTReport | null = null;
    try {
      const response = await fetch(COT_SOURCE_URL, {
        signal: AbortSignal.timeout(COT_FETCH_TIMEOUT_MS),
        headers: { "User-Agent": "XAUUSD-Research-Terminal/1.0" },
      });
      if (!response.ok) throw new Error(`CFTC merespons HTTP ${response.status}`);
      report = parseCotReport(await response.text());
      if (!report) throw new Error("Seri emas tidak ditemukan di laporan CFTC");
    } catch {
      report = null;
    }

    cotCache = { report, fetchedAt: now };
    return report;
  }
}
