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
import { db, priceCandles, and, desc, eq, lte, sql } from "@repo/database";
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

  if (lastTs >= currentBucket && Date.now() - lastSync < TAIL_SYNC_MIN_MS) {
    return rows;
  }

  lastTailSyncByTf.set(tf, Date.now());
  const gapBars = lastTs > 0 ? Math.ceil((currentBucket - lastTs) / gran) : 10;
  const fetchCount = Math.min(40, Math.max(4, gapBars + 3));

  try {
    const fresh = await Promise.race([
      deriv.fetchCandles("frxXAUUSD", gran, fetchCount, "latest"),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("deriv tail timeout")), 3_500)
      ),
    ]);
    if (!Array.isArray(fresh) || fresh.length === 0) return rows;

    const mergedByTs = new Map<number, StoredCandleRow>();
    for (const r of rows) mergedByTs.set(r.timestampUtc, r);

    const dbUpserts: Array<{
      id: string;
      symbol: string;
      timeframe: string;
      timestampUtc: number;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
      source: CandleProvenance;
    }> = [];

    for (const c of fresh) {
      const row: StoredCandleRow = {
        symbol: "XAUUSD",
        timeframe: tf,
        timestampUtc: c.epoch,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: 0,
        source: "deriv-cfd",
      };
      mergedByTs.set(c.epoch, row);
      dbUpserts.push({ ...row, id: `XAUUSD_${tf}_${c.epoch}` });
    }

    // Persist ke DB di background agar worker & request lain ikut sembuh.
    if (dbUpserts.length > 0) {
      void db
        .insert(priceCandles)
        .values(dbUpserts)
        .onConflictDoUpdate({
          target: priceCandles.id,
          set: {
            open: sql`EXCLUDED.open`,
            high: sql`EXCLUDED.high`,
            low: sql`EXCLUDED.low`,
            close: sql`EXCLUDED.close`,
            volume: sql`EXCLUDED.volume`,
            source: sql`EXCLUDED.source`,
          },
        })
        .catch(() => {});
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
   * Adapter DB produksi untuk port candle-repository (drizzle/TiDB).
   * Candle dari `price_candles` (Deriv recent + backfill CSV historis); kolom
   * `source` ikut dibaca supaya provenance per-baris jujur. Window terurut
   * naik, `to` inklusif (<=). DB mati -> melempar; modul fallback ke CSV.
   * Baris diteruskan apa adanya (termasuk `id`) — kontrak response tidak berubah.
   */
  const candleDbPort: CandleDbPort = {
    async queryCandles(tf, limit, to) {
      const conditions = [eq(priceCandles.symbol, "XAUUSD"), eq(priceCandles.timeframe, tf)];
      if (to !== undefined && Number.isFinite(to)) {
        conditions.push(lte(priceCandles.timestampUtc, to));
      }

      const runQuery = () =>
        db
          .select()
          .from(priceCandles)
          .where(and(...conditions))
          .orderBy(desc(priceCandles.timestampUtc))
          .limit(limit);

      let rows;
      try {
        rows = await runQuery();
      } catch {
        // Gateway TiDB Cloud kadang menutup koneksi TCP idle (CONNECTION_CLOSED);
        // retry sekali agar tidak jatuh palsu ke fallback CSV.
        await new Promise((r) => setTimeout(r, 150));
        rows = await runQuery();
      }
      rows.reverse();
      return rows.map((row) => ({ ...row, source: row.source as CandleProvenance }));
    },
  };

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

      const key = `${tf}|${limit}|${to ?? "latest"}`;
      const now = Date.now();
      const hit = candleCache.get(key);
      if (hit && now - hit.at < CANDLE_CACHE_TTL_MS) {
        return hit.payload;
      }
      const payload = await getCandles(tf as Timeframe, limit, to, { db: candleDbPort });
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