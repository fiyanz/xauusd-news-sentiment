import type { Tone } from "../components/dock-ui";

export const FEATURE_LABELS: Record<string, string> = {
  lag_1: "Rilis Sebelumnya (Lag 1)",
  lag_2: "Rilis 2 Periode Lalu (Lag 2)",
  lag_3: "Rilis 3 Periode Lalu (Lag 3)",
  lag_6: "Rilis 6 Periode Lalu (Lag 6)",
  lag_12: "Musiman Tahunan (Lag 12)",
  roll_mean_3: "Rata-rata 3 Rilis Terakhir",
  roll_mean_6: "Rata-rata 6 Rilis Terakhir",
  roll_std_6: "Volatilitas 6 Rilis Terakhir",
  momentum_1_3: "Momentum (Terakhir − Tren 3m)",
  month_sin: "Musiman Bulan (Sin)",
  month_cos: "Musiman Bulan (Cos)",
  us10y_level: "Imbal Hasil US10Y",
  us10y_delta_5d: "Delta US10Y 5 Hari",
  us10y_delta_20d: "Delta US10Y 20 Hari",
  us10y_delta_60d: "Delta US10Y 60 Hari",
  us2y_level: "Imbal Hasil US 2Y",
  us2y_minus_fed_rate: "Spread US 2Y − Fed Rate",
  us2y_delta_20d: "Delta US 2Y 20 Hari",
  yield_curve_2s10s: "Kurva Yield 2s10s (10Y − 2Y)",
  fedfunds_implied_rate: "Rate Implied CME ZQ=F",
  fedfunds_implied_delta_bps: "Delta Implied ZQ=F (bps)",
  fedwatch_prob_cut: "Prob. Cut Pasar (CME ZQ=F)",
  fedwatch_prob_hold: "Prob. Hold Pasar (CME ZQ=F)",
  fedwatch_prob_hike: "Prob. Hike Pasar (CME ZQ=F)",
  dxy_level: "Indeks Dolar (DXY)",
  dxy_delta_5d: "Delta DXY 5 Hari",
  dxy_delta_20d: "Delta DXY 20 Hari",
  oil_level: "Harga Minyak WTI",
  oil_delta_20d: "Delta Minyak WTI 20 Hari",
  oil_delta_60d: "Delta Minyak WTI 60 Hari",
  latest_cpi_mom: "CPI m/m Bulan Berjalan",
  latest_cpi_3m_mean: "Tren CPI m/m 3 Bulan",
  latest_cpi_yoy: "Inflasi CPI y/y",
  latest_core_cpi_mom: "Core CPI m/m",
  latest_core_cpi_yoy: "Core CPI y/y",
  latest_ppi_mom: "PPI Final Demand m/m",
  latest_ppi_yoy: "PPI Final Demand y/y",
  days_since_latest_cpi: "Jeda Hari Sejak Rilis CPI",
  latest_nfp_k: "NFP Terbaru (Ribuan)",
  latest_nfp_3m_mean: "Tren NFP 3 Bulan",
  latest_unrate: "Tingkat Pengangguran (UNRATE)",
  latest_unrate_delta_1m: "Delta Pengangguran 1 Bulan",
  latest_unrate_delta_3m: "Delta Pengangguran 3 Bulan",
  latest_wage_mom: "Pertumbuhan Upah m/m",
  latest_wage_yoy: "Pertumbuhan Upah y/y",
  latest_pce_mom: "Core PCE Terakhir",
  latest_pce_3m_mean: "Tren Core PCE 3 Bulan",
  latest_fomc_rate: "Suku Bunga The Fed Saat Ini",
  latest_fomc_delta_bps: "Delta FOMC Terakhir",
  prev_rate: "Suku Bunga FOMC Sebelumnya",
  yield_minus_fed_rate: "Spread US10Y − Fed Rate",
  real_fed_rate: "Suku Bunga Riil The Fed",
  pre_news_sentiment_7d: "Sentimen Berita 7 Hari Pra-Rilis",
  pre_news_count_7d: "Volume Berita 7 Hari Pra-Rilis",
  xau_ret_5d: "Return XAU 5 Hari (H-1)",
  xau_ret_20d: "Return XAU 20 Hari (H-1)",
  xau_vol_5d: "Volatilitas XAU 5 Hari (H-1)",
  xau_ma20_dist: "Jarak XAU ke MA20 (H-1)",
  xau_rsi14_norm: "RSI14 XAU Ternormalisasi (H-1)",
  xau_atr14_pct: "ATR14 Volatilitas XAU (%)",
};

const BULAN_ID = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
const HARI_ID = ["Min", "Sen", "Sel", "Rab", "Kam", "Jum", "Sab"];

export function formatUtcShort(iso: string | null | undefined): string {
  if (!iso) return "--";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const mon = BULAN_ID[d.getUTCMonth()] ?? "";
  return `${dd} ${mon} ${d.getUTCFullYear()} · ${d.toISOString().slice(11, 16)} UTC`;
}

export function formatWibShortTime(iso: string | null | undefined): string {
  if (!iso) return "--";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "--";
  const wib = new Date(d.getTime() + 7 * 3600_000);
  const dd = String(wib.getUTCDate()).padStart(2, "0");
  const mon = BULAN_ID[wib.getUTCMonth()] ?? "";
  return `${dd} ${mon} · ${wib.toISOString().slice(11, 16)} WIB`;
}

export function formatWibAndUtc(iso: string | null | undefined): string {
  if (!iso) return "--";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const wib = new Date(d.getTime() + 7 * 3600_000);
  const hari = HARI_ID[wib.getUTCDay()] ?? "";
  const dd = String(wib.getUTCDate()).padStart(2, "0");
  const mon = BULAN_ID[wib.getUTCMonth()] ?? "";
  const yr = wib.getUTCFullYear();
  const hhmmWib = wib.toISOString().slice(11, 16);
  const utcDd = String(d.getUTCDate()).padStart(2, "0");
  const utcMon = BULAN_ID[d.getUTCMonth()] ?? "";
  const hhmmUtc = d.toISOString().slice(11, 16);
  return `${hari}, ${dd} ${mon} ${yr} · ${hhmmWib} WIB (${utcDd} ${utcMon} ${hhmmUtc} UTC)`;
}

export function formatWibDateChip(iso: string | null | undefined): string {
  if (!iso) return "--";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "--";
  const wib = new Date(d.getTime() + 7 * 3600_000);
  const dd = String(wib.getUTCDate()).padStart(2, "0");
  const mon = BULAN_ID[wib.getUTCMonth()] ?? "";
  return `${dd} ${mon}`;
}

export function formatCountdownUntil(iso: string | null | undefined): string {
  if (!iso) return "--";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "--";
  const diffMs = d.getTime() - Date.now();
  if (diffMs <= 0) return "Rilis lewat";
  const totalMin = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMin / (60 * 24));
  const hours = Math.floor((totalMin % (60 * 24)) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}h ${String(hours).padStart(2, "0")}j`;
  if (hours > 0) return `${hours}j ${String(mins).padStart(2, "0")}m`;
  return `${mins}m`;
}

export function formatMacroValue(val: number | null | undefined, code: string): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return "--";
  if (code === "nfp") return `${val >= 0 ? "+" : ""}${Math.round(val)}K`;
  if (code === "fomc") return `${val >= 0 ? "+" : ""}${val.toFixed(1)} bps`;
  return `${val.toFixed(3)}%`;
}

export function formatPipsSigned(pips: number | null | undefined): string {
  if (pips === null || pips === undefined || !Number.isFinite(pips)) return "--";
  return `${pips >= 0 ? "+" : ""}${pips.toFixed(1)}p`;
}

export function formatUsdDelta(pips: number | null | undefined): string {
  if (pips === null || pips === undefined || !Number.isFinite(pips)) return "--";
  const usd = pips / 10.0;
  return `${usd >= 0 ? "+" : "-"}$${Math.abs(usd).toFixed(2)}`;
}

export function formatUsdDeltaShort(pips: number | null | undefined): string {
  if (pips === null || pips === undefined || !Number.isFinite(pips)) return "--";
  const usd = pips / 10.0;
  return `${usd >= 0 ? "+" : "-"}$${Math.abs(usd).toFixed(1)}`;
}

export function edgeBadgeMeta(status: string | undefined): { label: string; tone: Tone } {
  switch (status) {
    case "strong":
      return { label: "Edge OOS Kuat", tone: "blue" };
    case "moderate":
      return { label: "Edge OOS Moderat", tone: "blue" };
    case "weak":
      return { label: "Edge OOS Lemah", tone: "yellow" };
    default:
      return { label: "Setara Baseline", tone: "muted" };
  }
}

export function shortCodeLabel(code: string): string {
  if (code === "pce") return "Core PCE";
  return code.toUpperCase();
}
