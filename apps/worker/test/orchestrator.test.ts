import { describe, expect, it, vi } from "vitest";
import {
  createInMemorySentimentPeer,
  runSentimentSyncAndWait,
  type EconomicCalendarRaw,
} from "@repo/financial-clients";
import {
  createWorkerOrchestrator,
  type CollectionLogInput,
  type WorkerOrchestratorPorts,
} from "../src/orchestrator.js";

function makeBasePorts(
  overrides: Partial<WorkerOrchestratorPorts> = {}
): WorkerOrchestratorPorts & {
  logs: CollectionLogInput[];
  warns: string[];
  briefings: Array<{ triggerSource: string; headlineContext: string }>;
  getHeartbeats(): number;
} {
  const logs: CollectionLogInput[] = [];
  const warns: string[] = [];
  const briefings: Array<{ triggerSource: string; headlineContext: string }> = [];
  let heartbeats = 0;

  const baseReleases: EconomicCalendarRaw[] = [
    {
      eventCode: "CPI",
      eventName: "Core CPI m/m",
      dateUtc: 1_795_000_000,
      actual: 0.3,
      forecast: 0.2,
      previous: 0.2,
      impact: "HIGH",
      historicalStdDev: 0.1,
    },
  ];

  const peer = createInMemorySentimentPeer({
    syncStatusSequence: [{ running: false, last_result: "ok" }],
    prediction: { signal: "NEUTRAL", sentiment_label: "Neutral", predicted_target_price: 4200, predicted_pips_delta: 0 },
  });

  const ports: WorkerOrchestratorPorts = {
    syncDerivCandles: async () => ({ filled: 4, skipped: false }),
    fetchEconomicCalendar: async () => baseReleases,
    fetchLatestCOTReport: async () => ({
      id: "00000000-0000-5000-8000-000000000001",
      reportDate: "2026-12-01",
      nonCommercialLong: 250000,
      nonCommercialShort: 60000,
      netPosition: 190000,
      changeNet: 5000,
    }),
    refreshCalendarOnService: async () => {
      const r = await peer.refreshCalendar();
      return r.ok;
    },
    syncSentimentPipeline: () =>
      runSentimentSyncAndWait(peer, {
        pollIntervalMs: 1,
        sleep: async () => {},
        logger: { log: () => {}, warn: () => {} },
      }),
    ingestNewsCorpus: async () => ({ inserted: 3 }),
    triggerAgentAutoBriefing: async (triggerSource, headlineContext) => {
      briefings.push({ triggerSource, headlineContext });
    },
    fetchStudyCandlesUpTo: async () => [],
    persistEventStudy: async () => ({ releases: 1, reactions: 3 }),
    logCollectionRun: async (entry) => {
      logs.push(entry);
    },
    writeHeartbeat: () => {
      heartbeats++;
    },
    nowMs: () => 1_796_000_000_000,
    logger: {
      log: () => {},
      warn: (msg: unknown) => warns.push(String(msg)),
      error: () => {},
    },
    ...overrides,
  };

  return Object.assign(ports, {
    logs,
    warns,
    briefings,
    getHeartbeats: () => heartbeats,
  });
}

describe("WorkerOrchestrator (Candidate #5)", () => {
  it("menjalankan siklus penuh end-to-end dengan port in-memory tanpa I/O atau timer global", async () => {
    const ports = makeBasePorts();
    const orch = createWorkerOrchestrator(ports);

    await orch.runFullCycle();

    expect(ports.logs.map((l) => l.jobType)).toEqual([
      "CANDLE_GAP_HEAL",
      "CALENDAR_SYNC",
      "EVENT_STUDY",
      "COT_SYNC",
      "SENTIMENT_SYNC",
      "NEWS_INGEST",
    ]);
    expect(ports.logs.every((l) => l.status === "SUCCESS")).toBe(true);
    expect(ports.briefings).toHaveLength(1);
    expect(ports.briefings[0]!.triggerSource).toBe("auto_news");
    expect(ports.getHeartbeats()).toBe(1);
  });

  it("siklus tail memicu refresh kalender + event study terpadu saat rilis pending terisi", async () => {
    const nowSec = 1_796_000_000;
    const staleReleases: EconomicCalendarRaw[] = [
      {
        eventCode: "NFP",
        eventName: "Non-Farm Payrolls",
        dateUtc: nowSec - 1800,
        actual: null,
        forecast: 185,
        previous: 180,
        impact: "HIGH",
        historicalStdDev: 30,
      },
    ];
    const freshReleases: EconomicCalendarRaw[] = [
      {
        ...staleReleases[0]!,
        actual: 210,
      },
    ];

    const fetchCalendar = vi
      .fn<() => Promise<EconomicCalendarRaw[]>>()
      .mockResolvedValueOnce(staleReleases)
      .mockResolvedValueOnce(freshReleases);

    const ports = makeBasePorts({ fetchEconomicCalendar: fetchCalendar });
    const orch = createWorkerOrchestrator(ports);

    await orch.runTailCycle();

    expect(fetchCalendar).toHaveBeenCalledTimes(2);
    expect(ports.logs).toHaveLength(1);
    expect(ports.logs[0]!.jobType).toBe("EVENT_STUDY");
    expect(ports.logs[0]!.rowsInserted).toBe(4);
    expect(ports.getHeartbeats()).toBe(1);
  });

  it("syncEventStudies mencatat error per kode & status PARTIAL tanpa silent catch", async () => {
    const ports = makeBasePorts({
      persistEventStudy: async () => {
        throw new Error("DB constraint gagal");
      },
    });
    const orch = createWorkerOrchestrator(ports);

    const res = await orch.syncEventStudies([
      {
        eventCode: "CPI",
        eventName: "Core CPI m/m",
        dateUtc: 1_795_000_000,
        actual: 0.3,
        forecast: 0.2,
        previous: 0.2,
        impact: "HIGH",
        historicalStdDev: 0.1,
      },
    ]);

    expect(res.errors).toBe(1);
    expect(ports.warns.some((w) => w.includes("DB constraint gagal"))).toBe(true);
    expect(ports.logs[0]!.status).toBe("PARTIAL");
    expect(ports.logs[0]!.errorLog).toContain("1 event code gagal");
  });

  it("mode statelessDbOnly tetap memicu syncSentimentPipeline & refreshCalendarOnService, hanya melewati ingestNewsCorpus lokal", async () => {
    const syncSentiment = vi.fn(async () => ({ status: "SUCCESS" as const }));
    const ingestNews = vi.fn(async () => ({ inserted: 5 }));
    const refreshCal = vi.fn(async () => true);
    const syncTrades = vi.fn(async () => ({ synced: true }));

    const ports = makeBasePorts({
      statelessDbOnly: true,
      calendarRefreshCooldownMs: 0,
      syncSentimentPipeline: syncSentiment,
      ingestNewsCorpus: ingestNews,
      refreshCalendarOnService: refreshCal,
      syncOpenTrades: syncTrades,
      fetchEconomicCalendar: async () => [
        {
          eventCode: "CPI",
          eventName: "Core CPI m/m",
          dateUtc: 1_796_000_000 - 1800,
          actual: null,
          forecast: 0.2,
          previous: 0.2,
          impact: "HIGH",
          historicalStdDev: 0.1,
        },
        {
          eventCode: "CPI",
          eventName: "Core CPI m/m",
          dateUtc: 1_796_000_000 + 1800,
          actual: null,
          forecast: 0.2,
          previous: 0.2,
          impact: "HIGH",
          historicalStdDev: 0.1,
        },
      ],
    });
    const orch = createWorkerOrchestrator(ports);

    await orch.runFullCycle();
    await orch.runTailCycle();

    expect(syncSentiment).toHaveBeenCalledTimes(1);
    expect(ingestNews).not.toHaveBeenCalled();
    expect(refreshCal).toHaveBeenCalledTimes(2);
    expect(syncTrades).toHaveBeenCalledTimes(2);
    expect(ports.logs.map((l) => l.jobType)).toEqual([
      "CANDLE_GAP_HEAL",
      "CALENDAR_SYNC",
      "EVENT_STUDY",
      "COT_SYNC",
      "SENTIMENT_SYNC",
      "EVENT_STUDY",
    ]);
    expect(ports.briefings).toHaveLength(1);
    expect(ports.briefings[0]!.triggerSource).toBe("pre_event");
  });
});
