"use client";

import { Badge } from "./dock-ui";
import { INDICATORS, type IndicatorKey } from "../lib/indicators";

interface LearnCard {
  key: IndicatorKey;
  apa: string;
  caraBaca: string;
  salah: string;
}

const CARDS: LearnCard[] = [
  {
    key: "ma",
    apa: "Rata-rata harga penutupan 20 candle terakhir untuk melihat arah tren jangka pendek dengan garis halus.",
    caraBaca:
      "Harga di atas garis MA 20 umumnya mencerminkan bias beli, sedangkan di bawahnya menunjukkan tekanan jual.",
    salah:
      "Memakainya sebagai sinyal tunggal saat pasar datar (sideways), karena harga akan sering menembus garis bolak-balik.",
  },
  {
    key: "bb",
    apa: "Tiga pita di sekitar MA 20 yang melebar atau menyempit mengikuti dua standar deviasi volatilitas harga.",
    caraBaca:
      "Pita menyempit menandakan fase tenang sebelum pergerakan besar; pita melebar menandakan volatilitas sedang tinggi.",
    salah:
      "Langsung melawan arah hanya karena harga menyentuh pita atas/bawah. Saat tren kuat, harga bisa terus menempel di tepi pita.",
  },
  {
    key: "rsi",
    apa: "Mengukur kekuatan momentum naik dibanding turun selama 14 candle terakhir pada skala 0 hingga 100.",
    caraBaca:
      "Di atas 70 menandakan area jenuh beli (overbought), sedangkan di bawah 30 menandakan area jenuh jual (oversold).",
    salah:
      "Menganggap RSI di bawah 30 pasti langsung memantul naik. Pada tren turun kuat, RSI bisa bertahan lama di area rendah.",
  },
];

export function IndicatorLearnPanel({ active }: { active: Record<IndicatorKey, boolean> }) {
  const ordered = [...CARDS].sort((a, b) => Number(active[b.key]) - Number(active[a.key]));

  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {ordered.map((card) => {
        const isActive = active[card.key];
        return (
          <div
            key={card.key}
            className={`rounded-lg border p-4 space-y-3 transition-colors ${
              isActive
                ? "border-ex-blue/40 bg-ex-surface"
                : "border-ex-border bg-ex-surface/60"
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <span
                  className="w-2.5 h-2.5 rounded-full shrink-0"
                  style={{ backgroundColor: INDICATORS[card.key].color }}
                />
                <h4 className="text-xs font-semibold text-ex-text truncate">
                  {INDICATORS[card.key].label}
                </h4>
              </div>
              {isActive && <Badge tone="blue">Aktif di grafik</Badge>}
            </div>

            <div className="space-y-1">
              <div className="text-[11px] font-medium text-ex-muted">Pengertian</div>
              <p className="text-xs leading-relaxed text-ex-text/90">{card.apa}</p>
            </div>
            <div className="space-y-1">
              <div className="text-[11px] font-medium text-ex-muted">Cara membaca</div>
              <p className="text-xs leading-relaxed text-ex-text/90">{card.caraBaca}</p>
            </div>
            <div className="space-y-1">
              <div className="text-[11px] font-medium text-ex-muted">Yang perlu dihindari</div>
              <p className="text-xs leading-relaxed text-ex-muted">{card.salah}</p>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export default IndicatorLearnPanel;
