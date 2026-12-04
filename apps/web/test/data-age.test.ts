import { describe, it, expect } from "vitest";
import { dataAge, formatAge } from "../src/lib/data-age";

const NOW = Date.parse("2026-11-28T08:00:00Z");

describe("dataAge", () => {
  it("fresh: <= 1 jam", () => {
    expect(dataAge("2026-11-28T07:30:00Z", NOW).tone).toBe("fresh");
    expect(dataAge("2026-11-28T07:00:00Z", NOW).tone).toBe("fresh");
  });
  it("warn: 1–24 jam", () => {
    expect(dataAge("2026-11-28T06:00:00Z", NOW).tone).toBe("warn");
    expect(dataAge("2026-11-27T09:00:00Z", NOW).tone).toBe("warn");
  });
  it("stale: > 24 jam", () => {
    expect(dataAge("2026-11-24T14:00:00Z", NOW).tone).toBe("stale");
  });
  it("timestamp kosong/tidak valid -> unknown", () => {
    expect(dataAge(null, NOW).tone).toBe("unknown");
    expect(dataAge("bukan-tanggal", NOW).tone).toBe("unknown");
  });
  it("jam di masa depan (skew) -> fresh 0", () => {
    const a = dataAge("2026-11-28T09:00:00Z", NOW);
    expect(a.tone).toBe("fresh");
    expect(a.hours).toBe(0);
  });
});

describe("formatAge", () => {
  it("menit, jam, hari", () => {
    expect(formatAge(0.5)).toBe("30 mnt");
    expect(formatAge(3)).toBe("3 j");
    expect(formatAge(1.5)).toBe("1 j 30 mnt");
    expect(formatAge(30)).toBe("1 h 6 j");
    expect(formatAge(48)).toBe("2 h");
  });
});
