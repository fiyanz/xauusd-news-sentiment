# Laporan Evaluasi Terpadu: Fair Baseline vs Full Sentiment Model (XAUUSD)

## 1. Ringkasan Eksekutif & Metodologi
- **Target Utama**: Return kontinu 4H ($R_{4\text{H}}$).
- **Unit Analisis**: Bucket 4-Jam & Jendela Rilis Event Berdampak Tinggi ($N = 5206$ baris pada Set Uji Out-of-Time).
- **Desain Pengujian Adil (Fair Comparison)**:
  - **Fair Baseline**: `XGBoost` (XGBRegressor) pada 21 fitur makro/event — `models/champion_fair_model.joblib` → `baseline_model` + `baseline_feature_cols`.
  - **Full Model**: `Ridge_Linear` pada 44 fitur (Baseline + Fitur Sentimen Berita + *Topic Interaction Terms*).

## 2. Hasil Komparasi Out-of-Time Test Set
| Metrik Kuantitatif | Fair Baseline (XGBoost) | Full Model (Ridge_Linear) | Delta (Full - Base) | Interpretasi |
| :--- | :---: | :---: | :---: | :--- |
|| **Jumlah Fitur** | 21 | 44 | +23 | Dimensi fitur diperluas dengan interaksi teks |
|| **Spearman Rank IC** | **+0.0410** | **+0.0324** | **-0.0086** | Baseline makro lebih unggul secara IC |
|| **IC p-value** | 0.00306 | 0.01943 | — | Nilai signifikansi statistik korelasi |
|| **Quintile Return Spread ($Q_5 - Q_1$)** | +0.000496 | +0.000372 | -0.000124 | Selisih return kuantil teratas vs terbawah |
|| **Directional Hit Ratio (|R| > 0.5σ)** | 52.59% | 51.92% | -0.67% | Akurasi arah pada pergerakan signifikan |
|| **Hit Ratio p-value (binomial)** | 0.00167 | 0.02007 | — | Uji dua-arah terhadap 50% |
|| **Hit Ratio CI95 (Wilson)** | [0.5098, 0.5419] | [0.5031, 0.5352] | — | Interval kepercayaan 95% |
|| **Pesaran-Timmermann Test (Stat / p)** | 2.24 (p=0.012) | 2.22 (p=0.013) | — | Uji non-parametrik independensi arah pasar |
|| **Kontrol Negatif (Shuffled Labels IC)** | +0.0051 | +0.0039 | — | Mendekati 0, membuktikan ketiadaan kebocoran temporal |

## 3. Temuan Ilmiah & Kesimpulan Kuantitatif
1. **Bukti Nilai Tambah Sentimen Teks**:
   - Model Lengkap dengan fitur interaksi topik menghasilkan Rank IC sebesar **+0.0324** (p = 0.01943) dan Directional Hit Ratio **51.92%** (p = 0.02007, CI95 [0.5031, 0.5352]) pada data uji *out-of-time*.
   - TIDAK ada bukti statistik bahwa sentimen menambah nilai (p >= 0.05). Delta positif pada titik ini masih mungkin berasal dari kebetulan.
   - `sentiment_adds_value = false` (basis: `full model rank IC > baseline rank IC, paired bootstrap p < 0.05`).
2. **Kepatuhan Kuantitatif (FR-10)**:
   - Evaluasi ini adalah studi empiris daya prediksi informasi, bukan rekomendasi sinyal transaksi beli/jual.
   - Sinyal dievaluasi dengan uji kontrol negatif dan uji non-parametrik Pesaran-Timmermann; klaim signifikansi hanya diajukan bila p < 0.05.
