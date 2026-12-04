/**
 * Sesi pasar (jam UTC) untuk indikator sesi di header. Definisi standar
 * retail: Asia 00–08, London 08–16, New York 13–21 UTC (overlap London/NY
 * 13–16 adalah kondisi nyata — bukan bug).
 */
export interface SessionInfo {
  key: "asia" | "london" | "ny";
  label: string;
  rangeUtc: string;
  active: boolean;
}

const RANGES: Record<SessionInfo["key"], { start: number; end: number; label: string; rangeUtc: string }> = {
  asia: { start: 0, end: 8, label: "Asia", rangeUtc: "00–08 UTC" },
  london: { start: 8, end: 16, label: "London", rangeUtc: "08–16 UTC" },
  ny: { start: 13, end: 21, label: "New York", rangeUtc: "13–21 UTC" },
};

/** Sesi aktif pada jam UTC tertentu (0–23). Overlap diperbolehkan. */
export function activeSessions(utcHour: number): SessionInfo[] {
  return (Object.keys(RANGES) as SessionInfo["key"][]).map((key) => {
    const r = RANGES[key];
    return {
      key,
      label: r.label,
      rangeUtc: r.rangeUtc,
      active: utcHour >= r.start && utcHour < r.end,
    };
  });
}
