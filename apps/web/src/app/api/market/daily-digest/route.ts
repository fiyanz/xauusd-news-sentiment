import { NextResponse } from "next/server";
import { loadCalendarEvents } from "@/lib/calendar-loader";
import { getCandles } from "@/lib/candle-cache";
import { apiBaseUrl } from "@/lib/paths";

export const dynamic = "force-dynamic";

const DISCLAIMER = "FR-10: Murni Analisis Informasi Riset • Bukan Sinyal Trading Otomatis";

interface RawCandle {
  timestampUtc: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

interface CotReportPayload {
  reportDate: string;
  nonCommercialLong: number;
  nonCommercialShort: number;
  netPosition: number;
  changeNet: number;
}

export async function GET() {
  const today = new Date().toISOString().slice(0, 10);
  const nowSec = Math.floor(Date.now() / 1000);

  // 1. Candle 1H 7 hari terakhir — utamakan Deriv CFD DB via API internal agar selaras dengan chart.
  let candles: RawCandle[] = [];
  let candleSource = "unavailable";
  try {
    const res = await fetch(`${apiBaseUrl()}/api/v1/market/xauusd/candles?tf=1h&limit=168`, {
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      const json = (await res.json()) as { data?: RawCandle[]; source?: string };
      if (Array.isArray(json.data) && json.data.length > 0) {
        candles = json.data;
        candleSource = json.source || "deriv-cfd";
      }
    }
  } catch {}

  if (candles.length === 0) {
    const fallback = await getCandles("1h", 168);
    if (fallback.data.length > 0) {
      candles = fallback.data;
      candleSource = fallback.source;
    }
  }

  // 2. Kalender makro 14 hari terakhir + jadwal mendatang, diurutkan event terdekat dulu.
  const rawCalendar = loadCalendarEvents()
    .filter((ev) => ev.impact === "HIGH" && ev.dateUtc >= nowSec - 14 * 86400)
    .map((ev) => {
      const isFuture = ev.dateUtc > nowSec;
      return {
        ...ev,
        isFuture,
        actual: isFuture ? null : ev.actual,
        isSimulated: isFuture ? true : ev.isSimulated,
      };
    });
  const upcomingCal = rawCalendar
    .filter((ev) => ev.isFuture)
    .sort((a, b) => a.dateUtc - b.dateUtc);
  const releasedCal = rawCalendar
    .filter((ev) => !ev.isFuture)
    .sort((a, b) => b.dateUtc - a.dateUtc);
  const calendar = [...upcomingCal, ...releasedCal].slice(0, 10);

  // 3. Posisi institusional CFTC COT.
  let cotReport: CotReportPayload | null = null;
  let cotSource: string | null = null;
  try {
    const cotRes = await fetch(`${apiBaseUrl()}/api/v1/reports/cot/latest`, {
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
    if (cotRes.ok) {
      const cotJson = (await cotRes.json()) as {
        status?: string;
        report?: CotReportPayload;
        source?: string;
      };
      if (cotJson.status === "ok" && cotJson.report) {
        cotReport = cotJson.report;
        cotSource = cotJson.source ?? "cftc.gov/dea/newcot/deafut.txt";
      }
    }
  } catch {}

  if (candles.length === 0) {
    return NextResponse.json({
      date: today,
      status: "unavailable",
      reason: "Data candle XAU/USD tidak tersedia saat ini.",
      priceSummary: null,
      calendarEvents: calendar,
      cotReport,
      cotSource,
      markdownContent: null,
      disclaimer: DISCLAIMER,
    });
  }

  const first = candles[0]!;
  const last = candles[candles.length - 1]!;
  const high7d = Math.max(...candles.map((c) => c.high));
  const low7d = Math.min(...candles.map((c) => c.low));
  const changePct7d = ((last.close - first.open) / first.open) * 100;
  const latestTimeIso = new Date(last.timestampUtc * 1000).toISOString();
  const sourceLabel =
    candleSource === "deriv-cfd"
      ? "Deriv CFD Live (XAU/USD Spot)"
      : "Dataset Historis CSV (H1)";

  const priceSummary = {
    latestClose: Number(last.close.toFixed(2)),
    latestTimeUtc: latestTimeIso,
    open7d: Number(first.open.toFixed(2)),
    low7d: Number(low7d.toFixed(2)),
    high7d: Number(high7d.toFixed(2)),
    changePct7d: Number(changePct7d.toFixed(2)),
    source: candleSource,
    sourceLabel,
    candleCount: candles.length,
  };

  const mdLines: string[] = [
    `# Ringkasan Harian Pasar Emas (XAU/USD) — ${today}`,
    "",
    `> Sumber harga: ${sourceLabel}.`,
    "",
    "## 1. Pergerakan Harga (7 hari terakhir)",
    `- Harga penutupan terakhir: $${priceSummary.latestClose.toFixed(2)} (${latestTimeIso.replace("T", " ").slice(0, 16)} UTC)`,
    `- Rentang 7 hari: $${priceSummary.low7d.toFixed(2)} – $${priceSummary.high7d.toFixed(2)}`,
    `- Perubahan 7 hari: ${priceSummary.changePct7d >= 0 ? "+" : ""}${priceSummary.changePct7d.toFixed(2)}%`,
    "",
    "## 2. Kalender Ekonomi (rilis terbaru & terjadwal)",
  ];

  if (calendar.length === 0) {
    mdLines.push("- Tidak ada agenda rilis utama dalam jendela ini.");
  } else {
    for (const ev of calendar) {
      if (ev.isFuture || ev.actual === null) {
        mdLines.push(`- ${ev.dateStr} ${ev.timeUtcStr} — ${ev.eventName}: Terjadwal (belum rilis)`);
      } else {
        mdLines.push(
          `- ${ev.dateStr} ${ev.timeUtcStr} — ${ev.eventName}: Aktual ${ev.actual}${
            ev.previous !== null ? ` (sebelumnya ${ev.previous})` : ""
          }`
        );
      }
    }
  }

  mdLines.push("", "## 3. Posisi Institusional CFTC COT");
  if (cotReport) {
    mdLines.push(`- Tanggal laporan: ${cotReport.reportDate}`);
    mdLines.push(
      `- Non-komersial Long / Short: ${cotReport.nonCommercialLong.toLocaleString("id-ID")} / ${cotReport.nonCommercialShort.toLocaleString("id-ID")} kontrak`
    );
    mdLines.push(
      `- Net non-komersial: ${cotReport.netPosition >= 0 ? "+" : ""}${cotReport.netPosition.toLocaleString("id-ID")} kontrak`
    );
    mdLines.push(
      `- Perubahan mingguan: ${cotReport.changeNet >= 0 ? "+" : ""}${cotReport.changeNet.toLocaleString("id-ID")} kontrak`
    );
  } else {
    mdLines.push("- Data CFTC COT tidak tersedia saat ini.");
  }

  mdLines.push("", `_${DISCLAIMER}_`);

  return NextResponse.json({
    date: today,
    status: "ok",
    priceSummary,
    calendarEvents: calendar,
    cotReport,
    cotSource,
    markdownContent: mdLines.join("\n"),
    disclaimer: DISCLAIMER,
  });
}
