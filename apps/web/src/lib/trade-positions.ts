import type { TradeProposal } from "@repo/types";

export interface ChartOpenPosition {
  id: string;
  side: "BUY" | "SELL";
  contractType: "MULTUP" | "MULTDOWN";
  entryPrice: number;
  takeProfitPrice: number | null;
  stopLossPrice: number | null;
  takeProfitUsd: number | null;
  takeProfitPct: number | null;
  stopLossUsd: number | null;
  stopLossPct: number | null;
  riskReward: number | null;
  stakeUsd: number;
  multiplier: number;
  pnlUsd: number | null;
  pnlPct: number | null;
  contractId: string | null;
  createdAt: number;
}

export interface FloatingPositionMetrics {
  pnlUsd: number | null;
  pnlPct: number | null;
  pipsDelta: number | null;
}

/**
 * Compute live unrealized PnL, ROI %, and pips delta for an open position
 * without recreating the static position object on every tick.
 */
export function computeFloatingPositionMetrics(
  pos: Pick<
    ChartOpenPosition,
    "contractType" | "entryPrice" | "stakeUsd" | "multiplier" | "takeProfitUsd" | "pnlUsd"
  >,
  liveSpot?: number | null
): FloatingPositionMetrics {
  const isLong = pos.contractType === "MULTUP";
  const notional = pos.stakeUsd * pos.multiplier;

  let pnlUsd: number | null = pos.pnlUsd ?? null;
  let pipsDelta: number | null = null;

  if (
    typeof liveSpot === "number" &&
    Number.isFinite(liveSpot) &&
    pos.entryPrice > 0
  ) {
    const dir = isLong ? 1 : -1;
    pipsDelta = Number((dir * (liveSpot - pos.entryPrice) * 10).toFixed(1));

    if (notional > 0) {
      const rawPnl = dir * notional * ((liveSpot - pos.entryPrice) / pos.entryPrice);
      const minPnl = -Math.abs(pos.stakeUsd);
      const maxPnl =
        typeof pos.takeProfitUsd === "number" &&
        Number.isFinite(pos.takeProfitUsd) &&
        pos.takeProfitUsd > 0
          ? pos.takeProfitUsd
          : Infinity;
      pnlUsd = Number(Math.min(maxPnl, Math.max(minPnl, rawPnl)).toFixed(2));
    }
  }

  const pnlPct =
    pnlUsd !== null && pos.stakeUsd > 0
      ? Number(((pnlUsd / pos.stakeUsd) * 100).toFixed(1))
      : null;

  return { pnlUsd, pnlPct, pipsDelta };
}

/**
 * Derive exact XAU/USD Entry, Take Profit, Stop Loss, and optional live PnL
 * for an open Deriv Multipliers position using the inverse of `deriveSlTpUsdFromEv`.
 */
export function deriveOpenPositionOverlay(
  trade: TradeProposal,
  liveSpot?: number | null
): ChartOpenPosition | null {
  if (trade.status !== "open") return null;
  if (
    typeof trade.entrySpot !== "number" ||
    !Number.isFinite(trade.entrySpot) ||
    trade.entrySpot <= 0
  ) {
    return null;
  }

  const isLong = trade.contractType === "MULTUP";
  const notional = trade.stakeUsd * trade.multiplier;

  const tpUsd =
    typeof trade.takeProfitUsd === "number" &&
    Number.isFinite(trade.takeProfitUsd) &&
    trade.takeProfitUsd > 0
      ? trade.takeProfitUsd
      : null;

  const slUsd =
    typeof trade.stopLossUsd === "number" &&
    Number.isFinite(trade.stopLossUsd) &&
    trade.stopLossUsd > 0
      ? trade.stopLossUsd
      : null;

  const tpDelta = tpUsd !== null && notional > 0 ? (tpUsd / notional) * trade.entrySpot : null;
  const slDelta = slUsd !== null && notional > 0 ? (slUsd / notional) * trade.entrySpot : null;

  const takeProfitPrice =
    tpDelta !== null
      ? Number((isLong ? trade.entrySpot + tpDelta : trade.entrySpot - tpDelta).toFixed(2))
      : null;

  const stopLossPrice =
    slDelta !== null
      ? Number((isLong ? trade.entrySpot - slDelta : trade.entrySpot + slDelta).toFixed(2))
      : null;

  const takeProfitPct =
    tpUsd !== null && trade.stakeUsd > 0
      ? Number(((tpUsd / trade.stakeUsd) * 100).toFixed(1))
      : null;

  const stopLossPct =
    slUsd !== null && trade.stakeUsd > 0
      ? Number(((slUsd / trade.stakeUsd) * 100).toFixed(1))
      : null;

  const riskReward =
    tpUsd !== null && slUsd !== null && slUsd > 0
      ? Number((tpUsd / slUsd).toFixed(2))
      : null;

  const base: ChartOpenPosition = {
    id: trade.id,
    side: isLong ? "BUY" : "SELL",
    contractType: trade.contractType,
    entryPrice: Number(trade.entrySpot.toFixed(2)),
    takeProfitPrice,
    stopLossPrice,
    takeProfitUsd: tpUsd,
    takeProfitPct,
    stopLossUsd: slUsd,
    stopLossPct,
    riskReward,
    stakeUsd: trade.stakeUsd,
    multiplier: trade.multiplier,
    pnlUsd: trade.pnlUsd ?? null,
    pnlPct: null,
    contractId: trade.derivContractId ?? null,
    createdAt: trade.createdAt,
  };

  const floating = computeFloatingPositionMetrics(base, liveSpot);
  base.pnlUsd = floating.pnlUsd;
  base.pnlPct = floating.pnlPct;

  return base;
}

export function deriveOpenPositions(
  trades: TradeProposal[],
  liveSpot?: number | null
): ChartOpenPosition[] {
  const result: ChartOpenPosition[] = [];
  for (const trade of trades) {
    const derived = deriveOpenPositionOverlay(trade, liveSpot);
    if (derived) result.push(derived);
  }
  return result;
}

export interface TradeHistoryStats {
  totalCount: number;
  openCount: number;
  closedCount: number;
  pendingCount: number;
  rejectedCount: number;
  wins: number;
  losses: number;
  breakeven: number;
  winRatePct: number | null;
  realizedPnlUsd: number;
  floatingPnlUsd: number;
  totalPnlUsd: number;
  profitFactor: number | null;
  avgEvR: number | null;
}

/**
 * Aggregate trade journal KPIs across open, closed, pending, and rejected trades.
 */
export function computeTradeHistoryStats(
  trades: TradeProposal[],
  liveSpot?: number | null
): TradeHistoryStats {
  let openCount = 0;
  let closedCount = 0;
  let pendingCount = 0;
  let rejectedCount = 0;
  let wins = 0;
  let losses = 0;
  let breakeven = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let realizedPnlUsd = 0;
  let floatingPnlUsd = 0;
  let evSum = 0;
  let evCount = 0;

  for (const t of trades) {
    if (typeof t.expectedValueR === "number" && Number.isFinite(t.expectedValueR)) {
      evSum += t.expectedValueR;
      evCount += 1;
    }

    if (t.status === "open") {
      openCount += 1;
      const overlay = deriveOpenPositionOverlay(t, liveSpot);
      const openPnl = overlay?.pnlUsd ?? t.pnlUsd ?? 0;
      if (Number.isFinite(openPnl)) {
        floatingPnlUsd += openPnl;
      }
      continue;
    }

    if (t.status === "pending_approval") {
      pendingCount += 1;
      continue;
    }

    if (t.status === "rejected" || t.status === "failed") {
      rejectedCount += 1;
      continue;
    }

    if (t.status === "closed") {
      closedCount += 1;
      if (typeof t.pnlUsd === "number" && Number.isFinite(t.pnlUsd)) {
        realizedPnlUsd += t.pnlUsd;
        if (t.pnlUsd > 0) {
          wins += 1;
          grossProfit += t.pnlUsd;
        } else if (t.pnlUsd < 0) {
          losses += 1;
          grossLoss += Math.abs(t.pnlUsd);
        } else {
          breakeven += 1;
        }
      }
    }
  }

  const decidedClosed = wins + losses + breakeven;
  const winRatePct =
    decidedClosed > 0 ? Number(((wins / decidedClosed) * 100).toFixed(1)) : null;
  const profitFactor =
    grossLoss > 0 ? Number((grossProfit / grossLoss).toFixed(2)) : null;
  const realizedRounded = Number(realizedPnlUsd.toFixed(2));
  const floatingRounded = Number(floatingPnlUsd.toFixed(2));
  const totalRounded = Number((realizedRounded + floatingRounded).toFixed(2));
  const avgEvR = evCount > 0 ? Number((evSum / evCount).toFixed(3)) : null;

  return {
    totalCount: trades.length,
    openCount,
    closedCount,
    pendingCount,
    rejectedCount,
    wins,
    losses,
    breakeven,
    winRatePct,
    realizedPnlUsd: realizedRounded,
    floatingPnlUsd: floatingRounded,
    totalPnlUsd: totalRounded,
    profitFactor,
    avgEvR,
  };
}

function csvEscape(val: unknown): string {
  const s = val == null ? "" : String(val);
  return `"${s.replace(/"/g, '""')}"`;
}

function formatEpochIso(sec: number): string {
  if (!sec || !Number.isFinite(sec)) return "";
  return new Date(sec * 1000).toISOString();
}

export function buildTradeHistoryCsv(trades: TradeProposal[]): string {
  const header =
    "CreatedAtUtc,UpdatedAtUtc,Status,ContractType,Symbol,StakeUsd,Multiplier,EntrySpot,ExitSpot,StopLossUsd,TakeProfitUsd,PnlUsd,ExpectedValueR,DerivContractId,Reason\n";
  const rows = trades
    .map((t) =>
      [
        csvEscape(formatEpochIso(t.createdAt)),
        csvEscape(formatEpochIso(t.updatedAt)),
        csvEscape(t.status),
        csvEscape(t.contractType),
        csvEscape(t.symbol),
        csvEscape(t.stakeUsd),
        csvEscape(t.multiplier),
        csvEscape(t.entrySpot ?? ""),
        csvEscape(t.exitSpot ?? ""),
        csvEscape(t.stopLossUsd ?? ""),
        csvEscape(t.takeProfitUsd ?? ""),
        csvEscape(t.pnlUsd ?? ""),
        csvEscape(t.expectedValueR ?? ""),
        csvEscape(t.derivContractId ?? ""),
        csvEscape(t.reason ?? ""),
      ].join(",")
    )
    .join("\n");
  return header + rows;
}
