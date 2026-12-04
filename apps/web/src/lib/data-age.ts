/**
 * Umur data (data-age) — menghitung seberapa basi sebuah artifact pipeline
 * (timestamp ISO) relatif waktu sekarang. Murni (tanpa Date.now di body)
 * supaya testable: pemanggil meneruskan `now`.
 *
 * Tujuannya operasional: service pipeline mati 2 hari tak terlihat lagi —
 * chip ini menyala amber/red sesuai ambang.
 */

export interface DataAge {
  /** Umur dalam jam (0 bila baru); null bila timestamp tak valid/tak ada. */
  hours: number | null;
  /** Label ringkas untuk UI, mis. "3 j", "2 h 4 j", "5 h". */
  label: string;
  /** Warna sesuai ambang. fresh = normal, warn = harus dicek, stale = basi. */
  tone: "fresh" | "warn" | "stale" | "unknown";
}

/**
 * Batas (jam): fresh ≤ 1h (pipeline sync 15–30 mnt → wajar),
 * warn 1–24h (ada keterlambatan), stale > 24h (basi — periksa service).
 */
const FRESH_HOURS = 1;
const STALE_HOURS = 24;

export function dataAge(iso: string | null | undefined, nowMs: number): DataAge {
  if (!iso) return { hours: null, label: "—", tone: "unknown" };
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return { hours: null, label: "—", tone: "unknown" };

  const hours = (nowMs - ts) / 3_600_000;
  if (hours < 0) return { hours: 0, label: "baru", tone: "fresh" }; // jam di depan (clock skew)

  const label = formatAge(hours);
  const tone: DataAge["tone"] =
    hours <= FRESH_HOURS ? "fresh" : hours <= STALE_HOURS ? "warn" : "stale";
  return { hours, label, tone };
}

/** Format jam → label pendek Indonesia: "35 mnt", "3 j", "2 h 4 j". */
export function formatAge(hours: number): string {
  if (hours < 1) {
    const mins = Math.max(1, Math.round(hours * 60));
    return `${mins} mnt`;
  }
  const h = Math.floor(hours);
  const m = Math.round((hours - h) * 60);
  if (h < 24) return m > 0 ? `${h} j ${m} mnt` : `${h} j`;
  const days = Math.floor(h / 24);
  const remH = h % 24;
  return remH > 0 ? `${days} h ${remH} j` : `${days} h`;
}
