import { NextResponse } from "next/server";
import { loadCalendarEvents } from "@/lib/calendar-loader";

export const dynamic = "force-dynamic";

const DISCLAIMER = "FR-10: Research Analytics Only • Non-Advisory";
const EVENT_WINDOW_DAYS = 7;
const MAX_EVENTS = 50;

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
  const filtered = events
    .filter(
      (event) =>
        event.impact === "HIGH" && event.dateUtc >= nowSec - windowDays * 86400
    )
    .slice(-MAX_EVENTS)
    .map((event) => {
      const isFuture = event.dateUtc > nowSec;
      return {
        ...event,
        isFuture,
        actual: isFuture ? null : event.actual,
        isSimulated: isFuture ? true : event.isSimulated,
      };
    });

  // Urutkan berdasarkan jadwal terdekat: mendatang paling cepat dulu, lalu rilis terbaru.
  const upcoming = filtered
    .filter((e) => e.isFuture)
    .sort((a, b) => a.dateUtc - b.dateUtc);
  const released = filtered
    .filter((e) => !e.isFuture)
    .sort((a, b) => b.dateUtc - a.dateUtc);
  const ordered = [...upcoming, ...released];

  return NextResponse.json({
    status: "ok",
    count: ordered.length,
    events: ordered,
    disclaimer: DISCLAIMER,
  });
}
