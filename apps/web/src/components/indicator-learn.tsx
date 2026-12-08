"use client";

import { useState } from "react";
import { Badge, BentoCard, DockBody, Footnote } from "./dock-ui";
import { INDICATORS, type IndicatorKey } from "../lib/indicators";

type GuideCategory = "all" | "prediction" | "macro" | "indicators" | "validation";

interface GuideCard {
  id: string;
  category: Exclude<GuideCategory, "all">;
  title: string;
  subtitle?: string;
  indicatorKey?: IndicatorKey;
  apa: string;
  caraBaca: string;
  catatan: string;
}

const CATEGORIES: Array<{ id: GuideCategory; label: string }> = [
  { id: "all", label: "All" },
  { id: "prediction", label: "AI Model" },
  { id: "macro", label: "Macro & Units" },
  { id: "indicators", label: "Chart & Indicators" },
  { id: "validation", label: "OOS Validation" },
];

const GUIDE_CARDS: GuideCard[] = [
  {
    id: "stage-1",
    category: "prediction",
    title: "Stage 1 · Macro Release",
    subtitle: "Model Makro AI (Sebab)",
    apa: "Tahap pertama memprediksi angka NFP, CPI, Core PCE, atau probabilitas Cut/Hold/Hike FOMC sebelum jadwal rilis resmi AS.",
    caraBaca:
      "Bandingkan proyeksi P50 dengan periode sebelumnya (prev). Untuk FOMC, perhatikan persentase peluang Cut / Hold / Hike.",
    catatan:
      "Stage 1 berbicara tentang indikator ekonomi AS, sedangkan dampaknya ke harga emas dihitung di Stage 2.",
  },
  {
    id: "stage-2",
    category: "prediction",
    title: "Stage 2 · Dampak XAU/USD",
    subtitle: "Model Respons Emas (Akibat)",
    apa: "Mengestimasi rentang ayunan 1 jam (High–Low) serta pita risiko P10–P90 perubahan harga emas saat jam pengumuman rilis.",
    caraBaca:
      "Angka ΔXAU P50 adalah rata-rata berbobot dari 3 skenario rilis (Hawkish, Hold/Sesuai, Dovish).",
    catatan:
      "10 pips = $1.00 / troy oz. Target terjangkar dihitung dari harga live saat ini ditambah proyeksi ΔXAU P50.",
  },
  {
    id: "macro-theory-vs-ai",
    category: "prediction",
    title: "Efek Priced-In",
    subtitle: "Mengapa Teori Makro & Empiris AI Bisa Berbeda",
    apa: "Saat konsensus pasar sudah 90%+ terserap sebelum rilis, harga emas kerap sudah turun lebih dulu lalu berbalik memantul (whipsaw 2 arah) saat pengumuman keluar.",
    caraBaca:
      "Status 'Teori & AI Sepakat' menandakan reaksi searah teori baku. Status 'Priced-In · Rawan 2 arah' mengingatkan tingginya risiko sapuan sumbu atas-bawah.",
    catatan:
      "Saat kondisi divergen, AI Agent otomatis memoderasi skor pilar event untuk menjaga risiko.",
  },
  {
    id: "fomc-and-bps",
    category: "macro",
    title: "bps (basis points)",
    subtitle: "Satuan Perubahan Suku Bunga",
    apa: "1 bps = 0.01% (100 bps = 1.00%). Kenaikan suku bunga +25 bps setara dengan +0.25%.",
    caraBaca:
      "Angka proyeksi FOMC seperti +12.9 bps merupakan nilai ekspektasi berbobot dari peluang Hike (+25 bps), Hold (0 bps), dan Cut (-25 bps).",
    catatan:
      "Konferensi pers The Fed & dot plot 30 menit setelah keputusan sering memicu gelombang volatilitas lanjutan.",
  },
  {
    id: "pips-vs-usd",
    category: "macro",
    title: "Pips vs USD (XAU)",
    subtitle: "Konversi Jarak Harga Emas",
    apa: "Pada instrumen XAU/USD di platform ini, 10 pips setara $1.00 per troy ounce (1 pip = $0.10).",
    caraBaca:
      "Rentang ayunan ~$29.1 berarti pergerakan sekitar 291 pips dari harga terendah ke tertinggi selama 1 jam rilis.",
    catatan:
      "Gunakan konversi ini untuk mengukur jarak Stop Loss dan Take Profit yang realistis terhadap volatilitas event.",
  },
  {
    id: "inflation-cpi-pce-ppi",
    category: "macro",
    title: "CPI m/m vs y/y",
    subtitle: "Inflasi Bulanan & Tahunan AS",
    apa: "m/m mengukur perubahan inflasi dari bulan lalu (momentum jangka pendek); y/y membandingkan terhadap bulan yang sama tahun lalu (acuan target 2% The Fed).",
    caraBaca:
      "Data inflasi aktual di atas konsensus berpotensi membuat The Fed lebih hawkish sehingga menekan harga emas secara teori makro.",
    catatan:
      "Core CPI & Core PCE mengeluarkan komponen pangan dan energi agar tren inflasi inti terlihat lebih bersih.",
  },
  {
    id: "surprise-cot-vader",
    category: "macro",
    title: "COT Net Position",
    subtitle: "Posisi Spekulan Institusi (CFTC)",
    apa: "Laporan mingguan CFTC yang mencatat selisih kontrak beli (Long) dikurangi jual (Short) pelaku Non-Commercial besar di pasar futures emas AS.",
    caraBaca:
      "Net positif menandakan institusi dominan memegang kontrak beli. Jika persentase Long ekstrem (>75%), pasar rawan profit-taking mendadak saat kejutan hawkish.",
    catatan:
      "Rilis laporan mingguan tersedia di tab Daily Report.",
  },
  {
    id: "ind-ma",
    category: "indicators",
    indicatorKey: "ma",
    title: "MA20 & BB20",
    subtitle: "Tren Jangka Menengah & Volatilitas",
    apa: "MA20 menghaluskan tren 20 candle terakhir; Bollinger Bands (BB20) mengukur pelebaran atau penyempitan volatilitas ±2 standar deviasi.",
    caraBaca:
      "Pita BB menyempit menandakan fase akumulasi sebelum breakout; harga di atas MA20 mencerminkan bias naik.",
    catatan:
      "Aktifkan lewat menu Indikator di bilah atas.",
  },
  {
    id: "ind-rsi",
    category: "indicators",
    indicatorKey: "rsi",
    title: "RSI (14)",
    subtitle: "Indikator Momentum 0–100",
    apa: "Mengukur kekuatan dorongan naik dibanding turun selama 14 candle terakhir.",
    caraBaca:
      "Area >70 menandakan jenuh beli (overbought) dan <30 menandakan jenuh jual (oversold).",
    catatan:
      "Saat tren makro sangat kuat, RSI dapat bertahan lama di area ekstrem.",
  },
  {
    id: "walk-forward-oos",
    category: "validation",
    title: "Walk-Forward OOS & Archive",
    subtitle: "Uji Ketahanan Tanpa Mengintip Masa Depan",
    apa: "Model dilatih berurutan hanya menggunakan data sebelum tiap rilis, lalu diuji di periode berikutnya yang belum pernah terlihat.",
    caraBaca:
      "Brier Score/MAE di bawah baseline, Interval 80% mendekati 80%, dan Range Rank IC positif tinggi menandakan model terkalibrasi baik.",
    catatan:
      "Detail lengkap beserta arsip permanen Prediksi vs Aktual tersedia di tombol Model Diagnostics pada tab Event Prediction.",
  },
];

export function IndicatorLearnPanel({ active }: { active: Record<IndicatorKey, boolean> }) {
  const [selectedCat, setSelectedCat] = useState<GuideCategory>("all");

  const filtered = GUIDE_CARDS.filter(
    (c) => selectedCat === "all" || c.category === selectedCat
  );

  return (
    <DockBody className="space-y-3">
      {/* Filter Pills */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-ui-border bg-ui-canvas p-0.5">
          {CATEGORIES.map((cat) => {
            const isSel = selectedCat === cat.id;
            return (
              <button
                key={cat.id}
                type="button"
                onClick={() => setSelectedCat(cat.id)}
                className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors ${
                  isSel
                    ? "bg-ui-elevated text-ui-ink"
                    : "text-ui-ink-secondary hover:text-ui-ink"
                }`}
              >
                {cat.label}
              </button>
            );
          })}
        </div>

        <span className="text-[11px] text-ui-ink-secondary">
          Panduan ringkas istilah &amp; cara baca terminal Aurum
        </span>
      </div>

      {/* Default "All" view: OpenPencil Page 07 3-Column Bento Guide */}
      {selectedCat === "all" ? (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
          {/* Column 1: Prediksi 2-Tahap */}
          <BentoCard title="1 · Prediksi 2-Tahap">
            <div className="space-y-2.5">
              <div className="rounded-lg border border-ui-border-subtle bg-ui-canvas/60 p-3 space-y-1">
                <div className="text-xs font-semibold text-ui-ink">Stage 1 · Macro Release</div>
                <p className="text-[11px] text-ui-ink-secondary leading-relaxed">
                  Memprediksi angka NFP, CPI, PCE, atau probabilitas Cut/Hold/Hike FOMC sebelum jadwal rilis.
                </p>
              </div>
              <div className="rounded-lg border border-ui-border-subtle bg-ui-canvas/60 p-3 space-y-1">
                <div className="text-xs font-semibold text-ui-ink">Stage 2 · Dampak XAU/USD</div>
                <p className="text-[11px] text-ui-ink-secondary leading-relaxed">
                  Mengestimasi rentang ayunan 1 jam (High–Low) serta pita risiko P10–P90 harga emas.
                </p>
              </div>
              <div className="rounded-lg border border-ui-warn-border bg-ui-warn-bg/50 p-3 space-y-1">
                <div className="text-xs font-semibold text-ui-warn">Efek Priced-In</div>
                <p className="text-[11px] text-ui-ink-secondary leading-relaxed">
                  Saat konsensus sudah 90%+ terserap, harga sering bergerak berlawanan atau whipsaw 2 arah saat rilis.
                </p>
              </div>
            </div>
          </BentoCard>

          {/* Column 2: Satuan & Glosarium */}
          <BentoCard title="2 · Satuan &amp; Glosarium">
            <div className="divide-y divide-ui-border-subtle">
              {[
                {
                  term: "bps (basis points)",
                  desc: "1 bps = 0.01% · 25 bps = 0.25% (satuan suku bunga FOMC)",
                },
                {
                  term: "Pips vs USD (XAU)",
                  desc: "10 pips = $1.00 / troy oz (mis. ~291p = ~$29.1)",
                },
                {
                  term: "P10 / P50 / P90",
                  desc: "Batas bawah, median utama, dan batas atas (pita risiko 80%)",
                },
                {
                  term: "CPI m/m vs y/y",
                  desc: "Perubahan bulanan vs tahunan terhadap tahun lalu",
                },
                {
                  term: "COT Net Position",
                  desc: "Posisi bersih kontrak Long − Short spekulan Non-Commercial",
                },
              ].map((item) => (
                <div key={item.term} className="py-2 first:pt-0 last:pb-0 space-y-0.5">
                  <div className="text-xs font-semibold text-ui-ink">{item.term}</div>
                  <div className="text-[11px] text-ui-ink-secondary leading-snug">{item.desc}</div>
                </div>
              ))}
            </div>
          </BentoCard>

          {/* Column 3: Indikator & Chart */}
          <BentoCard title="3 · Indikator &amp; Chart">
            <div className="space-y-2.5">
              <div className="rounded-lg border border-ui-border-subtle bg-ui-canvas/60 p-3 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-ui-ink">MA20 &amp; Bollinger Bands</span>
                  {(active.ma || active.bb) && <Badge tone="blue">Active</Badge>}
                </div>
                <p className="text-[11px] text-ui-ink-secondary leading-relaxed">
                  Mengukur arah tren jangka menengah serta pelebaran/penyempitan volatilitas sebelum rilis berita.
                </p>
              </div>
              <div className="rounded-lg border border-ui-border-subtle bg-ui-canvas/60 p-3 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-ui-ink">RSI (14)</span>
                  {active.rsi && <Badge tone="blue">Active</Badge>}
                </div>
                <p className="text-[11px] text-ui-ink-secondary leading-relaxed">
                  Zona jenuh beli (&gt;70) / jenuh jual (&lt;30) untuk mendeteksi risiko snapback atau momentum ekstrem.
                </p>
              </div>
              <div className="rounded-lg border border-ui-border-subtle bg-ui-canvas/60 p-3 space-y-1">
                <div className="text-xs font-semibold text-ui-ink">Event Overlay &amp; Drawing</div>
                <p className="text-[11px] text-ui-ink-secondary leading-relaxed">
                  Penanda rilis makro di bawah candle + alat Trendline, Horizontal Level, dan Price Measure.
                </p>
              </div>
            </div>
          </BentoCard>
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {filtered.map((card) => {
            const isActive = card.indicatorKey ? Boolean(active[card.indicatorKey]) : false;
            return (
              <div
                key={card.id}
                className={`rounded-xl border p-4 space-y-2 transition-colors ${
                  isActive
                    ? "border-ui-bull-border bg-ui-surface"
                    : "border-ui-border bg-ui-surface"
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                      {card.indicatorKey && (
                        <span
                          className="w-2.5 h-2.5 rounded-full shrink-0"
                          style={{ backgroundColor: INDICATORS[card.indicatorKey].color }}
                        />
                      )}
                      <h4 className="text-xs font-semibold text-ui-ink leading-snug">
                        {card.title}
                      </h4>
                    </div>
                    {card.subtitle && (
                      <div className="text-[10px] text-ui-ink-muted mt-0.5">{card.subtitle}</div>
                    )}
                  </div>
                  {isActive && <Badge tone="blue">Active</Badge>}
                </div>

                <div>
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-ui-ink-muted">
                    Pengertian
                  </div>
                  <p className="text-[11px] leading-relaxed text-ui-ink-secondary mt-0.5">
                    {card.apa}
                  </p>
                </div>
                <div>
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-ui-ink-muted">
                    Cara Membaca
                  </div>
                  <p className="text-[11px] leading-relaxed text-ui-ink-secondary mt-0.5">
                    {card.caraBaca}
                  </p>
                </div>
                <div>
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-ui-ink-muted">
                    Catatan
                  </div>
                  <p className="text-[11px] leading-relaxed text-ui-ink-muted mt-0.5">
                    {card.catatan}
                  </p>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <Footnote>
        Seluruh metrik probabilitas, skenario XAU/USD, dan indikator teknikal disediakan untuk riset serta edukasi pasar.
      </Footnote>
    </DockBody>
  );
}

export default IndicatorLearnPanel;
