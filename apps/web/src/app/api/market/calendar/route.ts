import { NextResponse } from "next/server";
import { loadCalendarEvents, normalizeCalendarWindow } from "@/lib/calendar-loader";
import type { EconomicCalendarEntry } from "@repo/financial-clients/src/calendar-repository";

export const dynamic = "force-dynamic";

const DISCLAIMER = "FR-10: Research Analytics Only • Non-Advisory";
const EVENT_WINDOW_DAYS = 90;
const MAX_EVENTS = 100;

export async function GET(request: Request) {
  const events = loadCalendarEvents();

  if (events.length === 0) {
    return NextResponse.json({
      status: "unavailable",
      reason: "Kalender ekonomi tidak tersedia (economic_calendar_enriched.csv tidak ditemukan).",
      count: 0,
      events: [],
      disclaimer: DISCLAIMER,
    });
  }

  const daysRaw = new URL(request.url).searchParams.get("days");
  const parsedDays = daysRaw ? Number.parseInt(daysRaw, 10) : NaN;
  const windowDays =
    Number.isFinite(parsedDays) && parsedDays > 0 ? Math.min(parsedDays, 365) : EVENT_WINDOW_DAYS;

  const nowSec = Math.floor(Date.now() / 1000);
  const ordered = normalizeCalendarWindow(
    events.map((event) => ({
      ...event,
      impact:
        event.impact === "HIGH" || event.impact === "MEDIUM" || event.impact === "LOW"
          ? event.impact
          : "MEDIUM",
    })) as EconomicCalendarEntry[],
    {
      nowSec,
      windowDays,
      maxEvents: MAX_EVENTS,
      impact: "HIGH",
      sort: "upcoming-first",
    }
  ).map((event) => ({
    ...event,
    source: event.source ?? "",
  }));

  return NextResponse.json({
    status: "ok",
    count: ordered.length,
    events: ordered,
    disclaimer: DISCLAIMER,
  });
}
