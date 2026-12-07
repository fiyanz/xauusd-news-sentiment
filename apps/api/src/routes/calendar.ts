/**
 * Module domain calendar: kalender ekonomi rilis mendatang (impact HIGH).
 * Interface = GET /api/v1/calendar/upcoming; FinancialClient & SentimentPeerPort di-inject.
 */
import type { FastifyPluginAsync } from "fastify";
import { queryEconomicCalendarFromDb } from "@repo/database";
import {
  createHttpSentimentPeer,
  isFutureEconomicEvent,
  type EconomicCalendarRaw,
  type FinancialClient,
  type SentimentPeerPort,
} from "@repo/financial-clients";
import { COMPLIANCE_DISCLAIMER_FR10, type UpcomingEventForecast } from "@repo/types";

function mapCalendarCode(
  eventCode: string | null | undefined,
  eventName: string | null | undefined
): string {
  const combined = `${eventCode ?? ""} ${eventName ?? ""}`.toLowerCase();
  if (combined.includes("nfp") || combined.includes("non-farm")) return "nfp";
  if (combined.includes("pce")) return "pce";
  if (combined.includes("cpi")) return "cpi";
  if (combined.includes("fomc") || combined.includes("rate decision")) return "fomc";
  return "";
}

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
    const payload = await sentimentPeer.getEventForecasts({ timeoutMs: 2000 });
    for (const fc of payload?.forecasts ?? []) {
      forecastByCode.set(String(fc.event_code).toLowerCase(), fc);
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const upcoming = events
      .filter((event) => event.impact === "HIGH" && event.dateUtc >= nowSec - 90 * 86400)
      .slice(-100)
      .map((event) => {
        const isFuture = isFutureEconomicEvent(event, nowSec);
        const fc = isFuture
          ? forecastByCode.get(mapCalendarCode(event.eventCode, event.eventName))
          : undefined;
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
