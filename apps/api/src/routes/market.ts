/**
 * Module domain market: harga latest + candle windowed (DB-first).
 * Interface = GET /api/v1/market/xauusd/latest + /candles; caller meng-inject
 * FinancialClient lewat options plugin (satu instance dipakai bersama).
 * Resolusi candle (DB -> CSV -> estimasi -> sintetis) tetap di modul deep
 * candle-repository; di sini hanya parse query + adapter DB drizzle.
 */
import type { FastifyPluginAsync } from "fastify";
import { getCandles } from "@repo/financial-clients";
import type { FinancialClient, CandleDbPort, CandleProvenance, StoredCandleRow } from "@repo/financial-clients";
import type { Timeframe } from "@repo/types";
import { COMPLIANCE_DISCLAIMER_FR10, TimeframeSchema } from "@repo/types";
import {
  createDrizzleCandleReader,
  purgeUnalignedCandlesFromDb,
  upsertDrizzlePriceCandles,
} from "@repo/database";
import { getSharedDerivClient } from "../feed/deriv-sse.js";

/**
 * Cache TTL pendek (5s) + live Deriv tail-healing saat `to === undefined`
 * memastikan pergantian bar (mis. :00 / :15 / :30 / :45) langsung menyajikan
 * close final bar sebelumnya & open detik :00 bar berjalan tanpa menunggu
 * siklus worker (menghilangkan gap di ujung kanan chart).
 */
const candleCache = new Map<string, { at: number; payload: unknown }>();
const CANDLE_CACHE_TTL_MS = 5_000;
const TAIL_SYNC_MIN_MS = 6_000;
const lastTailSyncByTf = new Map<string, number>();
const initialWindowRepairedByTf = new Set<string>();

let unalignedPurgePromise: Promise<void> | null = null;

function ensureUnalignedPurgedOnce(): Promise<void> {
  if (!unalignedPurgePromise) {
    unalignedPurgePromise = purgeUnalignedCandlesFromDb("XAUUSD")
      .then((deleted) => {
        if (deleted > 0) candleCache.clear();
      })
      .catch(() => {
        unalignedPurgePromise = null;
      });
  }
  return unalignedPurgePromise;
}

const TF_GRANULARITY: Record<string, number> = {
  "15m": 900,
  "30m": 1800,
  "1h": 3600,
  "4h": 14400,
};

async function overlayLiveDerivTail(
  tf: string,
  limit: number,
  rows: StoredCandleRow[]
): Promise<StoredCandleRow[]> {
  const gran = TF_GRANULARITY[tf];
  const deriv = gran ? getSharedDerivClient() : null;
  if (!gran || !deriv) return rows;

  const nowSec = Math.floor(Date.now() / 1000);
  const currentBucket = Math.floor(nowSec / gran) * gran;
  const lastRow = rows[rows.length - 1];
  const lastTs = lastRow?.timestampUtc ?? 0;
  const lastSync = lastTailSyncByTf.get(tf) ?? 0;
  const needsInitialWindowRepair = !initialWindowRepairedByTf.has(tf);

  // Deteksi lubang interior pada ~60 bar terakhir (selisih > 4 jam di luar break akhir pekan)
  let hasInteriorHole = false;
  const scanStart = Math.max(1, rows.length - 60);
  for (let i = scanStart; i < rows.length; i++) {
    const dt = rows[i]!.timestampUtc - rows[i - 1]!.timestampUtc;
    if (dt > Math.max(gran * 3, 7200) && dt < 24 * 3600) {
      hasInteriorHole = true;
      break;
    }
  }

  if (
    !needsInitialWindowRepair &&
    !hasInteriorHole &&
    lastTs >= currentBucket &&
    Date.now() - lastSync < TAIL_SYNC_MIN_MS
  ) {
    return rows;
  }

  lastTailSyncByTf.set(tf, Date.now());
  const gapBars = lastTs > 0 ? Math.ceil((currentBucket - lastTs) / gran) : 10;
  const fetchCount =
    needsInitialWindowRepair || hasInteriorHole
      ? Math.min(500, Math.max(limit, 300))
      : Math.min(40, Math.max(4, gapBars + 3));

  try {
    const fresh = await Promise.race([
      deriv.fetchCandles("frxXAUUSD", gran, fetchCount, "latest"),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("deriv tail timeout")), 6_000)
      ),
    ]);
    if (!Array.isArray(fresh) || fresh.length === 0) return rows;
    if (needsInitialWindowRepair) initialWindowRepairedByTf.add(tf);

    const mergedByTs = new Map<number, StoredCandleRow>();
    for (const r of rows) mergedByTs.set(r.timestampUtc, r);

    const dbUpserts: StoredCandleRow[] = [];

    for (const c of fresh) {
      const alignedEpoch = Math.floor(c.epoch / gran) * gran;
      const existing = mergedByTs.get(alignedEpoch);
      const row: StoredCandleRow = existing && existing.source === "deriv-cfd"
        ? {
            ...existing,
            high: Math.max(existing.high, c.high),
            low: Math.min(existing.low, c.low),
            close: c.close,
          }
        : {
            symbol: "XAUUSD",
            timeframe: tf,
            timestampUtc: alignedEpoch,
            open: c.open,
            high: c.high,
            low: c.low,
            close: c.close,
            volume: 0,
            source: "deriv-cfd",
          };
      mergedByTs.set(alignedEpoch, row);
      dbUpserts.push(row);
    }

    // Persist ke DB via canonical candle-adapter agar guard provenance & retry terjaga.
    if (dbUpserts.length > 0) {
      void upsertDrizzlePriceCandles(dbUpserts, "refresh").catch(() => {});
    }

    return Array.from(mergedByTs.values())
      .sort((a, b) => a.timestampUtc - b.timestampUtc)
      .slice(-limit);
  } catch {
    return rows;
  }
}

const marketRoutes: FastifyPluginAsync<{ client: FinancialClient }> = async (fastify, { client }) => {
  fastify.get("/api/v1/market/xauusd/latest", async (_request, reply) => {
    const candles = await client.fetchXauusdCandles("15m", 5);
    if (!candles || candles.length === 0) {
      return reply.status(503).send({
        statusCode: 503,
        status: "unavailable",
        reason: "No candles available",
        disclaimer: COMPLIANCE_DISCLAIMER_FR10,
      });
    }
    const latest = candles[candles.length - 1]!;
    return {
      symbol: "XAUUSD",
      // Harga acuan = close candle terakhir. Bid/ask TIDAK dibangun karangan:
      // spread nyata tidak tersedia di sumber data.
      price: latest.close,
      bid: null,
      ask: null,
      spread: null,
      timestampUtc: latest.timestampUtc,
      isSimulated: false,
      status: "ok",
      disclaimer: COMPLIANCE_DISCLAIMER_FR10,
    };
  });

  /**
   * Adapter DB produksi kanonik untuk port candle-repository (drizzle/TiDB).
   */
  const candleDbPort: CandleDbPort = createDrizzleCandleReader("XAUUSD");

  // Windowed Paginated Candles API (prevents browser lag).
  // Seluruh resolusi (DB-first -> CSV -> estimasi -> sintetis) + pelabelan
  // provenance tinggal di modul deep candle-repository; endpoint ini hanya
  // mem-parse query dan meng-inject adapter DB drizzle.
  fastify.get<{ Querystring: { tf?: string; limit?: string; to?: string } }>(
    "/api/v1/market/xauusd/candles",
    async (request) => {
      const tfRaw = String(request.query.tf ?? "15m");
      const tf = TimeframeSchema.safeParse(tfRaw).success ? tfRaw : "15m";
      const limit = Math.max(1, Math.min(Number(request.query.limit) || 300, 1000)); // capped at 1000 for high performance
      const to = request.query.to ? Number(request.query.to) : undefined;

      await ensureUnalignedPurgedOnce();
      const key = `${tf}|${limit}|${to ?? "latest"}`;
      const now = Date.now();
      const hit = candleCache.get(key);
      if (hit && now - hit.at < CANDLE_CACHE_TTL_MS) {
        return hit.payload;
      }
      const gran = TF_GRANULARITY[tf];
      const payload = await getCandles(tf as Timeframe, limit, to, { db: candleDbPort });
      if (gran && payload.data.length > 0) {
        payload.data = payload.data.filter((c) => c.timestampUtc % gran === 0);
        payload.count = payload.data.length;
      }
      if (to === undefined && payload.status === "ok") {
        const synced = await overlayLiveDerivTail(tf, limit, payload.data);
        payload.data = synced;
        payload.count = synced.length;
        if (synced.length > 0) {
          payload.source = synced[synced.length - 1]!.source;
        }
      }
      if (payload.status === "ok" && payload.source === "deriv-cfd") {
        candleCache.set(key, { at: now, payload });
      }
      return payload;
    }
  );
};

export default marketRoutes;