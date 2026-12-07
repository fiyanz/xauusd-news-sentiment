/**
 * calendar-repository — sumber kebenaran tunggal untuk pembacaan CSV kalender
 * ekonomi, klasifikasi event makro (8 kode), aturan isFuture kanonik, dan
 * normalisasi window kalender (honest isSimulated — tanpa menimpa rilis nyata
 * menjadi simulated).
 *
 * Sengaja bebas dari impor relatif `./x.js` agar bisa diimpor langsung lewat
 * subpath `@repo/financial-clients/src/calendar-repository` oleh Next.js 15
 * maupun lewat barrel NodeNext di apps/api dan apps/worker.
 */
import fs from "node:fs";
import path from "node:path";

export interface EconomicCalendarRaw {
  eventCode: string;
  eventName: string;
  dateUtc: number;
  actual: number | null;
  forecast: number | null;
  previous: number | null;
  impact: "HIGH" | "MEDIUM" | "LOW";
  currency?: string;
  historicalStdDev?: number | null;
  source?: string | null;
  forecastSource?: string | null;
  surpriseMethod?: string | null;
  isSimulated?: boolean;
}

export interface EconomicCalendarEntry {
  eventCode: string;
  eventName: string;
  dateUtc: number;
  dateStr: string;
  timeUtcStr: string;
  isFuture: boolean;
  impact: "HIGH" | "MEDIUM" | "LOW";
  actual: number | null;
  forecast: number | null;
  previous: number | null;
  currency?: string;
  historicalStdDev?: number | null;
  source: string | null;
  forecastSource?: string | null;
  surpriseMethod?: string | null;
  isSimulated: boolean;
}

export interface LoadCalendarOptions {
  csvPath?: string | null;
  extraCandidates?: string[];
  cacheTtlMs?: number;
  limit?: number;
  nowSec?: number;
}

export interface NormalizeCalendarWindowOptions {
  nowSec?: number;
  windowDays?: number;
  maxEvents?: number;
  impact?: "HIGH" | "MEDIUM" | "LOW" | "ALL";
  sort?: "upcoming-first" | "chronological";
  limitOutput?: number;
}

interface CalendarCacheEntry {
  events: EconomicCalendarEntry[];
  atMs: number;
  mtimeMs: number;
}

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const FUTURE_PENDING_GRACE_SEC = 7200;
const calendarCache = new Map<string, CalendarCacheEntry>();

function repoRoot(): string {
  return process.env.REPO_ROOT
    ? path.resolve(process.env.REPO_ROOT)
    : path.resolve(process.cwd(), "../..");
}

function defaultCalendarCandidates(extraCandidates: string[] = []): string[] {
  const candidates = [
    ...extraCandidates,
    process.env.CALENDAR_CSV_PATH,
    path.resolve(
      process.cwd(),
      "services/sentiment-analysis/data/raw/calendar/economic_calendar_enriched.csv"
    ),
    path.resolve(
      process.cwd(),
      "../../services/sentiment-analysis/data/raw/calendar/economic_calendar_enriched.csv"
    ),
    path.resolve(
      repoRoot(),
      "services/sentiment-analysis/data/raw/calendar/economic_calendar_enriched.csv"
    ),
  ];
  return candidates.filter((item): item is string => Boolean(item && item.trim().length > 0));
}

export function findCalendarCsv(extraCandidates: string[] = []): string | null {
  for (const candidate of defaultCalendarCandidates(extraCandidates)) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function parseOptionalNumber(value: string | undefined): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "nan") return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseBooleanFlag(value: string | undefined): boolean {
  const normalized = (value ?? "").trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "yes";
}

function parseCalendarCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      cells.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current);
  return cells;
}

/**
 * Klasifikasi kanonik 8 kode event makro utama.
 */
export function classifyEventCode(eventName: string): string {
  const name = eventName.toUpperCase();
  if (name.includes("NON-FARM") || name.includes("NONFARM") || name.includes("NFP")) return "NFP";
  if (name.includes("CORE CPI") || name.includes("CPI")) return "CPI";
  if (name.includes("CORE PCE") || name.includes("PCE")) return "PCE";
  if (name.includes("PPI") || name.includes("PRODUCER PRICE")) return "PPI";
  if (name.includes("FOMC") || name.includes("FEDERAL FUNDS")) return "FOMC";
  if (name.includes("GROSS DOMESTIC") || name.includes("GDP")) return "GDP";
  if (name.includes("RETAIL SALES")) return "RETAIL";
  if (name.includes("HOURLY EARNINGS") || name.includes("WAGE")) return "WAGES";
  if (name.includes("UNEMPLOYMENT")) return "UNEMPLOYMENT";
  if (name.includes("PMI")) return "PMI";
  return "NEWS";
}

/**
 * Aturan kanonik apakah event terhitung rilis mendatang / menunggu rilis aktual:
 * - Tanggal masih di masa depan (`dateUtc > nowSec`), ATAU
 * - Dalam jendela tenggang 2 jam terakhir dan angka `actual` masih `null`.
 */
export function isFutureEconomicEvent(
  event: Pick<EconomicCalendarEntry, "actual" | "dateUtc">,
  nowSec: number = Math.floor(Date.now() / 1000)
): boolean {
  return event.dateUtc > nowSec || (event.actual === null && event.dateUtc >= nowSec - FUTURE_PENDING_GRACE_SEC);
}

export function loadEconomicCalendarFromCsv(
  options: LoadCalendarOptions = {}
): EconomicCalendarEntry[] {
  const resolvedPath =
    options.csvPath !== undefined
      ? options.csvPath && fs.existsSync(options.csvPath)
        ? options.csvPath
        : null
      : findCalendarCsv(options.extraCandidates);

  if (!resolvedPath) return [];

  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const nowMs = Date.now();
  const nowSec = options.nowSec ?? Math.floor(nowMs / 1000);

  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(resolvedPath).mtimeMs;
  } catch {
    return [];
  }

  const cached = calendarCache.get(resolvedPath);
  let parsedEvents: EconomicCalendarEntry[] | null = null;
  if (cached && nowMs - cached.atMs < cacheTtlMs && cached.mtimeMs === mtimeMs) {
    parsedEvents = cached.events;
  } else {
    let raw: string;
    try {
      raw = fs.readFileSync(resolvedPath, "utf-8");
    } catch {
      return [];
    }

    const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
    if (lines.length < 2) return [];

    const header = parseCalendarCsvLine(lines[0]!).map((h) => h.trim().toLowerCase());
    const idx = (name: string) => header.indexOf(name);

    const idxTime = idx("timestamp_utc");
    const idxName = idx("event_name");
    if (idxTime === -1 || idxName === -1) return [];

    const idxImpact = idx("impact");
    const idxCurrency = idx("currency");
    const idxActual = idx("actual");
    const idxForecast = idx("forecast");
    const idxPrevious = idx("previous");
    const idxStdDev = idx("historical_std_dev");
    const idxSource = idx("source");
    const idxForecastSource = idx("forecast_source");
    const idxSurpriseMethod = idx("surprise_method");
    const idxSimulated = idx("is_simulated");

    const parsed: EconomicCalendarEntry[] = [];
    for (let i = 1; i < lines.length; i++) {
      const cells = parseCalendarCsvLine(lines[i]!);
      const timeStr = (cells[idxTime] ?? "").trim();
      const eventName = (cells[idxName] ?? "").trim();
      if (!timeStr || !eventName) continue;

      const parsedDate = new Date(timeStr);
      const dateUtc = Math.floor(parsedDate.getTime() / 1000);
      if (!Number.isFinite(dateUtc)) continue;

      const impactRaw = (cells[idxImpact] ?? "").trim().toUpperCase();
      const impact =
        impactRaw === "HIGH" || impactRaw === "MEDIUM" || impactRaw === "LOW"
          ? impactRaw
          : "MEDIUM";

      const actual = idxActual === -1 ? null : parseOptionalNumber(cells[idxActual]);
      const forecast = idxForecast === -1 ? null : parseOptionalNumber(cells[idxForecast]);
      const previous = idxPrevious === -1 ? null : parseOptionalNumber(cells[idxPrevious]);
      const isSimulated = idxSimulated === -1 ? false : parseBooleanFlag(cells[idxSimulated]);
      const timeUtcStr = Number.isNaN(parsedDate.getTime())
        ? ""
        : parsedDate.toISOString().slice(11, 16);

      parsed.push({
        eventCode: classifyEventCode(eventName),
        eventName,
        dateUtc,
        dateStr: timeStr.split(" ")[0] || timeStr.split("T")[0] || "",
        timeUtcStr,
        isFuture: isFutureEconomicEvent({ actual, dateUtc }, nowSec),
        impact,
        actual,
        forecast,
        previous,
        currency:
          idxCurrency === -1 ? undefined : (cells[idxCurrency] ?? "").trim() || undefined,
        historicalStdDev: idxStdDev === -1 ? null : parseOptionalNumber(cells[idxStdDev]),
        source: idxSource === -1 ? null : (cells[idxSource] ?? "").trim() || null,
        forecastSource:
          idxForecastSource === -1 ? null : (cells[idxForecastSource] ?? "").trim() || null,
        surpriseMethod:
          idxSurpriseMethod === -1 ? null : (cells[idxSurpriseMethod] ?? "").trim() || null,
        isSimulated,
      });
    }

    parsed.sort((a, b) => a.dateUtc - b.dateUtc);
    calendarCache.set(resolvedPath, { events: parsed, atMs: nowMs, mtimeMs });
    parsedEvents = parsed;
  }

  // Segarkan isFuture terhadap nowSec saat dipanggil agar event yang baru lewat
  // tidak terjebak cache isFuture lama.
  const materialized = parsedEvents.map((event) => ({
    ...event,
    isFuture: isFutureEconomicEvent(event, nowSec),
  }));

  return options.limit !== undefined && options.limit >= 0
    ? materialized.slice(-options.limit)
    : materialized;
}

/**
 * Filter, beri label isFuture kanonik, jaga kejujuran `isSimulated` dari CSV
 * (tidak menimpa rilis nyata mendatang menjadi simulated=true), dan urutkan.
 */
export function normalizeCalendarWindow(
  events: EconomicCalendarEntry[],
  options: NormalizeCalendarWindowOptions = {}
): EconomicCalendarEntry[] {
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const windowDays = options.windowDays ?? 90;
  const maxEvents = options.maxEvents ?? 100;
  const impactFilter = options.impact ?? "HIGH";
  const sortMode = options.sort ?? "upcoming-first";

  const minDateUtc = nowSec - windowDays * 86400;
  let filtered = events.filter(
    (event) =>
      (impactFilter === "ALL" || event.impact === impactFilter) &&
      event.dateUtc >= minDateUtc
  );

  if (maxEvents > 0 && filtered.length > maxEvents) {
    filtered = filtered.slice(-maxEvents);
  }

  const normalized = filtered.map((event) => {
    const isFuture = isFutureEconomicEvent(event, nowSec);
    return {
      ...event,
      isFuture,
      actual: event.dateUtc > nowSec ? null : event.actual,
      // Pertahankan flag isSimulated jujur dari sumber CSV (bukan isFuture ? true).
      isSimulated: event.isSimulated,
    };
  });

  if (sortMode === "upcoming-first") {
    const upcoming = normalized
      .filter((e) => e.isFuture)
      .sort((a, b) => a.dateUtc - b.dateUtc);
    const released = normalized
      .filter((e) => !e.isFuture)
      .sort((a, b) => b.dateUtc - a.dateUtc);
    const ordered = [...upcoming, ...released];
    return options.limitOutput !== undefined ? ordered.slice(0, options.limitOutput) : ordered;
  }

  const chrono = normalized.sort((a, b) => a.dateUtc - b.dateUtc);
  return options.limitOutput !== undefined ? chrono.slice(0, options.limitOutput) : chrono;
}

export function toEconomicCalendarRaw(entry: EconomicCalendarEntry): EconomicCalendarRaw {
  return {
    eventCode: entry.eventCode,
    eventName: entry.eventName,
    dateUtc: entry.dateUtc,
    actual: entry.actual,
    forecast: entry.forecast,
    previous: entry.previous,
    impact: entry.impact,
    currency: entry.currency,
    historicalStdDev: entry.historicalStdDev,
    source: entry.source,
    forecastSource: entry.forecastSource,
    surpriseMethod: entry.surpriseMethod,
    isSimulated: entry.isSimulated,
  };
}

export function clearCalendarCacheForTests(): void {
  calendarCache.clear();
}
