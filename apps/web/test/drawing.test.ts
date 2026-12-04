import { describe, it, expect } from "vitest";
import { formatPriceDelta } from "../src/lib/drawing";

describe("formatPriceDelta (konvensi XAUUSD: 1 pip = 0.10 USD)", () => {
  it("positif", () => {
    expect(formatPriceDelta(1.25)).toBe("+$1.25 (+12.5 pips)");
  });
  it("negatif", () => {
    expect(formatPriceDelta(-0.35)).toBe("-$0.35 (-3.5 pips)");
  });
  it("nol", () => {
    expect(formatPriceDelta(0)).toBe("+$0.00 (+0.0 pips)");
  });
});
