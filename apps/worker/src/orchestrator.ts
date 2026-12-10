/**
 * WorkerOrchestrator — inti deep orkestrasi ingestion worker (tanpa timer atau
 * I/O global saat di-import). Menyatukan siklus `runFullCycle`, `runTailCycle`,
 * dan `syncEventStudies` lewat port injeksi agar mudah diuji deterministik.
 */
import { runEventStudy, type EventStudyReport } from "@repo/core-analytics";
import type { EconomicCalendarRaw } from "@repo/financial-clients";
import type { COTReport, OHLCV } from "@repo/types";

export interface CollectionLogInput {
  sourceName: string;
  jobType: string;
  status: "SUCCESS" | "PARTIAL" | "FAILED";
  rowsInserted: number;
  executionMs: number;
  errorLog?: string | null;
}

export interface WorkerOrchestratorPorts {
  syncDerivCandles(): Promise<{ filled: number; skipped: boolean }>;
  fetchEconomicCalendar(): Promise<EconomicCalendarRaw[]>;
  fetchLatestCOTReport(): Promise<COTReport | null>;
  refreshCalendarOnService(): Promise<boolean>;
  syncSentimentPipeline(): Promise<{ status: "SUCCESS" | "FAILED"; error?: string }>;
  ingestNewsCorpus(): Promise<{ inserted: number }>;
  triggerAgentAutoBriefing(
    triggerSource: "auto_news" | "pre_event",
    headlineContext: string
  ): Promise<void>;
  fetchStudyCandlesUpTo(
    endUtc: number,
    limit: number
  ): Promise<Array<OHLCV & { isSimulated?: boolean }>>;
  persistEventStudy(report: EventStudyReport): Promise<{ releases: number; reactions: number }>;
  logCollectionRun(entry: CollectionLogInput): Promise<void>;
  writeHeartbeat(): void;
  syncOpenTrades?: () => Promise<{ synced: boolean }>;
  statelessDbOnly?: boolean;
  nowMs?: () => number;
  calendarRefreshCooldownMs?: number;
  logger?: Pick<Console, "log" | "warn" | "error">;
}

export interface EventStudySyncResult {
  codesProcessed: number;
  rowsPersisted: number;
  errors: number;
}

export interface WorkerOrchestrator {
  syncEventStudies(releases: EconomicCalendarRaw[]): Promise<EventStudySyncResult>;
  runFullCycle(): Promise<void>;
  runTailCycle(): Promise<void>;
}

const DEFAULT_CALENDAR_REFRESH_COOLDOWN_MS = 15 * 60 * 1000;

export function createWorkerOrchestrator(ports: WorkerOrchestratorPorts): WorkerOrchestrator {
  const nowMs = ports.nowMs ?? (() => Date.now());
  const cooldownMs = ports.calendarRefreshCooldownMs ?? DEFAULT_CALENDAR_REFRESH_COOLDOWN_MS;
  const logger = ports.logger ?? console;
  const statelessDbOnly = Boolean(ports.statelessDbOnly);
  let lastCalendarRefreshAt = 0;

  async function refreshCalendarIfPendingRelease(
    releases: EconomicCalendarRaw[]
  ): Promise<{ releases: EconomicCalendarRaw[]; refreshed: boolean }> {
    if (statelessDbOnly) return { releases, refreshed: false };
    const nowSec = Math.floor(nowMs() / 1000);
    const cutoffSec = nowSec - 14 * 86400;
    const hasPending = releases.some(
      (r) =>
        r.impact === "HIGH" &&
        r.dateUtc <= nowSec &&
        r.dateUtc >= cutoffSec &&
        r.actual === null
    );
    if (!hasPending) return { releases, refreshed: false };

    const now = nowMs();
    if (lastCalendarRefreshAt > 0 && now - lastCalendarRefreshAt < cooldownMs) {
      return { releases, refreshed: false };
    }
    lastCalendarRefreshAt = now;

    try {
      const ok = await ports.refreshCalendarOnService();
      if (ok) {
        const fresh = await ports.fetchEconomicCalendar();
        logger.log(
          `[Worker] Kalender ekonomi & cascade Pre-Event Forecaster di-refresh pasca-rilis (${fresh.length} events).`
        );
        return { releases: fresh, refreshed: true };
      }
      logger.warn("[Worker] Refresh kalender di sentiment service mengembalikan status non-ok.");
    } catch (err) {
      logger.warn(
        `[Worker] Gagal POST /calendar/refresh: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    return { releases, refreshed: false };
  }

  /**
   * Siklus event-study tunggal untuk jalur penuh maupun jalur tail:
   * tidak pernah menelan error secara diam-diam dan selalu menulis collection_logs.
   */
  async function syncEventStudies(releases: EconomicCalendarRaw[]): Promise<EventStudySyncResult> {
    const started = nowMs();
    const studyCodes = [
      ...new Set(
        releases
          .filter((r) => r.impact === "HIGH" && r.actual !== null)
          .map((r) => r.eventCode)
      ),
    ];

    let totalStudyRows = 0;
    let studyErrors = 0;
    const studyPorts = {
      candles: {
        fetchCandlesUpTo: (endUtc: number, limit: number) =>
          ports.fetchStudyCandlesUpTo(endUtc, limit),
      },
      calendar: { fetchReleases: async () => releases },
    };

    for (const code of studyCodes) {
      try {
        const report = await runEventStudy(code, studyPorts);
        const persisted = await ports.persistEventStudy(report);
        totalStudyRows += persisted.releases + persisted.reactions;
        logger.log(
          `[Worker] Event Study [${code}]: Surprise Z=${report.surprise?.zScore ?? "n/a"}, ` +
            `Consistency=${report.aggregatedStats?.directionalConsistency ?? 0}% | ` +
            `persist ${persisted.releases} rilis + ${persisted.reactions} reaksi`
        );
      } catch (error) {
        studyErrors++;
        logger.warn(
          `[Worker] Event study ${code} gagal: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }

    await ports.logCollectionRun({
      sourceName: "event-study",
      jobType: "EVENT_STUDY",
      status: studyErrors > 0 ? "PARTIAL" : "SUCCESS",
      rowsInserted: totalStudyRows,
      executionMs: nowMs() - started,
      errorLog: studyErrors > 0 ? `${studyErrors} event code gagal` : null,
    });

    return {
      codesProcessed: studyCodes.length,
      rowsPersisted: totalStudyRows,
      errors: studyErrors,
    };
  }

  async function runFullCycle(): Promise<void> {
    const start = nowMs();
    logger.log("[Worker] Starting Scheduled Data Pipeline...");

    try {
      // 0. Candle historis Deriv -> price_candles
      const tDeriv = nowMs();
      try {
        const derivRes = await ports.syncDerivCandles();
        await ports.logCollectionRun({
          sourceName: "deriv-cfd",
          jobType: "CANDLE_GAP_HEAL",
          status: derivRes.skipped ? "PARTIAL" : "SUCCESS",
          rowsInserted: derivRes.filled,
          executionMs: nowMs() - tDeriv,
          errorLog: derivRes.skipped ? "DERIV_APP_ID kosong" : null,
        });
      } catch (error) {
        await ports.logCollectionRun({
          sourceName: "deriv-cfd",
          jobType: "CANDLE_GAP_HEAL",
          status: "FAILED",
          rowsInserted: 0,
          executionMs: nowMs() - tDeriv,
          errorLog: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }

      // 1. Kalender ekonomi (+ refresh bila ada rilis HIGH aktual pending)
      const tCal = nowMs();
      logger.log("[Worker] Fetching economic calendar events...");
      const baseReleases = await ports.fetchEconomicCalendar();
      const { releases } = await refreshCalendarIfPendingRelease(baseReleases);
      logger.log(`[Worker] Synced ${releases.length} economic releases.`);
      await ports.logCollectionRun({
        sourceName: "economic-calendar",
        jobType: "CALENDAR_SYNC",
        status: "SUCCESS",
        rowsInserted: releases.length,
        executionMs: nowMs() - tCal,
      });

      // 2. Event study terpusat
      await syncEventStudies(releases);

      // 3. CFTC COT Report
      const tCot = nowMs();
      const cot = await ports.fetchLatestCOTReport();
      logger.log(
        cot
          ? `[Worker] Synced CFTC COT Report: Net Long Managed Money = ${cot.netPosition} contracts.`
          : "[Worker] CFTC COT Report unavailable (sumber CFTC tidak bisa diakses)."
      );
      await ports.logCollectionRun({
        sourceName: "cftc-cot",
        jobType: "COT_SYNC",
        status: cot ? "SUCCESS" : "FAILED",
        rowsInserted: cot ? 1 : 0,
        executionMs: nowMs() - tCot,
        errorLog: cot ? null : "sumber CFTC tidak bisa diakses",
      });

      // 4 & 5. Pipeline ML berat & ingest JSONL hanya berjalan bila bukan mode statelessDbOnly
      if (statelessDbOnly) {
        logger.log(
          "[Worker] Mode WORKER_STATELESS_DB_ONLY aktif — skip /sync & ingestNewsCorpus file lokal."
        );
        const nowSec = Math.floor(nowMs() / 1000);
        const upcomingHigh = releases.find(
          (r) => r.impact === "HIGH" && r.dateUtc > nowSec && r.dateUtc - nowSec <= 4 * 3600
        );
        if (upcomingHigh) {
          await ports.triggerAgentAutoBriefing(
            "pre_event",
            `Rilis HIGH-impact ${upcomingHigh.eventCode} (${upcomingHigh.eventName}) dalam ${Math.round((upcomingHigh.dateUtc - nowSec) / 60)} menit.`
          );
        }
      } else {
        // 4. Sentiment Pipeline Sync lewat SentimentPeerPort
        const tSent = nowMs();
        logger.log("[Worker] Running Macro-Sentiment Pipeline Sync (HTTP)...");
        const sentRes = await ports.syncSentimentPipeline();
        await ports.logCollectionRun({
          sourceName: "sentiment-service",
          jobType: "SENTIMENT_SYNC",
          status: sentRes.status,
          rowsInserted: sentRes.status === "SUCCESS" ? 1 : 0,
          executionMs: nowMs() - tSent,
          errorLog: sentRes.error ?? null,
        });

        // 5. Ingest corpus berita + auto-briefing
        const tNews = nowMs();
        try {
          const newsRes = await ports.ingestNewsCorpus();
          await ports.logCollectionRun({
            sourceName: "news-corpus",
            jobType: "NEWS_INGEST",
            status: "SUCCESS",
            rowsInserted: newsRes.inserted,
            executionMs: nowMs() - tNews,
          });

          const nowSec = Math.floor(nowMs() / 1000);
          const upcomingHigh = releases.find(
            (r) => r.impact === "HIGH" && r.dateUtc > nowSec && r.dateUtc - nowSec <= 4 * 3600
          );
          if (upcomingHigh) {
            await ports.triggerAgentAutoBriefing(
              "pre_event",
              `Rilis HIGH-impact ${upcomingHigh.eventCode} (${upcomingHigh.eventName}) dalam ${Math.round((upcomingHigh.dateUtc - nowSec) / 60)} menit.`
            );
          } else if (newsRes.inserted > 0) {
            await ports.triggerAgentAutoBriefing(
              "auto_news",
              `${newsRes.inserted} artikel berita XAU/USD baru teringest oleh worker.`
            );
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          logger.warn(`[Worker] Ingest news corpus gagal: ${msg}`);
          await ports.logCollectionRun({
            sourceName: "news-corpus",
            jobType: "NEWS_INGEST",
            status: "FAILED",
            rowsInserted: 0,
            executionMs: nowMs() - tNews,
            errorLog: msg,
          });
        }
      }

      // 6. Sinkronisasi posisi Deriv Demo terbuka -> DB agar SL/TP tertutup otomatis
      if (ports.syncOpenTrades) {
        await ports.syncOpenTrades().catch((err) => {
          logger.warn(
            `[Worker] Sync posisi Deriv gagal: ${err instanceof Error ? err.message : String(err)}`
          );
        });
      }

      logger.log(`[Worker] Ingestion Pipeline Finished Successfully in ${nowMs() - start}ms.\n`);
    } catch (err) {
      logger.error("[Worker] Pipeline Failed:", err);
    } finally {
      ports.writeHeartbeat();
    }
  }

  async function runTailCycle(): Promise<void> {
    try {
      await ports.syncDerivCandles();
      const baseReleases = await ports.fetchEconomicCalendar().catch((err) => {
        logger.warn(
          `[Worker] Tail calendar load gagal: ${err instanceof Error ? err.message : String(err)}`
        );
        return [] as EconomicCalendarRaw[];
      });
      const { releases, refreshed } = await refreshCalendarIfPendingRelease(baseReleases);
      if (refreshed) {
        await syncEventStudies(releases);
      }
      if (ports.syncOpenTrades) {
        await ports.syncOpenTrades().catch((err) => {
          logger.warn(
            `[Worker] Tail sync posisi Deriv gagal: ${err instanceof Error ? err.message : String(err)}`
          );
        });
      }
      ports.writeHeartbeat();
    } catch (err) {
      logger.warn(
        `[Worker] Fast candle tail sync gagal: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  return {
    syncEventStudies,
    runFullCycle,
    runTailCycle,
  };
}
