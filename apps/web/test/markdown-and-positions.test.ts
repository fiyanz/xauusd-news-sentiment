import { describe, expect, it } from "vitest";
import type { TradeProposal } from "@repo/types";
import {
  buildTradeHistoryCsv,
  computeFloatingPositionMetrics,
  computeTradeHistoryStats,
  deriveOpenPositionOverlay,
  deriveOpenPositions,
} from "../src/lib/trade-positions";
import {
  isSafeHttpUrl,
  stripLeakedToolCalls,
} from "../src/components/markdown-content";

function makeTrade(overrides: Partial<TradeProposal> = {}): TradeProposal {
  return {
    id: "tr_1",
    decisionId: "dec_1",
    sessionId: "ses_1",
    derivAccountId: "VRTC1234",
    isVirtual: true,
    contractType: "MULTUP",
    symbol: "frxXAUUSD",
    stakeUsd: 20,
    multiplier: 100,
    stopLossUsd: 10,
    takeProfitUsd: 20,
    proposalId: "prop_1",
    derivContractId: "777888",
    entrySpot: 2680,
    exitSpot: null,
    pnlUsd: 0,
    expectedValueR: 0.75,
    status: "open",
    reason: "EV setup",
    createdAt: 1700000000,
    updatedAt: 1700000000,
    ...overrides,
  };
}

describe("Deriv Multipliers Open Position Chart Overlay", () => {
  it("menghitung Entry, TP, SL, dan live PnL untuk posisi open MULTUP (BUY)", () => {
    // Notional = 20 * 100 = 2000; TP $20 = +1% of 2680 = +26.80 -> 2706.80
    // SL $10 = -0.5% of 2680 = -13.40 -> 2666.60
    const pos = deriveOpenPositionOverlay(makeTrade(), 2693.4);
    expect(pos).not.toBeNull();
    expect(pos!.side).toBe("BUY");
    expect(pos!.entryPrice).toBe(2680);
    expect(pos!.takeProfitPrice).toBe(2706.8);
    expect(pos!.stopLossPrice).toBe(2666.6);
    expect(pos!.pnlUsd).toBe(10);
    expect(pos!.pnlPct).toBe(50);
    expect(pos!.takeProfitUsd).toBe(20);
    expect(pos!.takeProfitPct).toBe(100);
    expect(pos!.stopLossUsd).toBe(10);
    expect(pos!.stopLossPct).toBe(50);
    expect(pos!.riskReward).toBe(2);
    expect(pos!.createdAt).toBe(1700000000);
  });

  it("menghitung metrik floating (PnL, ROI %, pipsDelta) tanpa membuat ulang objek posisi", () => {
    const pos = deriveOpenPositionOverlay(makeTrade({ stakeUsd: 50, multiplier: 100, entrySpot: 3764.26, takeProfitUsd: 62.7, stopLossUsd: 39.2 }))!;
    const floating = computeFloatingPositionMetrics(pos, 3787.44);
    expect(floating.pipsDelta).toBe(231.8);
    expect(floating.pnlUsd).toBeCloseTo(30.79, 1);
    expect(floating.pnlPct).toBeGreaterThan(60);

    // Clamped at takeProfitUsd ($62.70) if price exceeds TP
    const capped = computeFloatingPositionMetrics(pos, 3900);
    expect(capped.pnlUsd).toBe(62.7);
  });

  it("menghitung TP/SL arah terbalik dan clamp loss maksimum untuk MULTDOWN (SELL)", () => {
    const pos = deriveOpenPositionOverlay(
      makeTrade({ contractType: "MULTDOWN" }),
      2800
    );
    expect(pos).not.toBeNull();
    expect(pos!.side).toBe("SELL");
    expect(pos!.takeProfitPrice).toBe(2653.2);
    expect(pos!.stopLossPrice).toBe(2693.4);
    // Spot moved strongly against SELL -> clamped at -stakeUsd (-$20)
    expect(pos!.pnlUsd).toBe(-20);
  });

  it("hanya memetakan posisi dengan status === 'open' ke overlay chart", () => {
    const list = deriveOpenPositions([
      makeTrade({ id: "open_1", status: "open" }),
      makeTrade({ id: "pend_1", status: "pending_approval" }),
      makeTrade({ id: "closed_1", status: "closed" }),
    ]);
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe("open_1");
  });

  it("mengagregasi KPI TradeHistoryStats dan menghasilkan CSV riwayat trade", () => {
    const trades: TradeProposal[] = [
      makeTrade({ id: "open_1", status: "open", stakeUsd: 50, multiplier: 100, entrySpot: 3764.26, takeProfitUsd: 62.7, expectedValueR: 0.326 }),
      makeTrade({ id: "closed_win", status: "closed", stakeUsd: 40, pnlUsd: 30, expectedValueR: 0.45 }),
      makeTrade({ id: "closed_loss", status: "closed", stakeUsd: 25, pnlUsd: -15, expectedValueR: 0.25 }),
      makeTrade({ id: "pend_1", status: "pending_approval", expectedValueR: 0.2 }),
      makeTrade({ id: "rej_1", status: "rejected", expectedValueR: null }),
    ];
    const stats = computeTradeHistoryStats(trades, 3779.31);
    expect(stats.totalCount).toBe(5);
    expect(stats.openCount).toBe(1);
    expect(stats.closedCount).toBe(2);
    expect(stats.pendingCount).toBe(1);
    expect(stats.rejectedCount).toBe(1);
    expect(stats.wins).toBe(1);
    expect(stats.losses).toBe(1);
    expect(stats.winRatePct).toBe(50);
    expect(stats.realizedPnlUsd).toBe(15);
    expect(stats.profitFactor).toBe(2);
    expect(stats.floatingPnlUsd).toBeCloseTo(19.99, 1);
    expect(stats.totalPnlUsd).toBeCloseTo(34.99, 1);
    expect(stats.avgEvR).toBeCloseTo(0.306, 2);

    const csv = buildTradeHistoryCsv([trades[1]!]);
    expect(csv).toContain("CreatedAtUtc,UpdatedAtUtc,Status,ContractType");
    expect(csv).toContain('"closed","MULTUP","frxXAUUSD","40","100"');
  });
});

describe("Markdown Sanitizer Helpers", () => {
  it("membersihkan tag <tool_call> lengkap maupun terpotong", () => {
    const raw =
      'Analisis siap.\n<tool_call>{"name":"get_ev_decision"}</tool_call>\n**Ringkas**: Bullish\n<tool_call>{"name":"incomplete"';
    expect(stripLeakedToolCalls(raw)).toBe("Analisis siap.\n\n**Ringkas**: Bullish");
  });

  it("hanya mengizinkan URL http/https dan menolak skema berbahaya", () => {
    expect(isSafeHttpUrl("https://deriv.com")).toBe(true);
    expect(isSafeHttpUrl("http://localhost:3000")).toBe(true);
    expect(isSafeHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeHttpUrl("data:text/html,<script>")).toBe(false);
  });
});
