import { describe, it, expect } from "vitest";
import { activeSessions } from "../src/lib/sessions";

function activeAt(hour: number): string[] {
  return activeSessions(hour)
    .filter((s) => s.active)
    .map((s) => s.key);
}

describe("activeSessions (jam UTC)", () => {
  it("malam: hanya Asia", () => {
    expect(activeAt(0)).toEqual(["asia"]);
    expect(activeAt(7)).toEqual(["asia"]);
  });

  it("08 UTC: London mulai, Asia selesai (batas eksklusi)", () => {
    expect(activeAt(8)).toEqual(["london"]);
  });

  it("siang 10 UTC: London saja; 13–16 overlap London+NY", () => {
    expect(activeAt(10)).toEqual(["london"]);
    expect(activeAt(13).sort()).toEqual(["london", "ny"]);
    expect(activeAt(15).sort()).toEqual(["london", "ny"]);
  });

  it("16 UTC: NY saja; 21 UTC tutup semua", () => {
    expect(activeAt(16)).toEqual(["ny"]);
    expect(activeAt(20)).toEqual(["ny"]);
    expect(activeAt(21)).toEqual([]);
    expect(activeAt(23)).toEqual([]);
  });
});
