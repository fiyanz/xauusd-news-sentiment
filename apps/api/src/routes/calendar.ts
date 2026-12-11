/**
 * Module domain calendar: kalender ekonomi rilis mendatang (impact HIGH).
 * Interface = GET /api/v1/calendar/upcoming; FinancialClient & SentimentPeerPort di-inject.
 */
import type { FastifyPluginAsync } from "fastify";
import {
  queryCalendarArchiveForecastsFromDb,
  queryEconomicCalendarFromDb,
  type CalendarArchiveForecastSummary,
} from "@repo/database";
import {
  createHttpSentimentPeer,
  isFutureEconomicEvent,
  type EconomicCalendarRaw,
  type FinancialClient,
  type SentimentPeerPort,
} from "@repo/financial-clients";
import {
  COMPLIANCE_DISCLAIMER_FR10,
  mapCalendarForecastEventCode,
  type UpcomingEventForecast,
} from "@repo/types";

const calendarRoutes: FastifyPluginAsync<{
  client: FinancialClient;
  sentimentPeer?: SentimentPeerPort;
}> = async (fastify, { client, sentimentPeer: injectedPeer }) => {
  const sentimentPeer = injectedPeer ?? createHttpSentimentPeer();

  fastify.get("/api/v1/calendar/upcoming", async () => {
    let events: EconomicCalendarRaw[] = [];
    try {
      const dbEvents = await queryEconomicCalendarFromDb();
      if (dbEvents.length > 0) {
        events = dbEvents;
      }
    } catch {
      // Fallback ke CSV repository bila koneksi DB sementara tidak tersedia.
    }
    if (events.length === 0) {
      events = await client.fetchEconomicCalendar();
    }

    if (events.length === 0) {
      return {
        status: "unavailable",
        reason:
          "Kalender ekonomi tidak tersedia (economic_calendar_enriched.csv tidak ditemukan).",
        count: 0,
        events: [],
        disclaimer: COMPLIANCE_DISCLAIMER_FR10,
      };
    }

    const forecastByCode = new Map<string, UpcomingEventForecast>();
    const [payload, archiveRows] = await Promise.all([
      sentimentPeer.getEventForecasts({ timeoutMs: 2000 }),
      queryCalendarArchiveForecastsFromDb(120).catch(() => [] as CalendarArchiveForecastSummary[]),
    ]);
    for (const fc of payload?.forecasts ?? []) {
      forecastByCode.set(String(fc.event_code).toLowerCase(), fc);
    }

    const archiveByCode = new Map<string, CalendarArchiveForecastSummary[]>();
    for (const arch of archiveRows) {
      const list = archiveByCode.get(arch.eventCode) ?? [];
      list.push(arch);
      archiveByCode.set(arch.eventCode, list);
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const upcoming = events
      .filter((event) => event.impact === "HIGH" && event.dateUtc >= nowSec - 90 * 86400)
      .slice(-120)
      .map((event) => {
        const isFuture = isFutureEconomicEvent(event, nowSec);
        const mappedCode = mapCalendarForecastEventCode(event.eventCode, event.eventName);
        const candidateFc = isFuture && mappedCode ? forecastByCode.get(mappedCode) : undefined;
        const fcEpoch = candidateFc ? Math.floor(Date.parse(candidateFc.release_timestamp_utc) / 1000) : NaN;
        const fc =
          candidateFc && Number.isFinite(fcEpoch) && Math.abs(event.dateUtc - fcEpoch) <= 48 * 3600
            ? candidateFc
            : undefined;

        let historicalForecast: {
          eventCode: string;
          predictedP50: number | null;
          predictedP10: number | null;
          predictedP90: number | null;
          fomcAction: string | null;
          actualValue: number | null;
          absError: number | null;
          directionHit: boolean | null;
          within80Interval: boolean | null;
          status: string;
          source: string;
        } | null = null;
        if (!isFuture && mappedCode) {
          const candidates = archiveByCode.get(mappedCode) ?? [];
          const match = candidates.find(
            (arch) => Math.abs(event.dateUtc - arch.releaseTimestampUtc) <= 48 * 3600
          );
          if (match) {
            historicalForecast = {
              eventCode: match.eventCode,
              predictedP50: match.predictedP50,
              predictedP10: match.predictedP10,
              predictedP90: match.predictedP90,
              fomcAction: match.fomcPredictedAction,
              actualValue: match.actualValue,
              absError: match.absError,
              directionHit: match.directionHit,
              within80Interval: match.within80Interval,
              status: match.status,
              source: match.source,
            };
          }
        }

        return {
          ...event,
          modelForecast: fc
            ? {
                eventCode: fc.event_code,
                predictedP50: fc.predicted_p50,
                predictedP10: fc.predicted_p10,
                predictedP90: fc.predicted_p90,
                unit: fc.unit,
                fomcAction: fc.fomc_predicted_action,
                expectedXauBias: fc.xau_impact.expected_bias,
                expectedMedianPips: fc.xau_impact.expected_median_pips,
              }
            : null,
          historicalForecast,
        };
      });

    return {
      status: "ok",
      count: upcoming.length,
      events: upcoming,
      disclaimer: COMPLIANCE_DISCLAIMER_FR10,
    };
  });
};

export default calendarRoutes;
