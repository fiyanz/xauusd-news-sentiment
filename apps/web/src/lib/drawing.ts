/**
 * Drawing chart — tipe + helper murni (tanpa DOM).
 *
 * Titik anchor disimpan di ruang (time, price) — bukan piksel — sehingga
 * garis tetap menempel pada harga yang sama saat zoom/pan; konversi ke
 * piksel dilakukan ChartDrawings tiap render via API chart.
 */

export type DrawingTool = "trendline" | "hline" | "measure";

export interface AnchorPoint {
  time: number;
  price: number;
}

export interface Drawing {
  id: string;
  tool: DrawingTool;
  points: AnchorPoint[];
}

export const DRAWING_COLORS: Record<DrawingTool, string> = {
  trendline: "#FFD000",
  hline: "#B48EF0",
  measure: "#37D0A5",
};

/** Batas jumlah drawing (simpel dulu, memori per session). */
export const MAX_DRAWINGS = 50;

let seq = 0;
export function nextDrawingId(): string {
  seq += 1;
  return `draw-${seq}`;
}

/**
 * Format delta harga untuk tool ukur: USD + pips.
 * Konvensi XAUUSD: 1 pip = 0.10 USD (10 sen) — lazim di terminal retail.
 */
export function formatPriceDelta(deltaUsd: number): string {
  const pips = deltaUsd / 0.1;
  const sign = deltaUsd >= 0 ? "+" : "-";
  return `${sign}$${Math.abs(deltaUsd).toFixed(2)} (${sign}${Math.abs(pips).toFixed(1)} pips)`;
}
