/**
 * Module domain pipeline: trigger sync macro-sentiment (POST, token-gated).
 * Menggunakan SentimentPeerPort agar bisa di-inject adapter in-memory saat tes.
 */
import type { FastifyPluginAsync } from "fastify";
import { createHttpSentimentPeer, type SentimentPeerPort } from "@repo/financial-clients";

const pipelineRoutes: FastifyPluginAsync<{ sentimentPeer?: SentimentPeerPort }> = async (
  fastify,
  { sentimentPeer: injectedPeer }
) => {
  const sentimentPeer = injectedPeer ?? createHttpSentimentPeer();

  fastify.post("/api/v1/pipeline/sync", async (request, reply) => {
    const syncToken = process.env.PIPELINE_SYNC_TOKEN || "";
    if (!syncToken) {
      return reply.status(503).send({
        statusCode: 503,
        status: "disabled",
        error: "Service Unavailable",
        reason:
          "PIPELINE_SYNC_TOKEN tidak diset; endpoint sync dinonaktifkan untuk mencegah penyalahgunaan.",
        timestamp: new Date().toISOString(),
      });
    }

    const rawToken = request.headers["x-pipeline-token"];
    const providedToken = Array.isArray(rawToken) ? undefined : rawToken;
    if (providedToken !== syncToken) {
      return reply.status(401).send({
        statusCode: 401,
        status: "unauthorized",
        error: "Unauthorized",
        reason: "Header x-pipeline-token tidak valid.",
        timestamp: new Date().toISOString(),
      });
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
