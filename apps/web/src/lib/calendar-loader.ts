/**
 * calendar-loader — adapter tipis Next.js di atas `@repo/financial-clients/src/calendar-repository`.
 * Seluruh parsing CSV, klasifikasi 8 kode event (NFP/CPI/PCE/FOMC/GDP/RETAIL/
 * UNEMPLOYMENT/PMI), aturan isFuture, dan cache file mtime+TTL terpusat di
 * calendar-repository.
 */
import {
  classifyEventCode,
  isFutureEconomicEvent,
  loadEconomicCalendarFromCsv,
  normalizeCalendarWindow,
  type EconomicCalendarEntry,
} from "@repo/financial-clients/src/calendar-repository";
import { sentimentDataPath } from "@/lib/paths";

export interface CalendarEvent {
  eventCode: string;
  eventName: string;
  dateUtc: number;
  dateStr: string;
  timeUtcStr: string;
  isFuture: boolean;
  impact: string;
  actual: number | null;
  forecast: number | null;
  previous: number | null;
  /** Provenance jujur dari CSV: sumber data + flag simulasi (placeholder). */
  source: string;
  isSimulated: boolean;
}

export { classifyEventCode, isFutureEconomicEvent, normalizeCalendarWindow };

function toCalendarEvent(entry: EconomicCalendarEntry): CalendarEvent {
  return {
    eventCode: entry.eventCode,
    eventName: entry.eventName,
    dateUtc: entry.dateUtc,
    dateStr: entry.dateStr,
    timeUtcStr: entry.timeUtcStr,
    isFuture: entry.isFuture,
    impact: entry.impact,
    actual: entry.actual,
    forecast: entry.forecast,
    previous: entry.previous,
    source: entry.source ?? "",
    isSimulated: entry.isSimulated,
  };
}

export function loadCalendarEvents(): CalendarEvent[] {
  return loadEconomicCalendarFromCsv({
    extraCandidates: [sentimentDataPath("data/raw/calendar/economic_calendar_enriched.csv")],
  }).map(toCalendarEvent);
}

export function loadNormalizedCalendarWindow(
  options: Parameters<typeof normalizeCalendarWindow>[1] = {}
): CalendarEvent[] {
  const entries = loadEconomicCalendarFromCsv({
    extraCandidates: [sentimentDataPath("data/raw/calendar/economic_calendar_enriched.csv")],
  });
  return normalizeCalendarWindow(entries, options).map(toCalendarEvent);
}
