import { NextResponse } from "next/server";
import { loadCalendarEvents, normalizeCalendarWindow } from "@/lib/calendar-loader";
import { apiBaseUrl } from "@/lib/paths";
import type { EconomicCalendarEntry } from "@repo/financial-clients/src/calendar-repository";

export const dynamic = "force-dynamic";

const API_TIMEOUT_MS = 10_000;
const DISCLAIMER = "FR-10: Research Analytics Only • Non-Advisory";
const EVENT_WINDOW_DAYS = 90;
const MAX_EVENTS = 150;

export async function GET(request: Request) {
  let events: EconomicCalendarEntry[] = [];
  try {
    const apiRes = await fetch(`${apiBaseUrl()}/api/v1/calendar/upcoming`, {
      cache: "no-store",
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    if (apiRes.ok) {
      const data = await apiRes.json();
      if (data?.status === "ok" && Array.isArray(data.events) && data.events.length > 0) {
        events = data.events as EconomicCalendarEntry[];
      }
    }
  } catch {
    // Fallback CSV hanya bila API/DB tidak dapat dijangkau (offline dev)
  }

  if (events.length === 0) {
    events = loadCalendarEvents() as EconomicCalendarEntry[];
  }

  if (events.length === 0) {
    return NextResponse.json({
      status: "unavailable",
      reason: "Kalender ekonomi tidak tersedia di database maupun disk.",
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
    })),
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
