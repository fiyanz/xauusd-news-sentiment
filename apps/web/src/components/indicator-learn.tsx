"use client";

import { useState } from "react";
import { Badge } from "./dock-ui";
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
  { id: "all", label: "Semua" },
  { id: "prediction", label: "Prediksi Stage 1 & 2" },
  { id: "macro", label: "Variabel Makro & Pasar" },
  { id: "indicators", label: "Indikator Grafik" },
  { id: "validation", label: "Validasi Model (OOS)" },
];

const GUIDE_CARDS: GuideCard[] = [
  // 1. Prediksi Stage 1 & 2
  {
    id: "stage-1",
    category: "prediction",
    title: "Stage 1 · Proyeksi Data Ekonomi",
    subtitle: "Model Makro AI (Sebab)",
    apa: "Tahap pertama memprediksi angka atau keputusan ekonomi AS sebelum data resmi diumumkan (misalnya suku bunga FOMC, inflasi CPI/PCE, atau tenaga kerja NFP).",
    caraBaca:
      "Bandingkan angka proyeksi utama (P50) dengan angka periode sebelumnya (prev). Untuk FOMC, lihat persentase peluang Cut / Hold / Hike yang mencerminkan arah keputusan bank sentral.",
    catatan:
      "Stage 1 berbicara soal angka ekonomi AS, bukan harga emas langsung. Dampaknya ke harga emas dihitung di Stage 2.",
  },
  {
    id: "stage-2",
    category: "prediction",
    title: "Stage 2 · Proyeksi Dampak XAU/USD",
    subtitle: "Model Respons Emas (Akibat)",
    apa: "Tahap kedua menerjemahkan probabilitas & angka Stage 1 menjadi perkiraan perubahan harga emas XAU/USD saat jam pengumuman rilis (dalam $ dan pips; 10 pips = $1).",
    caraBaca:
      "Angka ΔXAU P50 adalah rata-rata berbobot dari 3 skenario rilis (Hawkish, Sesuai/Hold, Dovish) dikalikan peluangnya masing-masing.",
    catatan:
      "Target terjangkar dihitung dari harga live saat ini ditambah ΔXAU P50 agar tetap sinkron dengan pergerakan spot di grafik.",
  },
  {
    id: "quantiles-p10-p50-p90",
    category: "prediction",
    title: "Kuantil P10 · P50 · P90",
    subtitle: "Estimasi Utama vs Rentang Ketidakpastian",
    apa: "Tiga titik persentil dari distribusi prediksi model regresi kuantil: P50 (nilai tengah), P10 (batas bawah pesimistis), dan P90 (batas atas optimistis).",
    caraBaca:
      "P50 adalah skenario pusat paling representatif. Jarak antara P10 hingga P90 membentuk pita keyakinan 80% — makin lebar jaraknya, makin tinggi ketidakpastian pasar.",
    catatan:
      "P10–P90 pada Stage 2 adalah batas risiko perubahan arah bersih (close vs pra-rilis), bukan lebar ayunan high–low.",
  },
  {
    id: "range-vs-p10-p90",
    category: "prediction",
    title: "Rentang Ayunan 1 Jam vs P10–P90",
    subtitle: "Lebar Gejolak Harga Saat Rilis",
    apa: "Rentang ayunan 1 jam adalah estimasi total jarak tertinggi ke terendah (High–Low) candle XAU/USD selama 1 jam pengumuman berita.",
    caraBaca:
      "Meski arah bersih (P50) kecil/netral (mis. +$0,80), harga emas sering menyapu atas-bawah selebar rentang ayunan ($20–$32 / 200–320p) sebelum menetap.",
    catatan:
      "Gunakan Rentang Ayunan untuk mengantisipasi jarak Stop Loss atau volatilitas dua arah saat detik-detik rilis berita.",
  },
  {
    id: "volatility-regime",
    category: "prediction",
    title: "Regime Volatilitas (TINGGI / NORMAL / RENDAH)",
    subtitle: "Skala Seragam Lintas 4 Event",
    apa: "Klasifikasi seberapa besar potensi ayunan 1 jam suatu event dibanding distribusi historis gabungan keempat event makro (FOMC, CPI, Core PCE, NFP).",
    caraBaca:
      "TINGGI berada di sepertiga atas historis lintas event (umumnya FOMC & NFP >260 pips); NORMAL di sepertiga tengah; RENDAH di sepertiga bawah.",
    catatan:
      "Karena skalanya seragam antar-event, event dengan rentang gerak lebih besar tidak lagi berlabel lebih rendah dari event yang lebih tenang.",
  },
  {
    id: "macro-theory-vs-ai",
    category: "prediction",
    title: "Teori Makro vs Empiris AI (Efek Priced-In)",
    subtitle: "Alasan Arah Bisa Sepakat atau Berbeda",
    apa: "Perbandingan dua sudut pandang: arah baku teori makro (data AS kuat/hawkish menekan emas) melawan pola nyata yang dipelajari AI dari data historis.",
    caraBaca:
      "Status 'Teori & AI Sepakat' (seperti CPI/NFP) berarti pola historis cocok dengan teori. Status 'Efek Priced-In' (mis. FOMC) menandakan pasar kerap sudah menurunkan emas sebelum rilis, lalu memantul naik saat pengumuman.",
    catatan:
      "Saat berstatus Efek Priced-In, AI Agent otomatis memoderasi skor pilar event agar lebih berhati-hati terhadap whipsaw dua arah.",
  },
  {
    id: "slope-and-saliency",
    category: "prediction",
    title: "Slope DL (p/1σ) & Saliensi Point-in-Time",
    subtitle: "Sensitivitas & Faktor Pendorong Prediksi",
    apa: "Slope DL mengukur berapa pips proyeksi emas berubah tiap kenaikan kejutan hawkish +1 standar deviasi (1σ). Saliensi menunjukkan fitur pra-rilis paling berpengaruh di Stage 1.",
    caraBaca:
      "Slope negatif (mis. -20p/1σ) berarti kejutan hawkish mendorong emas turun. Kontribusi positif/negatif di Saliensi menandakan faktor mana yang mengerek atau menahan proyeksi.",
    catatan:
      "Seluruh fitur Saliensi mematuhi aturan Point-in-Time (hanya data yang sudah terbit sebelum jadwal rilis).",
  },

  // 2. Variabel Makro & Pasar
  {
    id: "fomc-and-bps",
    category: "macro",
    title: "FOMC & Satuan bps (Basis Points)",
    subtitle: "Suku Bunga Bank Sentral AS (The Fed)",
    apa: "FOMC menetapkan suku bunga acuan AS (Federal Funds Rate). 100 bps = 1,00% (jadi +25 bps = kenaikan +0,25%).",
    caraBaca:
      "Cut = pangkas bunga (-25 bps), Hold = tahan tetap (0 bps), Hike = naikkan bunga (+25 bps). Proyeksi misal +10,2 bps adalah nilai ekspektasi dari pembobotan peluang Hike/Hold/Cut.",
    catatan:
      "Selain keputusan suku bunga utama, pernyataan proyeksi ekonomi (dot plot) dan konferensi pers 30 menit setelahnya sering memicu ayunan kedua.",
  },
  {
    id: "inflation-cpi-pce-ppi",
    category: "macro",
    title: "CPI, Core PCE, PPI & Arti m/m · y/y",
    subtitle: "Indikator Inflasi Konsumen & Produsen AS",
    apa: "CPI mengukur inflasi konsumen; Core CPI/PCE mengeluarkan harga pangan & energi yang bergejolak; PPI mengukur harga di tingkat produsen. m/m = bulanan, y/y = tahunan.",
    caraBaca:
      "m/m menunjukkan tekanan harga terbaru dari bulan lalu. y/y membandingkan harga terhadap bulan sama tahun lalu (acuan target inflasi The Fed sebesar 2%).",
    catatan:
      "Inflasi yang lebih panas dari perkiraan meningkatkan peluang The Fed bersikap ketat (hawkish) sehingga berpotensi menekan harga emas.",
  },
  {
    id: "labor-nfp-unrate-wage",
    category: "macro",
    title: "NFP, Tingkat Pengangguran & Pertumbuhan Upah",
    subtitle: "Kesehatan Pasar Tenaga Kerja AS",
    apa: "NFP mencatat tambahan pekerjaan baru non-pertanian (dalam ribuan/K); UNRATE mencatat persentase pengangguran; Wage m/m & y/y melacak kenaikan upah per jam.",
    caraBaca:
      "NFP tinggi + pengangguran rendah + upah naik cepat menandakan ekonomi panas (mendukung USD, cenderung menekan XAU/USD secara teori makro).",
    catatan:
      "Revisi data NFP bulan sebelumnya sering membuat reaksi emas berbalik arah meski angka utama sesuai ekspektasi.",
  },
  {
    id: "fedwatch-us2y",
    category: "macro",
    title: "CME FedWatch (ZQ=F), US 2Y & Kurva 2s10s",
    subtitle: "Ekspektasi Suku Bunga Berbasis Harga Pasar",
    apa: "ZQ=F adalah kontrak berjangka suku bunga The Fed di bursa CME; US 2Y adalah imbal hasil obligasi AS 2 tahun; 2s10s adalah selisih yield 10Y dikurangi 2Y.",
    caraBaca:
      "Angka CME FedWatch mencerminkan taruhan uang nyata pelaku pasar berjangka, sehingga bisa berbeda dengan probabilitas model AI historis di bagian atas Stage 1.",
    catatan:
      "US 2Y sangat sensitif terhadap ekspektasi FOMC berikutnya — kenaikan tajam US 2Y umumnya memperkuat Dolar AS dan menekan XAU/USD.",
  },
  {
    id: "surprise-cot-vader",
    category: "macro",
    title: "Kejutan (σ), CFTC COT & Skor Sentimen VADER",
    subtitle: "Parameter Tab Studi Event, Laporan & Berita",
    apa: "Kejutan (σ) mengukur penyimpangan rilis aktual terhadap acuan dalam standar deviasi. CFTC COT melacak kontrak beli (Long) vs jual (Short) institusi besar. VADER menilai nada berita (-1 s.d. +1).",
    caraBaca:
      "Deviasi > ±1,5σ tergolong kejutan besar; COT Net positif menandakan posisi bersih beli institusional; skor VADER ≥ +0,05 condong mendukung narasi emas positif.",
    catatan:
      "Sentimen berita berfungsi sebagai konteks pendukung, bukan pemicu utama sebesar rilis data makro jadwal resmi.",
  },

  // 3. Indikator Grafik
  {
    id: "ind-ma",
    category: "indicators",
    indicatorKey: "ma",
    title: INDICATORS.ma.label,
    apa: "Rata-rata harga penutupan 20 candle terakhir untuk melihat arah tren jangka pendek dengan garis halus.",
    caraBaca:
      "Harga di atas garis MA 20 umumnya mencerminkan bias beli, sedangkan di bawahnya menunjukkan tekanan jual.",
    catatan:
      "Hindari memakainya sebagai sinyal tunggal saat pasar datar (sideways), karena harga akan sering menembus garis bolak-balik.",
  },
  {
    id: "ind-bb",
    category: "indicators",
    indicatorKey: "bb",
    title: INDICATORS.bb.label,
    apa: "Tiga pita di sekitar MA 20 yang melebar atau menyempit mengikuti dua standar deviasi volatilitas harga.",
    caraBaca:
      "Pita menyempit menandakan fase tenang sebelum pergerakan besar; pita melebar menandakan volatilitas sedang tinggi.",
    catatan:
      "Jangan langsung melawan arah hanya karena harga menyentuh pita atas/bawah. Saat tren kuat, harga bisa terus menempel di tepi pita.",
  },
  {
    id: "ind-rsi",
    category: "indicators",
    indicatorKey: "rsi",
    title: INDICATORS.rsi.label,
    apa: "Mengukur kekuatan momentum naik dibanding turun selama 14 candle terakhir pada skala 0 hingga 100.",
    caraBaca:
      "Di atas 70 menandakan area jenuh beli (overbought), sedangkan di bawah 30 menandakan area jenuh jual (oversold).",
    catatan:
      "Jangan menganggap RSI di bawah 30 pasti langsung memantul naik. Pada tren turun kuat, RSI bisa bertahan lama di area rendah.",
  },

  // 4. Validasi Model (OOS)
  {
    id: "walk-forward-oos",
    category: "validation",
    title: "Validasi Walk-Forward OOS (4 Fold)",
    subtitle: "Uji Ketahanan Model Tanpa Mengintip Masa Depan",
    apa: "Metode pengujian berurutan waktu (Expanding Window): model dilatih hanya pada data masa lalu (Train/Val) lalu diuji pada data masa depan yang belum pernah dilihat (OOS Test).",
    caraBaca:
      "Konsistensi nilai di keempat Fold membuktikan performa model bukan kebetulan pada satu periode waktu tertentu saja.",
    catatan:
      "Arsitektur terbaik di tiap event (LSTM, GRU, atau Temporal Transformer) dipilih otomatis berdasarkan skor OOS Walk-Forward.",
  },
  {
    id: "brier-and-mae",
    category: "validation",
    title: "Akurasi OOS, Brier Score & Skill MAE",
    subtitle: "Ukuran Ketepatan Stage 1",
    apa: "MAE adalah rata-rata selisih absolut prediksi vs aktual (untuk CPI/PCE/NFP). Brier Score mengukur ketajaman probabilitas FOMC (Cut/Hold/Hike).",
    caraBaca:
      "Makin kecil Brier atau MAE dibanding Baseline, makin akurat model. Skill MAE positif (+) menandakan model mengalahkan tebakan standar periode lalu.",
    catatan:
      "Badge Edge OOS (Kuat / Moderat / Lemah / Setara Baseline) langsung menentukan bobot pengaruh model ini di AI Agent.",
  },
  {
    id: "cov80-and-rankic",
    category: "validation",
    title: "Cakupan P10–P90 (Cov80) & Range Rank IC",
    subtitle: "Ukuran Kalibrasi Ketidakpastian & Volatilitas",
    apa: "Cov80 mengukur berapa persen angka aktual yang benar-benar jatuh di dalam pita P10–P90. Range Rank IC mengukur ketepatan model mengurutkan event tenang vs event bergejolak.",
    caraBaca:
      "Cov80 idealnya mendekati 80%. Range Rank IC positif tinggi (> 0,40) menandakan model andal memprediksi kapan emas bergerak lebar.",
    catatan:
      "Seluruh pasangan prediksi vs aktual historis dan live dapat diaudit lewat tombol Unduh CSV di bagian Detail Validasi.",
  },
];

export function IndicatorLearnPanel({ active }: { active: Record<IndicatorKey, boolean> }) {
  const [selectedCat, setSelectedCat] = useState<GuideCategory>("all");

  const filtered = GUIDE_CARDS.filter(
    (c) => selectedCat === "all" || c.category === selectedCat
  ).sort((a, b) => {
    const aAct = a.indicatorKey ? Number(active[a.indicatorKey]) : 0;
    const bAct = b.indicatorKey ? Number(active[b.indicatorKey]) : 0;
    return bAct - aAct;
  });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {CATEGORIES.map((cat) => {
            const count =
              cat.id === "all"
                ? GUIDE_CARDS.length
                : GUIDE_CARDS.filter((c) => c.category === cat.id).length;
            const isSel = selectedCat === cat.id;
            return (
              <button
                key={cat.id}
                type="button"
                onClick={() => setSelectedCat(cat.id)}
                className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors flex items-center gap-1.5 ${
                  isSel
                    ? "bg-ex-blue text-white"
                    : "bg-ex-panel/70 text-ex-muted hover:text-ex-text hover:bg-ex-panel"
                }`}
              >
                <span>{cat.label}</span>
                <span className={`text-[10px] ${isSel ? "text-white/85" : "text-ex-muted/75"}`}>
                  {count}
                </span>
              </button>
            );
          })}
        </div>
        <span className="text-[11px] text-ex-muted">
          Klik ikon <strong className="text-ex-text">?</strong> di panel manapun atau cari istilahnya di sini.
        </span>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {filtered.map((card) => {
          const isActive = card.indicatorKey ? Boolean(active[card.indicatorKey]) : false;
          const catLabel = CATEGORIES.find((c) => c.id === card.category)?.label;
          return (
            <div
              key={card.id}
              className={`rounded-lg border p-4 space-y-2.5 transition-colors ${
                isActive
                  ? "border-ex-blue/40 bg-ex-surface"
                  : "border-ex-border bg-ex-surface/60"
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 min-w-0">
                    {card.indicatorKey ? (
                      <span
                        className="w-2.5 h-2.5 rounded-full shrink-0"
                        style={{ backgroundColor: INDICATORS[card.indicatorKey].color }}
                      />
                    ) : null}
                    <h4 className="text-xs font-semibold text-ex-text leading-snug">
                      {card.title}
                    </h4>
                  </div>
                  {card.subtitle ? (
                    <div className="text-[10px] text-ex-muted mt-0.5">{card.subtitle}</div>
                  ) : null}
                </div>
                {isActive ? (
                  <Badge tone="blue">Aktif di grafik</Badge>
                ) : catLabel ? (
                  <Badge tone="muted">{catLabel}</Badge>
                ) : null}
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
                <div className="text-[11px] font-medium text-ex-muted">Catatan penting</div>
                <p className="text-xs leading-relaxed text-ex-muted">{card.catatan}</p>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export default IndicatorLearnPanel;
