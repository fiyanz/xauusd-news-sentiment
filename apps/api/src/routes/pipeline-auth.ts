import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Verifikasi header `x-pipeline-token` dengan perbandingan constant-time.
 * Menulis response 503 (token belum diset) atau 401 (token tidak cocok) bila gagal.
 */
export function verifyPipelineToken(
  request: FastifyRequest,
  reply: FastifyReply,
  disabledReason = "PIPELINE_SYNC_TOKEN tidak diset; endpoint sync dinonaktifkan untuk mencegah penyalahgunaan."
): boolean {
  const syncToken = process.env.PIPELINE_SYNC_TOKEN || "";
  if (!syncToken) {
    void reply.status(503).send({
      statusCode: 503,
      status: "disabled",
      error: "Service Unavailable",
      reason: disabledReason,
      timestamp: new Date().toISOString(),
    });
    return false;
  }

  const rawToken = request.headers["x-pipeline-token"];
  const providedToken = Array.isArray(rawToken) ? "" : (rawToken ?? "");
  const isValid =
    providedToken.length > 0 &&
    timingSafeEqual(sha256Digest(providedToken), sha256Digest(syncToken));

  if (!isValid) {
    void reply.status(401).send({
      statusCode: 401,
      status: "unauthorized",
      error: "Unauthorized",
      reason: "Header x-pipeline-token tidak valid.",
      timestamp: new Date().toISOString(),
    });
    return false;
  }

  return true;
}
