/**
 * Tes indikator teknikal (modul murni src/lib/indicators.ts).
 * Nilai dihitung manual — bukan oracle library lain.
 */
import { describe, it, expect } from "vitest";
import { sma, ema, bollinger, rsi } from "../src/lib/indicators";

describe("sma", () => {
  it("jendela berjalan; null sebelum periode terpenuhi", () => {
    const out = sma([1, 2, 3, 4, 5], 3);
    expect(out.map((p) => p.value)).toEqual([null, null, 2, 3, 4]);
    expect(out.map((p) => p.index)).toEqual([0, 1, 2, 3, 4]);
  });

  it("period 0 -> semua null (tidak ada divisi nol)", () => {
    expect(sma([1, 2], 0).every((p) => p.value === null)).toBe(true);
  });

  it("input kosong -> output kosong", () => {
    expect(sma([], 3)).toEqual([]);
  });
});

describe("ema", () => {
  it("seed SMA lalu smoothing alpha=2/(p+1) — kasus alpha 0.5 eksak", () => {
    // period 3, alpha 0.5: seed (1+2+3)/3=2, lalu 0.5*next+0.5*prev
    const out = ema([1, 2, 3, 4, 5, 6], 3);
    expect(out.map((p) => p.value)).toEqual([null, null, 2, 3, 4, 5]);
  });

  it("panjang input < period -> semua null", () => {
    expect(ema([1, 2], 3).every((p) => p.value === null)).toBe(true);
  });
});

describe("bollinger", () => {
  it("middle = SMA; pita = k*std populasi jendela (angka manual)", () => {
    const res = bollinger([1, 2, 3, 4, 5], 3, 2);
    const sd = Math.sqrt(2 / 3);
    expect(res.middle.map((p) => p.value)).toEqual([null, null, 2, 3, 4]);
    expect(res.upper[2]!.value).toBeCloseTo(2 + 2 * sd, 10);
    expect(res.lower[2]!.value).toBeCloseTo(2 - 2 * sd, 10);
    expect(res.upper[4]!.value).toBeCloseTo(4 + 2 * sd, 10);
    expect(res.lower[4]!.value).toBeCloseTo(4 - 2 * sd, 10);
    expect(res.upper[0]!.value).toBeNull();
  });

  it("jendela konstan -> pita berhimpit di middle (std 0)", () => {
    const res = bollinger([5, 5, 5, 5], 3, 2);
    expect(res.upper[2]!.value).toBe(5);
    expect(res.lower[2]!.value).toBe(5);
  });
});

describe("rsi (Wilder)", () => {
  it("semua naik -> 100; semua turun -> 0", () => {
    const up = rsi([1, 2, 3, 4, 5, 6], 3);
    expect(up.slice(3).every((p) => p.value === 100)).toBe(true);
    const down = rsi([6, 5, 4, 3, 2, 1], 3);
    expect(down.slice(3).every((p) => p.value === 0)).toBe(true);
  });

  it("smoothing Wilder — kasus campuran period 2 (angka manual)", () => {
    // diffs: +2, -1, +2, -1, +2
    const out = rsi([1, 3, 2, 4, 3, 5], 2);
    expect(out[0]!.value).toBeNull();
    expect(out[1]!.value).toBeNull();
    expect(out[2]!.value).toBeCloseTo(66.66666666666667, 8); // rs = 1/0.5
    expect(out[3]!.value).toBeCloseTo(85.71428571428571, 8); // rs = 1.5/0.25
    expect(out[4]!.value).toBeCloseTo(54.54545454545454, 8); // rs = 0.75/0.625
    expect(out[5]!.value).toBeCloseTo(81.48148148148149, 8); // rs = 1.375/0.3125
  });

  it("input <= period -> semua null (tidak ada perubahan cukup)", () => {
    expect(rsi([1, 2, 3], 3).every((p) => p.value === null)).toBe(true);
  });
});
