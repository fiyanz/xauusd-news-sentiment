/**
 * Module domain pipeline: trigger sync macro-sentiment (POST, token-gated).
 * Menggunakan SentimentPeerPort agar bisa di-inject adapter in-memory saat tes.
 */
import type { FastifyPluginAsync } from "fastify";
import { queryPipelineRunsFromDb } from "@repo/database";
import { createHttpSentimentPeer, type SentimentPeerPort } from "@repo/financial-clients";
import { verifyPipelineToken } from "./pipeline-auth.js";

const pipelineRoutes: FastifyPluginAsync<{ sentimentPeer?: SentimentPeerPort }> = async (
  fastify,
  { sentimentPeer: injectedPeer }
) => {
  const sentimentPeer = injectedPeer ?? createHttpSentimentPeer();

  fastify.get<{ Querystring: { limit?: string } }>(
    "/api/v1/pipeline/runs",
    async (request, reply) => {
      const rawLimit = request.query?.limit;
      const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : 20;
      try {
        const rows = await queryPipelineRunsFromDb(
          Number.isFinite(parsedLimit) ? parsedLimit : 20
        );
        const runs = rows.map((r) => ({
          id: r.id,
          runType: r.runType,
          triggerSource: r.triggerSource,
          status: r.status,
          startedAt: r.startedAt,
          finishedAt: r.finishedAt,
          durationMs: r.durationMs,
          summaryJson: r.summaryJson,
          hasError: Boolean(r.errorMessage),
        }));
        return {
          status: "ok",
          count: runs.length,
          runs,
        };
      } catch (err) {
        request.log.error(err, "Gagal query pipeline_runs dari PostgreSQL");
        return reply.status(503).send({
          status: "unavailable",
          count: 0,
          runs: [],
          reason: "Riwayat pipeline sementara tidak tersedia.",
        });
      }
    }
  );

  fastify.post("/api/v1/pipeline/sync", async (request, reply) => {
    if (!verifyPipelineToken(request, reply)) {
      return;
    }

    const res = await sentimentPeer.triggerSync({ timeoutMs: 10_000 });
    if (res.state === "already_running") {
      return reply.status(409).send({
        statusCode: 409,
        error: "Conflict",
        message: "Pipeline sync already in progress.",
        timestamp: new Date().toISOString(),
      });
    }
    if (res.state === "dispatched") {
      return {
        status: "sync_dispatched",
        message: "Automated macro-sentiment pipeline sync triggered in background.",
        timestamp: new Date().toISOString(),
      };
    }

    return reply.status(503).send({
      statusCode: 503,
      status: "unavailable",
      error: "Service Unavailable",
      reason: res.reason ?? `Sentiment service tidak bisa dihubungi di ${sentimentPeer.baseUrl}.`,
      timestamp: new Date().toISOString(),
    });
  });
};

export default pipelineRoutes;
