/**
 * SentimentPeer — port & dua adapter nyata (HTTP produksi + In-Memory tes)
 * untuk seluruh komunikasi ke service Python sentiment-analysis (:8000).
 *
 * Menggantikan 18+ panggilan fetch mentah dan konstanta module-level
 * `SENTIMENT_SERVICE_URL` yang rapuh terhadap urutan loadEnv().
 */
import type { EventForecastBundleResponse } from "@repo/types";

export interface SentimentSyncStatus {
  running: boolean;
  last_result?: string | null;
  last_error?: string | null;
}

export type SentimentCallResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; payload?: Record<string, unknown>; reason: string };

export interface SentimentPeerPort {
  readonly baseUrl: string;
  checkHealth(opts?: { timeoutMs?: number }): Promise<{
    status: "ok" | "error" | "unavailable";
    baseUrl: string;
    latencyMs: number;
    payload?: Record<string, unknown>;
    reason?: string;
  }>;
  getPrediction(opts?: { timeoutMs?: number }): Promise<Record<string, unknown> | null>;
  getSignificance(opts?: { timeoutMs?: number }): Promise<Record<string, unknown> | null>;
  getEventForecasts(opts?: { timeoutMs?: number }): Promise<EventForecastBundleResponse | null>;
  getEventForecastByCode(
    eventCode: string,
    opts?: { timeoutMs?: number }
  ): Promise<SentimentCallResult<Record<string, unknown>>>;
  getEventEvaluation(opts?: { timeoutMs?: number }): Promise<Record<string, unknown> | null>;
  getEventArchive(params: {
    dataset?: "macro" | "xau";
    source?: string;
    eventCode?: string;
    format?: "json" | "csv";
    limit?: string | number;
    timeoutMs?: number;
  }): Promise<SentimentCallResult<Record<string, unknown> | string>>;
  refreshEventForecasts(opts?: {
    fast?: boolean;
    timeoutMs?: number;
  }): Promise<SentimentCallResult<Record<string, unknown>>>;
  predictNews(
    body: {
      title?: string;
      summary?: string;
      current_gold_price?: number;
      articles?: Array<{ title?: string; summary?: string; sentiment_score?: number }>;
    },
    opts?: { timeoutMs?: number }
  ): Promise<SentimentCallResult<Record<string, unknown>>>;
  refreshCalendar(opts?: {
    forceRefresh?: boolean;
    stateless?: boolean;
    timeoutMs?: number;
  }): Promise<SentimentCallResult<Record<string, unknown>>>;
  triggerSync(opts?: {
    stateless?: boolean;
    timeoutMs?: number;
  }): Promise<{
    state: "dispatched" | "already_running" | "rejected" | "unreachable";
    httpStatus?: number;
    reason?: string;
  }>;
  getSyncStatus(opts?: { timeoutMs?: number }): Promise<SentimentSyncStatus | null>;
}

/**
 * Resolusi URL sentiment service secara lazy saat dipanggil (bukan import-time)
 * sehingga urutan loadEnv() tidak pernah menyebabkan fallback diam-diam.
 */
export function resolveSentimentServiceUrl(
  env: Record<string, string | undefined> = process.env
): string {
  return (env.SENTIMENT_SERVICE_URL || "http://localhost:8000").replace(/\/+$/, "");
}

export interface HttpSentimentPeerOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

async function safeParseJson(res: Response): Promise<Record<string, unknown> | undefined> {
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function buildInternalAuthHeaders(): Record<string, string> {
  const token = process.env.PIPELINE_SYNC_TOKEN?.trim();
  return token ? { "x-pipeline-token": token } : {};
}

export function createHttpSentimentPeer(
  options: HttpSentimentPeerOptions = {}
): SentimentPeerPort {
  const fetchFn = options.fetchImpl ?? fetch;
  const getBaseUrl = () =>
    (options.baseUrl ?? resolveSentimentServiceUrl()).replace(/\/+$/, "");

  const getJsonOrNull = async <T>(path: string, timeoutMs = 5000): Promise<T | null> => {
    try {
      const res = await fetchFn(`${getBaseUrl()}${path}`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return null;
      return (await res.json()) as T;
    } catch {
      return null;
    }
  };

  const requestJsonResult = async (
    path: string,
    init: RequestInit,
    timeoutMs: number,
    unavailableReason: string
  ): Promise<SentimentCallResult<Record<string, unknown>>> => {
    try {
      const res = await fetchFn(`${getBaseUrl()}${path}`, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const payload = await safeParseJson(res);
      if (res.ok && payload) {
        return { ok: true, status: res.status, data: payload };
      }
      return {
        ok: false,
        status: res.status >= 400 ? res.status : 503,
        payload,
        reason:
          typeof payload?.reason === "string"
            ? payload.reason
            : typeof payload?.detail === "string"
              ? payload.detail
              : `HTTP ${res.status}`,
      };
    } catch {
      return {
        ok: false,
        status: 503,
        reason: unavailableReason,
      };
    }
  };

  return {
    get baseUrl() {
      return getBaseUrl();
    },

    async checkHealth(opts) {
      const baseUrl = getBaseUrl();
      const started = Date.now();
      try {
        const res = await fetchFn(`${baseUrl}/health`, {
          signal: AbortSignal.timeout(opts?.timeoutMs ?? 4000),
        });
        const payload = await safeParseJson(res);
        return {
          status: res.ok ? "ok" : "error",
          baseUrl,
          latencyMs: Date.now() - started,
          payload,
          reason: res.ok ? undefined : `HTTP ${res.status}`,
        };
      } catch (err) {
        return {
          status: "unavailable",
          baseUrl,
          latencyMs: Date.now() - started,
          reason: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async getPrediction(opts) {
      return getJsonOrNull<Record<string, unknown>>("/prediction", opts?.timeoutMs ?? 5000);
    },

    async getSignificance(opts) {
      return getJsonOrNull<Record<string, unknown>>("/significance", opts?.timeoutMs ?? 5000);
    },

    async getEventForecasts(opts) {
      return getJsonOrNull<EventForecastBundleResponse>(
        "/events/forecasts",
        opts?.timeoutMs ?? 5000
      );
    },

    async getEventForecastByCode(eventCode, opts) {
      const encoded = encodeURIComponent(eventCode);
      return requestJsonResult(
        `/events/forecasts/${encoded}`,
        { method: "GET" },
        opts?.timeoutMs ?? 5000,
        "Sentiment service tidak dapat dihubungi untuk proyeksi event."
      );
    },

    async getEventEvaluation(opts) {
      return getJsonOrNull<Record<string, unknown>>("/events/evaluation", opts?.timeoutMs ?? 5000);
    },

    async getEventArchive(params) {
      const dataset = params.dataset === "xau" ? "xau" : "macro";
      const source = params.source ?? "all";
      const eventCode = params.eventCode ?? "all";
      const format = params.format === "csv" ? "csv" : "json";
      const limit = String(params.limit ?? "500");
      const query = new URLSearchParams({
        dataset,
        source,
        event_code: eventCode,
        format,
        limit,
      });

      try {
        const res = await fetchFn(`${getBaseUrl()}/events/archive?${query.toString()}`, {
          signal: AbortSignal.timeout(params.timeoutMs ?? 10_000),
        });
        if (format === "csv" && res.ok) {
          const csvText = await res.text();
          return { ok: true, status: res.status, data: csvText };
        }
        if (res.ok) {
          const payload = (await safeParseJson(res)) ?? {};
          return { ok: true, status: res.status, data: payload };
        }
        return {
          ok: false,
          status: res.status >= 400 ? res.status : 503,
          reason: "Arsip Prediksi vs Aktual belum tersedia.",
        };
      } catch {
        return {
          ok: false,
          status: 503,
          reason: "Sentiment service tidak dapat dihubungi untuk arsip Prediksi vs Aktual.",
        };
      }
    },

    async refreshEventForecasts(opts) {
      const fast = opts?.fast ?? true;
      const query = `?fast=${fast ? "true" : "false"}`;
      return requestJsonResult(
        `/events/forecast/refresh${query}`,
        {
          method: "POST",
          headers: buildInternalAuthHeaders(),
        },
        opts?.timeoutMs ?? (fast ? 30_000 : 120_000),
        "Sentiment service tidak dapat dihubungi untuk refresh proyeksi event."
      );
    },

    async predictNews(body, opts) {
      return requestJsonResult(
        "/predict/news",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
        opts?.timeoutMs ?? 15_000,
        "Sentiment service tidak dapat dihubungi untuk prediksi berita."
      );
    },

    async refreshCalendar(opts) {
      const force = opts?.forceRefresh ?? true;
      const endpoint = opts?.stateless ? "/stateless/calendar/refresh" : "/calendar/refresh";
      return requestJsonResult(
        `${endpoint}?force_refresh=${force ? "true" : "false"}`,
        {
          method: "POST",
          headers: buildInternalAuthHeaders(),
        },
        opts?.timeoutMs ?? 30_000,
        `Gagal menghubungi ${endpoint} pada sentiment service.`
      );
    },

    async triggerSync(opts) {
      const endpoint = opts?.stateless ? "/stateless/sync" : "/sync";
      try {
        const res = await fetchFn(`${getBaseUrl()}${endpoint}`, {
          method: "POST",
          headers: buildInternalAuthHeaders(),
          signal: AbortSignal.timeout(opts?.timeoutMs ?? 10_000),
        });
        if (res.status === 409) {
          return { state: "already_running", httpStatus: 409 };
        }
        if (res.ok) {
          return { state: "dispatched", httpStatus: res.status };
        }
        return {
          state: "rejected",
          httpStatus: res.status,
          reason: `Sentiment service menolak sync (HTTP ${res.status}).`,
        };
      } catch {
        return {
          state: "unreachable",
          reason: `Sentiment service tidak bisa dihubungi di ${getBaseUrl()}.`,
        };
      }
    },

    async getSyncStatus(opts) {
      return getJsonOrNull<SentimentSyncStatus>("/sync/status", opts?.timeoutMs ?? 10_000);
    },
  };
}

export interface InMemorySentimentFixtures {
  baseUrl: string;
  healthy: boolean;
  prediction: Record<string, unknown> | null;
  significance: Record<string, unknown> | null;
  eventForecasts: EventForecastBundleResponse | null;
  eventEvaluation: Record<string, unknown> | null;
  archiveJson: Record<string, unknown> | null;
  archiveCsv: string | null;
  syncConflict: boolean;
  syncStatusSequence: SentimentSyncStatus[];
  predictNewsResponse: Record<string, unknown> | null;
  refreshResponse: Record<string, unknown> | null;
}

/**
 * Adapter in-memory nyata untuk tes kontrak API & worker orchestrator
 * tanpa HTTP localhost:8000.
 */
export function createInMemorySentimentPeer(
  seed: Partial<InMemorySentimentFixtures> = {}
): SentimentPeerPort {
  const baseUrl = seed.baseUrl ?? "in-memory://sentiment-peer";
  const healthy = seed.healthy ?? true;
  const syncQueue = [...(seed.syncStatusSequence ?? [{ running: false, last_result: "ok" }])];

  return {
    baseUrl,

    async checkHealth() {
      if (!healthy) {
        return { status: "unavailable", baseUrl, latencyMs: 1, reason: "offline" };
      }
      return { status: "ok", baseUrl, latencyMs: 1, payload: { status: "ok" } };
    },

    async getPrediction() {
      return seed.prediction ?? null;
    },

    async getSignificance() {
      return seed.significance ?? null;
    },

    async getEventForecasts() {
      return seed.eventForecasts ?? null;
    },

    async getEventForecastByCode(eventCode) {
      const code = eventCode.toLowerCase();
      const match = seed.eventForecasts?.forecasts?.find(
        (f) => String(f.event_code).toLowerCase() === code
      );
      if (match) {
        return { ok: true, status: 200, data: match as unknown as Record<string, unknown> };
      }
      return { ok: false, status: 404, reason: `Forecast ${eventCode} tidak ditemukan.` };
    },

    async getEventEvaluation() {
      return seed.eventEvaluation ?? null;
    },

    async getEventArchive(params) {
      if (!healthy) {
        return { ok: false, status: 503, reason: "Arsip Prediksi vs Aktual belum tersedia." };
      }
      if (params.format === "csv") {
        if (seed.archiveCsv !== undefined && seed.archiveCsv !== null) {
          return { ok: true, status: 200, data: seed.archiveCsv };
        }
        return { ok: false, status: 404, reason: "CSV arsip belum tersedia." };
      }
      if (seed.archiveJson) {
        return { ok: true, status: 200, data: seed.archiveJson };
      }
      return {
        ok: true,
        status: 200,
        data: { status: "ok", count: 0, records: [], summary: {} },
      };
    },

    async refreshEventForecasts() {
      if (!healthy) {
        return { ok: false, status: 503, reason: "Sentiment peer unavailable" };
      }
      return {
        ok: true,
        status: 200,
        data: seed.refreshResponse ?? { status: "ok", refreshed: true },
      };
    },

    async predictNews(body) {
      if (!healthy) {
        return { ok: false, status: 503, reason: "Sentiment peer unavailable" };
      }
      return {
        ok: true,
        status: 200,
        data: seed.predictNewsResponse ?? {
          status: "ok",
          title: body.title ?? "",
          sentiment_label: "Neutral",
          predicted_return_pct: 0,
        },
      };
    },

    async refreshCalendar() {
      if (!healthy) {
        return { ok: false, status: 503, reason: "Sentiment peer unavailable" };
      }
      return { ok: true, status: 200, data: { status: "ok" } };
    },

    async triggerSync() {
      if (!healthy) {
        return { state: "unreachable", reason: `Sentiment service tidak bisa dihubungi di ${baseUrl}.` };
      }
      if (seed.syncConflict) {
        return { state: "already_running", httpStatus: 409 };
      }
      return { state: "dispatched", httpStatus: 202 };
    },

    async getSyncStatus() {
      if (!healthy) return null;
      if (syncQueue.length > 1) return syncQueue.shift()!;
      return syncQueue[0] ?? { running: false, last_result: "ok" };
    },
  };
}

export async function runSentimentSyncAndWait(
  peer: SentimentPeerPort,
  options: {
    stateless?: boolean;
    pollIntervalMs?: number;
    timeoutMs?: number;
    sleep?: (ms: number) => Promise<void>;
    logger?: Pick<Console, "log" | "warn">;
  } = {}
): Promise<{ status: "SUCCESS" | "FAILED"; error?: string }> {
  const log = options.logger ?? console;
  const sleepFn =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pollMs = options.pollIntervalMs ?? 5000;
  const timeoutMs = options.timeoutMs ?? 20 * 60 * 1000;

  const trigger = await peer.triggerSync({ stateless: options.stateless, timeoutMs: 30_000 });
  if (trigger.state === "already_running") {
    log.log("[Worker] Sentiment sync sudah berjalan (409) — menunggu selesai.");
  } else if (trigger.state === "dispatched") {
    log.log(`[Worker] Sentiment sync diterima service (HTTP ${trigger.httpStatus ?? 202}).`);
  } else {
    const msg = trigger.reason ?? `Sentiment sync gagal (HTTP ${trigger.httpStatus ?? 503}).`;
    log.warn(`[Worker] ${msg}`);
    return { status: "FAILED", error: msg };
  }

  const deadline = Date.now() + timeoutMs;
  let finished = false;
  let syncError: string | undefined;

  while (Date.now() < deadline) {
    await sleepFn(pollMs);
    const status = await peer.getSyncStatus({ timeoutMs: 10_000 });
    if (!status) continue;
    if (!status.running) {
      finished = true;
      if (status.last_result === "error") {
        syncError = status.last_error ?? "tidak diketahui";
        log.warn(`[Worker] Sentiment sync selesai dengan error: ${syncError}`);
      } else {
        log.log("[Worker] Sentiment sync selesai.");
      }
      break;
    }
  }

  if (!finished) {
    syncError = "Sentiment sync melewati batas 20 menit.";
    log.warn(`[Worker] ${syncError} — lanjut tanpa menunggu.`);
  }

  const ef = await peer.getEventForecasts({ timeoutMs: 10_000 });
  if (ef && ef.status === "ok") {
    log.log(`[Worker] Pre-Event Forecaster siap (${Array.isArray(ef.forecasts) ? ef.forecasts.length : 0} event).`);
  } else {
    log.warn("[Worker] GET /events/forecasts gagal atau proyeksi event belum tersedia.");
  }

  return syncError ? { status: "FAILED", error: syncError } : { status: "SUCCESS" };
}
