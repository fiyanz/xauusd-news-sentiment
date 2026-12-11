/**
 * Module domain analytics: event study per rilis + macro-sentiment terbaru.
 * Menggunakan SentimentPeerPort (HTTP produksi / In-Memory tes) tanpa
 * konstanta URL module-level atau fetch mentah berulang.
 */
import type { FastifyPluginAsync } from "fastify";
import {
  queryEventForecastHistoryFromDb,
  queryLatestEventForecastsFromDb,
  queryLatestModelEvaluationFromDb,
} from "@repo/database";
import {
  createHttpSentimentPeer,
  type FinancialClient,
  type SentimentPeerPort,
} from "@repo/financial-clients";
import { runEventStudy } from "@repo/core-analytics";
import { COMPLIANCE_DISCLAIMER_FR10 } from "@repo/types";
import {
  createPrefetchedStudyCandleDbPort,
  fetchEventStudyCandlesFromDb,
} from "../market/study-candles.js";
import { verifyPipelineToken } from "./pipeline-auth.js";

const DEFAULT_FAST_REFRESH_COOLDOWN_MS = 30_000;

const analyticsRoutes: FastifyPluginAsync<{
  client: FinancialClient;
  sentimentPeer?: SentimentPeerPort;
  fastRefreshCooldownMs?: number;
}> = async (fastify, { client, sentimentPeer: injectedPeer, fastRefreshCooldownMs }) => {
  const sentimentPeer = injectedPeer ?? createHttpSentimentPeer();
  const cooldownMs = fastRefreshCooldownMs ?? DEFAULT_FAST_REFRESH_COOLDOWN_MS;
  const dbFirst = process.env.STATELESS_DB_FIRST === "true";
  let lastFastRefreshAtMs = 0;

  async function resolveDbFirstOrPeer<TDb, TPeer = TDb>(
    fromDb: () => Promise<TDb | null>,
    fromPeer: () => Promise<TPeer | null>
  ): Promise<{ value: TDb | TPeer; source: "postgres" | "sentiment" } | null> {
    if (dbFirst) {
      const dbVal = await fromDb().catch(() => null);
      if (dbVal !== null) return { value: dbVal, source: "postgres" };
      const peerVal = await fromPeer();
      return peerVal !== null ? { value: peerVal, source: "sentiment" } : null;
    }
    const peerVal = await fromPeer();
    if (peerVal !== null) return { value: peerVal, source: "sentiment" };
    const dbVal = await fromDb().catch(() => null);
    return dbVal !== null ? { value: dbVal, source: "postgres" } : null;
  }

  fastify.get<{ Params: { eventCode: string } }>(
    "/api/v1/analytics/event-study/:eventCode",
    async (request) => {
      const studyDb = createPrefetchedStudyCandleDbPort();
      const report = await runEventStudy(request.params.eventCode, {
        candles: {
          fetchCandlesUpTo: (endUtc, limit) => fetchEventStudyCandlesFromDb(endUtc, limit, studyDb),
        },
        calendar: { fetchReleases: () => client.fetchEconomicCalendar() },
      });

      if (report.dataQuality.totalEvents === 0) {
        return {
          eventCode: report.eventCode,
          status: report.status,
          reason: report.reason,
          surprise: null,
          reactions: [],
          aggregatedStats: null,
          historicalLogs: [],
          disclaimer: COMPLIANCE_DISCLAIMER_FR10,
        };
      }

      return {
        eventCode: report.eventCode,
        status: report.status,
        reason: report.reason,
        surprise: report.surprise,
        reactions: report.reactions,
        aggregatedStats: report.aggregatedStats,
        historicalLogs: report.historicalLogs,
        dataQuality: report.dataQuality,
        disclaimer: COMPLIANCE_DISCLAIMER_FR10,
      };
    }
  );

  fastify.get("/api/v1/analytics/macro-sentiment/latest", async () => {
    const resolved = await resolveDbFirstOrPeer(
      () => queryLatestModelEvaluationFromDb("latest_prediction"),
      () => sentimentPeer.getPrediction({ timeoutMs: 20_000 })
    );
    if (resolved) {
      return {
        ...resolved.value,
        status: "ok",
        ...(resolved.source === "postgres" ? { source: "postgres" } : {}),
        disclaimer: COMPLIANCE_DISCLAIMER_FR10,
      };
    }

    return {
      status: "unavailable",
      reason:
        "Prediksi sentiment belum tersedia — sentiment service tidak merespons atau pipeline belum dijalankan.",
      model_champion: null,
      current_price: null,
      prediction_horizon: null,
      predicted_return_pct: null,
      predicted_target_price: null,
      predicted_pips_delta: null,
      signal: null,
      sentiment_label: null,
      confidence_pct: null,
      macro_drivers: null,
      disclaimer: COMPLIANCE_DISCLAIMER_FR10,
    };
  });

  fastify.get("/api/v1/analytics/significance", async () => {
    const resolved = await resolveDbFirstOrPeer(
      () => queryLatestModelEvaluationFromDb("significance"),
      () => sentimentPeer.getSignificance({ timeoutMs: 12_000 })
    );
    if (resolved) {
      return {
        status: "ok",
        significance: resolved.value,
        ...(resolved.source === "postgres" ? { source: "postgres" } : {}),
        disclaimer: COMPLIANCE_DISCLAIMER_FR10,
      };
    }

    return {
      status: "unavailable",
      reason: "Laporan signifikansi model belum tersedia dari sentiment service.",
      significance: null,
      disclaimer: COMPLIANCE_DISCLAIMER_FR10,
    };
  });

  fastify.get("/api/v1/analytics/event-forecasts", async () => {
    const resolved = await resolveDbFirstOrPeer(
      () => queryLatestEventForecastsFromDb(),
      () => sentimentPeer.getEventForecasts({ timeoutMs: 12_000 })
    );
    if (resolved) {
      return {
        ...resolved.value,
        status: "ok",
        disclaimer: COMPLIANCE_DISCLAIMER_FR10,
      };
    }

    return {
      status: "unavailable",
      reason: "Proyeksi event makro mendatang belum tersedia dari sentiment service.",
      forecasts: [],
      next_primary_event: null,
      scoreboard: null,
      disclaimer: COMPLIANCE_DISCLAIMER_FR10,
    };
  });

  fastify.get<{
    Querystring: { event_code?: string; release_date?: string; limit?: string };
  }>("/api/v1/analytics/event-forecasts/history", async (request, reply) => {
    const q = request.query ?? {};
    const parsedLimit = q.limit ? Number.parseInt(q.limit, 10) : 50;
    try {
      const records = await queryEventForecastHistoryFromDb({
        eventCode: q.event_code,
        releaseDate: q.release_date,
        limit: Number.isFinite(parsedLimit) ? parsedLimit : 50,
      });
      return {
        status: "ok",
        count: records.length,
        records,
        disclaimer: COMPLIANCE_DISCLAIMER_FR10,
      };
    } catch (err) {
      request.log.error(err, "Gagal query histori event forecasts dari PostgreSQL");
      return reply.status(503).send({
        status: "unavailable",
        count: 0,
        records: [],
        reason: "Histori proyeksi event sementara tidak tersedia.",
        disclaimer: COMPLIANCE_DISCLAIMER_FR10,
      });
    }
  });

  fastify.get<{ Params: { eventCode: string } }>(
    "/api/v1/analytics/event-forecasts/:eventCode",
    async (request, reply) => {
      const res = await sentimentPeer.getEventForecastByCode(request.params.eventCode, {
        timeoutMs: 12_000,
      });
      if (res.ok) {
        return {
          ...res.data,
          status: "ok",
          disclaimer: COMPLIANCE_DISCLAIMER_FR10,
        };
      }

      try {
        const dbPayload = await queryLatestEventForecastsFromDb();
        if (dbPayload) {
          let code = request.params.eventCode.trim().toLowerCase();
          if (code === "core_pce") code = "pce";
          const matched = dbPayload.forecasts.find(
            (fc) => String(fc.event_code ?? "").toLowerCase() === code
          );
          if (matched) {
            return {
              status: "ok",
              generated_at_utc: dbPayload.generated_at_utc,
              forecast: matched,
              source: "postgres",
              disclaimer: COMPLIANCE_DISCLAIMER_FR10,
            };
          }
        }
      } catch {
        // Lanjut kembalikan status peer jika fallback DB gagal.
      }

      return reply.status(res.status).send({
        ...(res.payload ?? { reason: res.reason }),
        status: "unavailable",
        disclaimer: COMPLIANCE_DISCLAIMER_FR10,
      });
    }
  );

  fastify.get("/api/v1/analytics/event-evaluation", async () => {
    const resolved = await resolveDbFirstOrPeer(
      () => queryLatestModelEvaluationFromDb("event_walk_forward"),
      () => sentimentPeer.getEventEvaluation({ timeoutMs: 12_000 })
    );
    if (resolved) {
      return {
        ...resolved.value,
        status: "ok",
        ...(resolved.source === "postgres" ? { source: "postgres" } : {}),
        disclaimer: COMPLIANCE_DISCLAIMER_FR10,
      };
    }

    return {
      status: "unavailable",
      reason: "Evaluasi OOS walk-forward event forecaster belum tersedia.",
      events: null,
      disclaimer: COMPLIANCE_DISCLAIMER_FR10,
    };
  });

  fastify.get<{
    Querystring: {
      dataset?: string;
      source?: string;
      event_code?: string;
      format?: string;
      limit?: string;
    };
  }>("/api/v1/analytics/event-archive", async (request, reply) => {
    const q = request.query ?? {};
    const dataset = q.dataset === "xau" ? "xau" : "macro";
    const format = q.format === "csv" ? "csv" : "json";

    const res = await sentimentPeer.getEventArchive({
      dataset,
      source: q.source ?? "all",
      eventCode: q.event_code ?? "all",
      format,
      limit: q.limit ?? "500",
      timeoutMs: 10_000,
    });

    if (res.ok) {
      if (format === "csv" && typeof res.data === "string") {
        return reply
          .header("Content-Type", "text/csv; charset=utf-8")
          .header("Content-Disposition", `attachment; filename="${dataset}_pred_vs_actual.csv"`)
          .send(res.data);
      }
      if (typeof res.data === "object") {
        return {
          ...res.data,
          disclaimer: COMPLIANCE_DISCLAIMER_FR10,
        };
      }
    }

    return reply.status(res.ok ? 503 : res.status).send({
      status: "unavailable",
      reason: res.ok ? "Arsip Prediksi vs Aktual belum tersedia." : res.reason,
      disclaimer: COMPLIANCE_DISCLAIMER_FR10,
    });
  });

  fastify.post<{ Querystring: { fast?: string } }>(
    "/api/v1/analytics/event-forecasts/refresh",
    async (request, reply) => {
      const fast = !(request.query?.fast === "false" || request.query?.fast === "0");
      if (!fast) {
        if (
          !verifyPipelineToken(
            request,
            reply,
            "PIPELINE_SYNC_TOKEN tidak diset; retrain penuh dinonaktifkan."
          )
        ) {
          return;
        }
      } else {
        const now = Date.now();
        const elapsed = now - lastFastRefreshAtMs;
        if (lastFastRefreshAtMs > 0 && cooldownMs > 0 && elapsed < cooldownMs) {
          return reply.status(429).send({
            status: "rate_limited",
            reason: "Refresh cepat baru saja dijalankan; coba lagi beberapa detik lagi.",
            retryAfterSec: Math.ceil((cooldownMs - elapsed) / 1000),
            disclaimer: COMPLIANCE_DISCLAIMER_FR10,
          });
        }
        lastFastRefreshAtMs = now;
      }

      const res = await sentimentPeer.refreshEventForecasts({
        fast,
        timeoutMs: fast ? 30_000 : 120_000,
      });
      if (res.ok) {
        return {
          ...res.data,
          disclaimer: COMPLIANCE_DISCLAIMER_FR10,
        };
      }
      if (fast && res.status === 503) {
        lastFastRefreshAtMs = 0;
      }
      return reply.status(res.status).send({
        ...(res.payload ?? { reason: res.reason }),
        status: "unavailable",
        disclaimer: COMPLIANCE_DISCLAIMER_FR10,
      });
    }
  );

  fastify.post<{
    Body: {
      title?: string;
      summary?: string;
      current_gold_price?: number;
      articles?: Array<{ title?: string; summary?: string; sentiment_score?: number }>;
    };
  }>("/api/v1/analytics/predict-news", async (request, reply) => {
    const body = request.body ?? {};
    const hasSingle =
      (typeof body.title === "string" && body.title.trim().length > 0) ||
      (typeof body.summary === "string" && body.summary.trim().length > 0);
    const hasList =
      Array.isArray(body.articles) &&
      body.articles.some(
        (a) =>
          (typeof a?.title === "string" && a.title.trim().length > 0) ||
          (typeof a?.summary === "string" && a.summary.trim().length > 0)
      );

    if (!hasSingle && !hasList) {
      return reply.status(400).send({
        status: "unavailable",
        reason: "Minimal isi judul (title) atau ringkasan (summary) berita.",
        disclaimer: COMPLIANCE_DISCLAIMER_FR10,
      });
    }

    const res = await sentimentPeer.predictNews(body, { timeoutMs: 25_000 });
    if (res.ok) {
      return {
        ...res.data,
        disclaimer: COMPLIANCE_DISCLAIMER_FR10,
      };
    }
    return reply.status(res.status).send({
      ...(res.payload ?? { reason: res.reason }),
      status: "unavailable",
      disclaimer: COMPLIANCE_DISCLAIMER_FR10,
    });
  });
};

export default analyticsRoutes;
