import { describe, expect, it } from "vitest";
import { DerivTradingClient, type DerivTradingTransport } from "../src/deriv.js";

function makeFakeTransport(isVirtual: 0 | 1): DerivTradingTransport {
  return {
    async send(payload) {
      if (payload.authorize) {
        return {
          authorize: {
            loginid: isVirtual === 1 ? "VRTC12345" : "CR99999",
            currency: "USD",
            balance: 10000,
            is_virtual: isVirtual,
            scopes: ["read", "trade"],
          },
        };
      }
      if (payload.proposal) {
        return {
          proposal: {
            id: "prop-abc-123",
            ask_price: 10,
            spot: 3635.5,
            payout: 250,
            commission: 0.12,
            longcode: "Multiplier Up on Gold/USD",
          },
        };
      }
      if (payload.buy) {
        return {
          buy: {
            contract_id: 987654321,
            transaction_id: 112233,
            buy_price: 10,
            balance_after: 9990,
            longcode: "Multiplier Up on Gold/USD",
          },
        };
      }
      if (payload.sell) {
        return { sell: { sold_for: 12.4, transaction_id: 445566 } };
      }
      if (payload.portfolio) {
        return {
          portfolio: {
            contracts: [
              {
                contract_id: 987654321,
                symbol: "frxXAUUSD",
                contract_type: "MULTUP",
                buy_price: 10,
                longcode: "Multiplier Up on Gold/USD",
              },
            ],
          },
        };
      }
      return {};
    },
    close() {},
  };
}

describe("DerivTradingClient", () => {
  it("menolak akun Real (is_virtual = 0) saat allowRealAccount false", async () => {
    const client = new DerivTradingClient({
      appId: "1089",
      token: "real-token",
      transport: makeFakeTransport(0),
    });

    await expect(client.authorize()).rejects.toThrow(/akun Real/i);
  });

  it("mengizinkan akun Demo (is_virtual = 1), membuat proposal MULTUP, lalu buy & portfolio", async () => {
    const client = new DerivTradingClient({
      appId: "1089",
      token: "demo-token",
      transport: makeFakeTransport(1),
    });

    const acc = await client.authorize();
    expect(acc.isVirtual).toBe(true);
    expect(acc.loginId).toBe("VRTC12345");

    const prop = await client.proposeMultiplier({
      symbol: "frxXAUUSD",
      contractType: "MULTUP",
      stakeUsd: 10,
      multiplier: 100,
      stopLossUsd: 5,
      takeProfitUsd: 10,
    });
    expect(prop.proposalId).toBe("prop-abc-123");

    const buy = await client.buyContract(prop.proposalId, prop.askPrice);
    expect(buy.contractId).toBe("987654321");
    expect(buy.balanceAfter).toBe(9990);

    const portfolio = await client.getPortfolio("frxXAUUSD");
    expect(portfolio).toHaveLength(1);
    expect(portfolio[0]!.contractId).toBe("987654321");
  });
});
