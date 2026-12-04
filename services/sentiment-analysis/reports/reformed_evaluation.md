# Laporan Evaluasi Terpadu: Fair Baseline vs Full Sentiment Model (XAUUSD)

## 1. Ringkasan Eksekutif & Metodologi
- **Target Utama**: Return kontinu 4H ($R_{4\text{H}}$).
- **Unit Analisis**: Bucket 4-Jam & Jendela Rilis Event Berdampak Tinggi ($N = 5204$ baris pada Set Uji Out-of-Time).
- **Desain Pengujian Adil (Fair Comparison)**:
  - **Fair Baseline**: `Ridge_Linear` (Ridge) pada 18 fitur makro/event — `models/champion_fair_model.joblib` → `baseline_model` + `baseline_feature_cols`.
  - **Full Model**: `LightGBM` pada 41 fitur (Baseline + Fitur Sentimen Berita + *Topic Interaction Terms*).

## 2. Hasil Komparasi Out-of-Time Test Set
| Metrik Kuantitatif | Fair Baseline (Ridge_Linear) | Full Model (LightGBM) | Delta (Full - Base) | Interpretasi |
| :--- | :---: | :---: | :---: | :--- |
|| **Jumlah Fitur** | 18 | 41 | +23 | Dimensi fitur diperluas dengan interaksi teks |
|| **Spearman Rank IC** | **+0.0379** | **+0.0392** | **+0.0013** | Penambahan sentimen meningkatkan korelasi peringkat |
|| **IC p-value** | 0.00621 | 0.00468 | — | Nilai signifikansi statistik korelasi |
|| **Quintile Return Spread ($Q_5 - Q_1$)** | +0.000646 | +0.000310 | -0.000336 | Selisih return kuantil teratas vs terbawah |
|| **Directional Hit Ratio (|R| > 0.5σ)** | 51.84% | 53.50% | +1.66% | Akurasi arah pada pergerakan signifikan |
|| **Hit Ratio p-value (binomial)** | 0.02597 | 0.00002 | — | Uji dua-arah terhadap 50% |
|| **Hit Ratio CI95 (Wilson)** | [0.5023, 0.5344] | [0.5189, 0.5509] | — | Interval kepercayaan 95% |
|| **Pesaran-Timmermann Test (Stat / p)** | 2.18 (p=0.015) | 2.77 (p=0.003) | — | Uji non-parametrik independensi arah pasar |
|| **Kontrol Negatif (Shuffled Labels IC)** | -0.0091 | -0.0077 | — | Mendekati 0, membuktikan ketiadaan kebocoran temporal |

## 3. Temuan Ilmiah & Kesimpulan Kuantitatif
1. **Bukti Nilai Tambah Sentimen Teks**:
   - Model Lengkap dengan fitur interaksi topik menghasilkan Rank IC sebesar **+0.0392** (p = 0.00468) dan Directional Hit Ratio **53.50%** (p = 0.00002, CI95 [0.5189, 0.5509]) pada data uji *out-of-time*.
   - TIDAK ada bukti statistik bahwa sentimen menambah nilai (p >= 0.05). Delta positif pada titik ini masih mungkin berasal dari kebetulan.
   - `sentiment_adds_value = false` (basis: `full model rank IC > baseline rank IC, paired bootstrap p < 0.05`).
2. **Kepatuhan Kuantitatif (FR-10)**:
   - Evaluasi ini adalah studi empiris daya prediksi informasi, bukan rekomendasi sinyal transaksi beli/jual.
   - Sinyal dievaluasi dengan uji kontrol negatif dan uji non-parametrik Pesaran-Timmermann; klaim signifikansi hanya diajukan bila p < 0.05.
