import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FinancialClient } from "../src/index.js";
import {
  classifyEventCode,
  clearCalendarCacheForTests,
  isFutureEconomicEvent,
  loadEconomicCalendarFromCsv,
  normalizeCalendarWindow,
} from "../src/calendar-repository.js";

describe("calendar-repository", () => {
  it("mengklasifikasikan kode event makro secara konsisten termasuk PPI & WAGES", () => {
    expect(classifyEventCode("Non-Farm Employment Change")).toBe("NFP");
    expect(classifyEventCode("Core CPI m/m")).toBe("CPI");
    expect(classifyEventCode("Core PCE Price Index m/m")).toBe("PCE");
    expect(classifyEventCode("PPI Final Demand m/m")).toBe("PPI");
    expect(classifyEventCode("FOMC Statement & Federal Funds Rate")).toBe("FOMC");
    expect(classifyEventCode("Advance Gross Domestic Product q/q")).toBe("GDP");
    expect(classifyEventCode("Core Retail Sales m/m")).toBe("RETAIL");
    expect(classifyEventCode("Average Hourly Earnings m/m")).toBe("WAGES");
    expect(classifyEventCode("Weekly Unemployment Claims")).toBe("UNEMPLOYMENT");
    expect(classifyEventCode("ISM Manufacturing PMI")).toBe("PMI");
    expect(classifyEventCode("Treasury Auction Speech")).toBe("NEWS");
  });

  it("menjaga kejujuran isSimulated pada rilis mendatang dan memakai aturan isFuture kanonik", () => {
    clearCalendarCacheForTests();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cal-repo-"));
    const csvPath = path.join(tmpDir, "calendar.csv");
    const nowSec = Math.floor(Date.parse("2026-12-07T12:00:00Z") / 1000);

    const rows = [
      "timestamp_utc,event_name,impact,currency,actual,forecast,previous,historical_std_dev,source,forecast_source,surprise_method,is_simulated",
      // Rilis sudah lewat 1 hari lalu dengan actual nyata
      "2026-12-06T13:30:00Z,Core CPI m/m,HIGH,USD,0.3,0.2,0.2,0.1,forex-factory,consensus,actual-minus-forecast,false",
      // Rilis baru lewat 30 menit lalu, actual masih null -> masih pending/future
      "2026-12-07T11:30:00Z,Advance GDP q/q,HIGH,USD,,2.4,2.1,0.3,forex-factory,consensus,actual-minus-forecast,false",
      // Rilis 5 hari mendatang dengan jadwal resmi (is_simulated=false)
      "2026-12-12T13:30:00Z,Non-Farm Payrolls,HIGH,USD,,185,180,35,bls-schedule,consensus,actual-minus-forecast,false",
      // Rilis placeholder simulasi (is_simulated=true)
      "2026-12-18T19:00:00Z,FOMC Rate Decision,HIGH,USD,,4.5,4.5,0.25,synthetic-placeholder,,schedule,true",
    ].join("\n");

    fs.writeFileSync(csvPath, rows, "utf-8");

    const loaded = loadEconomicCalendarFromCsv({ csvPath, nowSec });
    expect(loaded).toHaveLength(4);
    expect(loaded.map((e) => e.eventCode)).toEqual(["CPI", "GDP", "NFP", "FOMC"]);

    expect(isFutureEconomicEvent({ actual: 0.3, dateUtc: loaded[0]!.dateUtc }, nowSec)).toBe(false);
    expect(isFutureEconomicEvent({ actual: null, dateUtc: loaded[1]!.dateUtc }, nowSec)).toBe(true);
    expect(isFutureEconomicEvent({ actual: null, dateUtc: loaded[2]!.dateUtc }, nowSec)).toBe(true);

    const normalized = normalizeCalendarWindow(loaded, {
      nowSec,
      windowDays: 30,
      impact: "HIGH",
      sort: "upcoming-first",
    });

    expect(normalized.map((e) => e.eventCode)).toEqual(["GDP", "NFP", "FOMC", "CPI"]);
    // Event mendatang nyata tetap isSimulated=false (tidak ditimpa menjadi true)
    expect(normalized[1]!.isFuture).toBe(true);
    expect(normalized[1]!.isSimulated).toBe(false);
    // Event placeholder simulasi tetap isSimulated=true
    expect(normalized[2]!.isFuture).toBe(true);
    expect(normalized[2]!.isSimulated).toBe(true);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("FinancialClient menggunakan calendarDbLoader terlebih dahulu sebelum CSV fallback", async () => {
    const dbClient = new FinancialClient({
      calendarDbLoader: async () => [
        {
          eventCode: "NFP",
          eventName: "Non-Farm Payrolls",
          dateUtc: 1_796_000_000,
          actual: 210,
          forecast: 185,
          previous: 180,
          impact: "HIGH",
          historicalStdDev: 30,
        },
      ],
    });
    const rows = await dbClient.fetchEconomicCalendar();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.eventCode).toBe("NFP");
  });
});
