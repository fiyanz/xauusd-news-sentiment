import crypto from "node:crypto";
import { db, tradeExecutions, and, desc, eq, gte } from "@repo/database";
import { DerivTradingClient, type DerivTradingClientOptions } from "@repo/financial-clients";
import type { EVDecisionReport, TradeContractType, TradeProposal } from "@repo/types";

/**
 * Guarded Deriv Demo trading service (`MULTUP`/`MULTDOWN` on `frxXAUUSD`).
 * Proposals always start as `pending_approval` and require explicit user confirmation
 * before `buyContract` is invoked.
 */

export interface DerivRiskLimits {
  maxStakeUsd: number;
  maxDailyLossUsd: number;
  maxOpenTrades: number;
  defaultMultiplier: number;
  allowRealAccount: boolean;
}

export function readDerivRiskLimits(env: NodeJS.ProcessEnv = process.env): DerivRiskLimits {
  const num = (key: string, fallback: number) => {
    const parsed = Number(env[key]);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };
  return {
    maxStakeUsd: num("DERIV_MAX_STAKE_USD", 50),
    maxDailyLossUsd: num("DERIV_MAX_DAILY_LOSS_USD", 100),
    maxOpenTrades: Math.max(1, Math.round(num("DERIV_MAX_OPEN_TRADES", 3))),
    defaultMultiplier: Math.round(num("DERIV_DEFAULT_MULTIPLIER", 100)),
    allowRealAccount: env.DERIV_ALLOW_REAL_ACCOUNT === "true",
  };
}

export function isDerivTradingConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean((env.DERIV_API_TOKEN || "").trim());
}

export type TradingClientFactory = (opts?: Partial<DerivTradingClientOptions>) => DerivTradingClient;

export function createDefaultTradingClient(opts: Partial<DerivTradingClientOptions> = {}): DerivTradingClient {
  const appId = opts.appId || (process.env.DERIV_APP_ID || "1089").trim();
  const token = opts.token || (process.env.DERIV_API_TOKEN || "").trim();
  const limits = readDerivRiskLimits();
  return new DerivTradingClient({
    appId,
    token,
    allowRealAccount: opts.allowRealAccount ?? limits.allowRealAccount,
    transport: opts.transport,
  });
}

export function mapTradeRow(row: typeof tradeExecutions.$inferSelect): TradeProposal {
  return {
    id: row.id,
    decisionId: row.decisionId,
    sessionId: row.sessionId,
    derivAccountId: row.derivAccountId,
    isVirtual: row.isVirtual,
    contractType: row.contractType as TradeContractType,
    symbol: row.symbol,
    stakeUsd: row.stakeUsd,
    multiplier: row.multiplier,
    stopLossUsd: row.stopLossUsd,
    takeProfitUsd: row.takeProfitUsd,
    proposalId: row.proposalId,
    derivContractId: row.derivContractId,
    entrySpot: row.entrySpot,
    exitSpot: row.exitSpot,
    pnlUsd: row.pnlUsd,
    expectedValueR: row.expectedValueR,
    status: row.status as TradeProposal["status"],
    reason: row.reason,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export interface TradeStorePort {
  listRecent(limit?: number): Promise<TradeProposal[]>;
  listOpen(): Promise<TradeProposal[]>;
  getById(id: string): Promise<TradeProposal | null>;
  getDailyRealizedPnlUsd(sinceUnixSec: number): Promise<number>;
  insert(trade: TradeProposal, guardrailJson?: string | null): Promise<TradeProposal>;
  updateById(
    id: string,
    patch: Partial<Omit<TradeProposal, "id" | "createdAt">> & { updatedAt: number }
  ): Promise<TradeProposal | null>;
}

export const drizzleTradeStore: TradeStorePort = {
  async listRecent(limit = 25) {
    const rows = await db
      .select()
      .from(tradeExecutions)
      .orderBy(desc(tradeExecutions.createdAt))
      .limit(Math.min(Math.max(limit, 1), 100));
    return rows.map(mapTradeRow);
  },

  async listOpen() {
    const rows = await db
      .select()
      .from(tradeExecutions)
      .where(eq(tradeExecutions.status, "open"))
      .orderBy(desc(tradeExecutions.createdAt));
    return rows.map(mapTradeRow);
  },

  async getById(id) {
    const rows = await db.select().from(tradeExecutions).where(eq(tradeExecutions.id, id)).limit(1);
    return rows[0] ? mapTradeRow(rows[0]) : null;
  },

  async getDailyRealizedPnlUsd(sinceUnixSec) {
    const rows = await db
      .select()
      .from(tradeExecutions)
      .where(and(eq(tradeExecutions.status, "closed"), gte(tradeExecutions.updatedAt, sinceUnixSec)));
    return rows.reduce((sum, r) => sum + (r.pnlUsd ?? 0), 0);
  },

  async insert(trade, guardrailJson = null) {
    const [inserted] = await db
      .insert(tradeExecutions)
      .values({
        id: trade.id,
        decisionId: trade.decisionId,
        sessionId: trade.sessionId,
        derivAccountId: trade.derivAccountId,
        isVirtual: trade.isVirtual,
        contractType: trade.contractType,
        symbol: trade.symbol,
        stakeUsd: trade.stakeUsd,
        multiplier: trade.multiplier,
        stopLossUsd: trade.stopLossUsd,
        takeProfitUsd: trade.takeProfitUsd,
        proposalId: trade.proposalId,
        derivContractId: trade.derivContractId,
        entrySpot: trade.entrySpot,
        exitSpot: trade.exitSpot,
        pnlUsd: trade.pnlUsd,
        expectedValueR: trade.expectedValueR,
        status: trade.status,
        reason: trade.reason,
        guardrailJson,
        createdAt: trade.createdAt,
        updatedAt: trade.updatedAt,
      })
      .returning();
    return mapTradeRow(inserted!);
  },

  async updateById(id, patch) {
    const [updated] = await db
      .update(tradeExecutions)
      .set(patch)
      .where(eq(tradeExecutions.id, id))
      .returning();
    return updated ? mapTradeRow(updated) : null;
  },
};

export function createInMemoryTradeStore(initial: TradeProposal[] = []): TradeStorePort {
  const items = new Map<string, TradeProposal>(initial.map((t) => [t.id, t]));
  return {
    async listRecent(limit = 25) {
      return Array.from(items.values())
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, limit);
    },
    async listOpen() {
      return Array.from(items.values())
        .filter((t) => t.status === "open")
        .sort((a, b) => b.createdAt - a.createdAt);
    },
    async getById(id) {
      return items.get(id) ?? null;
    },
    async getDailyRealizedPnlUsd(sinceUnixSec) {
      return Array.from(items.values())
        .filter((t) => t.status === "closed" && t.updatedAt >= sinceUnixSec)
        .reduce((sum, t) => sum + (t.pnlUsd ?? 0), 0);
    },
    async insert(trade) {
      items.set(trade.id, trade);
      return trade;
    },
    async updateById(id, patch) {
      const existing = items.get(id);
      if (!existing) return null;
      const updated = { ...existing, ...patch };
      items.set(id, updated);
      return updated;
    },
  };
}

export function deriveSlTpUsdFromEv(
  ev: EVDecisionReport,
  stakeUsd: number,
  multiplier: number
): { stopLossUsd: number; takeProfitUsd: number } {
  const entry = ev.entryPrice ?? 0;
  const slPips = ev.stopLossPips ?? 0;
  const tpPips = ev.takeProfitPips ?? 0;

  if (entry > 0 && slPips > 0 && tpPips > 0) {
    // 10 pips = $1.00 spot move on XAUUSD
    const slPctMove = (slPips * 0.1) / entry;
    const tpPctMove = (tpPips * 0.1) / entry;
    const rawSlUsd = stakeUsd * multiplier * slPctMove;
    const rawTpUsd = stakeUsd * multiplier * tpPctMove;
    return {
      stopLossUsd: Number(Math.min(stakeUsd * 0.95, Math.max(1, rawSlUsd)).toFixed(2)),
      takeProfitUsd: Number(Math.max(1.5, rawTpUsd).toFixed(2)),
    };
  }

  return {
    stopLossUsd: Number((stakeUsd * 0.5).toFixed(2)),
    takeProfitUsd: Number((stakeUsd * 1.0).toFixed(2)),
  };
}

export interface ProposeTradeInput {
  contractType: TradeContractType;
  stakeUsd: number;
  multiplier?: number;
  stopLossUsd?: number;
  takeProfitUsd?: number;
  reason: string;
  decisionId: string | null;
  sessionId: string | null;
  evReport: EVDecisionReport;
  store?: TradeStorePort;
  clientFactory?: TradingClientFactory;
  limits?: DerivRiskLimits;
}

export interface ProposeTradeOutcome {
  status: "pending_approval" | "rejected" | "unavailable";
  reason: string;
  trade: TradeProposal | null;
  longcode?: string;
}

export async function createGuardedTradeProposal(
  input: ProposeTradeInput
): Promise<ProposeTradeOutcome> {
  const store = input.store ?? drizzleTradeStore;
  const limits = input.limits ?? readDerivRiskLimits();
  const clientFactory = input.clientFactory ?? createDefaultTradingClient;

  if (!isDerivTradingConfigured() && !input.clientFactory) {
    return {
      status: "unavailable",
      reason: "DERIV_API_TOKEN belum dikonfigurasi di .env — auto-trade Deriv Demo tidak aktif (mode tanya-jawab tetap berjalan).",
      trade: null,
    };
  }

  // EV lockout & alignment gate
  if (input.evReport.status !== "ok" || input.evReport.bias === "WAIT") {
    return {
      status: "rejected",
      reason: `EV Decision Engine dalam status ${input.evReport.bias} (${input.evReport.eventRiskWarning || input.evReport.invalidationNote}). Trade ditolak oleh guardrail.`,
      trade: null,
    };
  }
  const expectedContract: TradeContractType = input.evReport.bias === "BULLISH" ? "MULTUP" : "MULTDOWN";
  if (input.contractType !== expectedContract) {
    return {
      status: "rejected",
      reason: `Arah kontrak ${input.contractType} berlawanan dengan bias EV Engine (${input.evReport.bias} -> ${expectedContract}).`,
      trade: null,
    };
  }
  if ((input.evReport.expectedValueR ?? 0) <= 0.15) {
    return {
      status: "rejected",
      reason: `Expected Value (${input.evReport.expectedValueR ?? 0}R) di bawah batas minimum +0.15R.`,
      trade: null,
    };
  }

  // Risk guardrails
  if (input.stakeUsd <= 0 || input.stakeUsd > limits.maxStakeUsd) {
    return {
      status: "rejected",
      reason: `Stake $${input.stakeUsd} melampaui batas maksimal risk guardrail ($${limits.maxStakeUsd}).`,
      trade: null,
    };
  }

  const openTrades = await store.listOpen();
  if (openTrades.length >= limits.maxOpenTrades) {
    return {
      status: "rejected",
      reason: `Sudah ada ${openTrades.length} posisi Demo terbuka (batas maksimal: ${limits.maxOpenTrades}).`,
      trade: null,
    };
  }

  const startOfDaySec = Math.floor(new Date().setUTCHours(0, 0, 0, 0) / 1000);
  const realizedToday = await store.getDailyRealizedPnlUsd(startOfDaySec);
  if (realizedToday <= -limits.maxDailyLossUsd) {
    return {
      status: "rejected",
      reason: `Batas rugi harian Demo ($${limits.maxDailyLossUsd}) telah tercapai (PnL hari ini: $${realizedToday.toFixed(2)}).`,
      trade: null,
    };
  }

  const multiplier = input.multiplier ?? limits.defaultMultiplier;
  const derivedSlTp = deriveSlTpUsdFromEv(input.evReport, input.stakeUsd, multiplier);
  const stopLossUsd = input.stopLossUsd ?? derivedSlTp.stopLossUsd;
  const takeProfitUsd = input.takeProfitUsd ?? derivedSlTp.takeProfitUsd;

  const client = clientFactory();
  try {
    const auth = await client.authorize();
    const proposal = await client.proposeMultiplier({
      symbol: "frxXAUUSD",
      contractType: input.contractType,
      stakeUsd: input.stakeUsd,
      multiplier,
      stopLossUsd,
      takeProfitUsd,
      currency: auth.currency,
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const record: TradeProposal = {
      id: `trd_${crypto.randomUUID()}`,
      decisionId: input.decisionId,
      sessionId: input.sessionId,
      derivAccountId: auth.loginId,
      isVirtual: auth.isVirtual,
      contractType: input.contractType,
      symbol: "frxXAUUSD",
      stakeUsd: Number(input.stakeUsd.toFixed(2)),
      multiplier,
      stopLossUsd,
      takeProfitUsd,
      proposalId: proposal.proposalId,
      derivContractId: null,
      entrySpot: proposal.spot || null,
      exitSpot: null,
      pnlUsd: null,
      expectedValueR: input.evReport.expectedValueR,
      status: "pending_approval",
      reason: `${input.reason.trim()} — ${proposal.longcode}`.slice(0, 500),
      createdAt: nowSec,
      updatedAt: nowSec,
    };

    const saved = await store.insert(
      record,
      JSON.stringify({ limits, askPrice: proposal.askPrice, payout: proposal.payout, commission: proposal.commission })
    );

    return {
      status: "pending_approval",
      reason: "Proposal Deriv Demo siap menunggu konfirmasi 1-klik user.",
      trade: saved,
      longcode: proposal.longcode,
    };
  } catch (error) {
    return {
      status: "unavailable",
      reason: error instanceof Error ? error.message : String(error),
      trade: null,
    };
  } finally {
    client.close();
  }
}

export async function approveAndBuyTradeProposal(
  tradeId: string,
  store: TradeStorePort = drizzleTradeStore,
  clientFactory: TradingClientFactory = createDefaultTradingClient
): Promise<{ status: "open" | "failed" | "unavailable" | "not_found"; trade: TradeProposal | null; reason: string }> {
  const trade = await store.getById(tradeId);
  if (!trade) {
    return { status: "not_found", trade: null, reason: "Proposal trade tidak ditemukan." };
  }
  if (trade.status !== "pending_approval") {
    return {
      status: "failed",
      trade,
      reason: `Proposal berada pada status '${trade.status}', tidak dapat dieksekusi ulang.`,
    };
  }
  if (!isDerivTradingConfigured() && clientFactory === createDefaultTradingClient) {
    return { status: "unavailable", trade, reason: "DERIV_API_TOKEN belum dikonfigurasi." };
  }

  const client = clientFactory();
  try {
    const auth = await client.authorize();
    // Proposal Deriv berlaku ~1-2 menit; buat fresh proposal jika perlu atau gunakan askPrice fresh
    const freshProposal = await client.proposeMultiplier({
      symbol: trade.symbol,
      contractType: trade.contractType,
      stakeUsd: trade.stakeUsd,
      multiplier: trade.multiplier,
      stopLossUsd: trade.stopLossUsd,
      takeProfitUsd: trade.takeProfitUsd,
      currency: auth.currency,
    });
    const bought = await client.buyContract(freshProposal.proposalId, freshProposal.askPrice);
    const updated = await store.updateById(trade.id, {
      derivAccountId: auth.loginId,
      isVirtual: auth.isVirtual,
      proposalId: freshProposal.proposalId,
      derivContractId: bought.contractId,
      entrySpot: freshProposal.spot || trade.entrySpot,
      status: "open",
      updatedAt: Math.floor(Date.now() / 1000),
    });

    return {
      status: "open",
      trade: updated,
      reason: `Kontrak Demo ${bought.contractId} berhasil dibeli ($${bought.buyPrice.toFixed(2)}).`,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const failed = await store.updateById(trade.id, {
      status: "failed",
      reason,
      updatedAt: Math.floor(Date.now() / 1000),
    });
    return { status: "failed", trade: failed, reason };
  } finally {
    client.close();
  }
}

export async function rejectTradeProposal(
  tradeId: string,
  reason = "Dibatalkan oleh user.",
  store: TradeStorePort = drizzleTradeStore
): Promise<TradeProposal | null> {
  const existing = await store.getById(tradeId);
  if (!existing || existing.status !== "pending_approval") return existing;
  return store.updateById(tradeId, {
    status: "rejected",
    reason,
    updatedAt: Math.floor(Date.now() / 1000),
  });
}

export async function closeOpenDemoTrade(
  tradeId: string,
  store: TradeStorePort = drizzleTradeStore,
  clientFactory: TradingClientFactory = createDefaultTradingClient
): Promise<{ status: "closed" | "failed" | "unavailable" | "not_found"; trade: TradeProposal | null; reason: string }> {
  const existing = await store.getById(tradeId);
  if (!existing) return { status: "not_found", trade: null, reason: "Trade tidak ditemukan." };
  if (existing.status !== "open" || !existing.derivContractId) {
    return { status: "failed", trade: existing, reason: "Trade tidak berada pada status open." };
  }
  if (!isDerivTradingConfigured() && clientFactory === createDefaultTradingClient) {
    return { status: "unavailable", trade: existing, reason: "DERIV_API_TOKEN belum dikonfigurasi." };
  }

  const client = clientFactory();
  try {
    await client.authorize();
    await client.sellContract(existing.derivContractId, 0);
    const poc = await client.getOpenContract(existing.derivContractId);
    const updated = await store.updateById(existing.id, {
      exitSpot: poc.exitSpot ?? poc.currentSpot,
      pnlUsd: poc.profit,
      status: "closed",
      updatedAt: Math.floor(Date.now() / 1000),
    });
    return {
      status: "closed",
      trade: updated,
      reason: `Posisi Demo ditutup dengan PnL $${poc.profit.toFixed(2)}.`,
    };
  } catch (error) {
    return {
      status: "failed",
      trade: existing,
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    client.close();
  }
}

function inferMultiplierFromLongcode(
  longcode: string,
  stakeUsd: number,
  fallback: number
): number {
  const m = /multiplied by\s+([0-9]+(?:\.[0-9]+)?)/i.exec(longcode);
  if (m && stakeUsd > 0) {
    const notional = Number(m[1]);
    const derived = Math.round(notional / stakeUsd);
    if (Number.isFinite(derived) && derived >= 1 && derived <= 1000) {
      return derived;
    }
  }
  return fallback;
}

export async function syncOpenDemoTrades(
  store: TradeStorePort = drizzleTradeStore,
  clientFactory: TradingClientFactory = createDefaultTradingClient
): Promise<TradeProposal[]> {
  const open = await store.listOpen();
  if (!isDerivTradingConfigured() && clientFactory === createDefaultTradingClient) {
    return store.listRecent(50);
  }

  const client = clientFactory();
  const limits = readDerivRiskLimits();
  const nowSec = Math.floor(Date.now() / 1000);
  try {
    const auth = await client.authorize();
    for (const trade of open) {
      if (!trade.derivContractId) continue;
      try {
        const poc = await client.getOpenContract(trade.derivContractId);
        await store.updateById(trade.id, {
          entrySpot: poc.entrySpot ?? trade.entrySpot,
          exitSpot: poc.isSold ? poc.exitSpot ?? poc.currentSpot : trade.exitSpot,
          pnlUsd: poc.profit,
          status: poc.isSold ? "closed" : "open",
          updatedAt: nowSec,
        });
      } catch {
        // Keep existing local state on transient single-contract lookup error
      }
    }

    const profitRows = await client.getProfitTable(30, "frxXAUUSD").catch(() => []);
    if (profitRows.length > 0) {
      const existing = await store.listRecent(100);
      const byContractId = new Map<string, TradeProposal>();
      for (const item of existing) {
        if (item.derivContractId) {
          byContractId.set(item.derivContractId, item);
        }
      }

      for (const row of profitRows) {
        const matched = byContractId.get(row.contractId);
        if (matched) {
          if (matched.status !== "closed" || matched.pnlUsd !== row.profit) {
            await store.updateById(matched.id, {
              pnlUsd: row.profit,
              status: "closed",
              updatedAt: row.sellTime || nowSec,
            });
          }
          continue;
        }

        if (row.contractType !== "MULTUP" && row.contractType !== "MULTDOWN") {
          continue;
        }

        const stakeUsd = row.buyPrice > 0 ? Number(row.buyPrice.toFixed(2)) : limits.maxStakeUsd;
        const record: TradeProposal = {
          id: `trd_deriv_${row.contractId}`,
          decisionId: null,
          sessionId: null,
          derivAccountId: auth.loginId,
          isVirtual: auth.isVirtual,
          contractType: row.contractType,
          symbol: row.symbol || "frxXAUUSD",
          stakeUsd,
          multiplier: inferMultiplierFromLongcode(row.longcode, stakeUsd, limits.defaultMultiplier),
          stopLossUsd: null,
          takeProfitUsd: null,
          proposalId: null,
          derivContractId: row.contractId,
          entrySpot: null,
          exitSpot: null,
          pnlUsd: row.profit,
          expectedValueR: null,
          status: "closed",
          reason: row.longcode ? row.longcode.slice(0, 500) : "Riwayat Deriv Demo profit_table",
          createdAt: row.purchaseTime || row.sellTime || nowSec,
          updatedAt: row.sellTime || row.purchaseTime || nowSec,
        };

        await store.insert(
          record,
          JSON.stringify({ source: "deriv_profit_table", sellPrice: row.sellPrice })
        );
        byContractId.set(row.contractId, record);
      }
    }

    return store.listRecent(50);
  } catch {
    return store.listRecent(50);
  } finally {
    client.close();
  }
}
