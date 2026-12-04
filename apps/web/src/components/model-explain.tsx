"use client";

import React, { useState } from "react";
import { ChevronDown } from "lucide-react";
import { DataRow, Footnote, Section } from "./dock-ui";

interface ModelExplainProps {
  significance: any;
  currentSignal?: string | null;
}

function fmtP(p: number | null | undefined): string {
  if (p === null || p === undefined) return "n/a";
  return p < 0.001 ? "<0,001" : p.toFixed(3);
}

function signalId(sig?: string | null): string {
  if (sig === "BULLISH") return "Menguat (Bullish)";
  if (sig === "BEARISH") return "Melemah (Bearish)";
  return "Datar (Netral)";
}

export function ModelExplainPanel({ significance, currentSignal }: ModelExplainProps) {
  const [expanded, setExpanded] = useState(false);
  const sig = significance;

  return (
    <Section label="Cara kerja & batasan model">
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        className="w-full flex items-center justify-between gap-3 py-2 px-3 rounded-md bg-ex-surface border border-ex-border text-xs text-ex-text hover:bg-ex-panel/60 transition-colors"
      >
        <span>
          {expanded
            ? "Sembunyikan penjelasan metodologi"
            : "Pelajari cara model menghitung proyeksi 4 jam dan batasannya"}
        </span>
        <ChevronDown
          className={`w-4 h-4 text-ex-muted transition-transform ${expanded ? "rotate-180" : ""}`}
        />
      </button>

      {expanded && (
        <div className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-5 text-xs text-ex-muted leading-relaxed">
          <div className="space-y-2.5">
            <h4 className="font-semibold text-ex-text">Alur proyeksi 4 jam</h4>
            <p>
              Model menggabungkan indikator makro (indeks dolar DXY, imbal hasil obligasi AS 10
              tahun, dan kejutan rilis ekonomi seperti CPI/NFP/FOMC) dengan fitur sentimen berita
              per jendela 4 jam. Seluruh reduksi teks hanya dilatih pada data historis lampau agar
              bebas kebocoran data masa depan.
            </p>
            <p>
              Empat kandidat (Random Forest, XGBoost, LightGBM, Ridge) dievaluasi berurutan waktu
              pada data 2010–2026. Sinyal baru dianggap <b>Menguat</b> atau <b>Melemah</b> jika
              magnitudo return melampaui ambang 0,5 kali volatilitas berjalan; di bawah ambang itu
              statusnya <b>Datar (Netral)</b>.
            </p>
            {currentSignal && (
              <p className="text-ex-text/90">
                Status saat ini: <b>{signalId(currentSignal)}</b>. Target harga dihitung dari
                persentase return model di atas harga acuan terkini, bukan kepastian arah.
              </p>
            )}
          </div>

          <div className="space-y-2">
            <h4 className="font-semibold text-ex-text">Hasil uji statistik (out-of-sample)</h4>
            {sig ? (
              <div>
                <DataRow label="Model terpilih">
                  {sig.champion_name} ({sig.test_samples?.toLocaleString("id-ID") ?? "--"} sampel uji)
                </DataRow>
                <DataRow label="Ketepatan arah signifikan" tone="blue" bold>
                  {(sig.hit_ratio_sig * 100).toFixed(1)}% (p={fmtP(sig.hit_ratio_pvalue)})
                </DataRow>
                <DataRow label="Korelasi peringkat (Rank IC)">
                  {typeof sig.rank_ic === "number" ? sig.rank_ic.toFixed(3) : sig.rank_ic} (p=
                  {fmtP(sig.rank_ic_pvalue)})
                </DataRow>
                <DataRow
                  label="Nilai tambah berita vs makro"
                  tone={sig.sentiment_adds_value ? "blue" : "yellow"}
                >
                  {sig.sentiment_adds_value
                    ? "Terbukti melampaui makro"
                    : `Belum melampaui makro (p=${fmtP(sig.paired_ic_test?.p_value)})`}
                </DataRow>
              </div>
            ) : (
              <p>Metrik evaluasi tampil setelah pipeline selesai dijalankan.</p>
            )}
            <Footnote>
              Seluruh hasil ditujukan untuk riset dan edukasi pasar (FR-10), bukan sinyal
              transaksi otomatis.
            </Footnote>
          </div>
        </div>
      )}
    </Section>
  );
}

export default ModelExplainPanel;
