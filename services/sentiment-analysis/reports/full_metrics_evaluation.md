# Laporan Evaluasi Komprehensif: LightGBM (Champion), Random_Forest, XGBoost, Ridge_Linear

## 1. Ringkasan Pengujian
- **Target Variabel**: Return Kontinu 4 Jam ($R_{4\text{H}}$).
- **Ukuran Set Uji (Out-of-Time Test Set)**: $N = 5204$ sampel (periode diisolasi dengan 24H Embargo).
- **Jumlah Fitur ($p$)**: 41 fitur (Makro Point-in-Time, Kalender Surprise, Sentimen Teks, & Interaksi Topik).
- **Champion**: `LightGBM` (dipilih by `cv_mean_rank_ic`, bukan hardcode).

---

## 2. Tabel Metrik Evaluasi Lengkap (MAE, MSE, RMSE, MAPE, R2, Adj R2, Hit Ratio)

| Algoritma Model | MAE (%) | MSE ($10^{-4}$) | RMSE (%) | MAPE (%) | $R^2$ Score | Adjusted $R^2$ | Hit Ratio Sig ($|R|>0.5\sigma$) | Hit Ratio All | Rank IC |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Random_Forest | 0.3320% | 0.2593 | 0.5092% | 98.49% | +0.0001 | -0.0078 | 53.44% | 53.42% | +0.0370 |
| XGBoost | 0.3320% | 0.2593 | 0.5092% | 98.35% | +0.0001 | -0.0078 | 53.42% | 53.40% | +0.0383 |
| **LightGBM (Champion)** | 0.3319% | 0.2591 | 0.5091% | 98.60% | +0.0006 | -0.0073 | 53.50% | 53.42% | +0.0392 |
| Ridge_Linear | 0.3322% | 0.2592 | 0.5091% | 103.39% | +0.0003 | -0.0076 | 51.89% | 51.33% | +0.0372 |

---

## 3. Diagnosa Overfitting (Train vs Test Gap)
| Model | Akurasi Latih (Train Hit) | Akurasi Uji (Test Hit Sig) | Gap Overfit (Train - Test) | Diagnosa |
| :--- | :---: | :---: | :---: | :--- |
| **Random_Forest** | 51.65% | **53.44%** | **-1.79%** | Moderat |
| **XGBoost** | 51.93% | **53.42%** | **-1.49%** | Moderat |
| **LightGBM** | 52.18% | **53.50%** | **-1.32%** | Rendah (Generalisasi Kuat) |
| **Ridge_Linear** | 53.37% | **51.89%** | **1.48%** | Moderat |

---

## 4. Signifikansi Statistik (Jujur)
1. **Akurasi Arah (Hit Ratio)**:
   - Champion `LightGBM` mencapai **`53.50%`** pada pergerakan signifikan ($N_{sig} = 3731$) dan **`53.42%`** pada seluruh data uji.
   - Uji binomial dua-arah terhadap tebakan acak 50%: **p = 0.00002**, CI95 Wilson = [0.5189, 0.5509].
2. **Rank IC**:
   - Champion `LightGBM`: **+0.0392** dengan **p = 0.00468** (Spearman).
3. **Kesimpulan**:
   - TIDAK ada bukti statistik yang signifikan pada α = 0.05. Angka ini **bukan** 'Strong Alpha'; klaim keunggulan atas tebakan acak 50% ditolak.
   - `sentiment_adds_value = false` (basis: `full model rank IC > baseline rank IC, paired bootstrap p < 0.05`; sumber: reports/significance.json).
4. **MAE (0.3319%) & RMSE (0.5091%)**:
   - Deviasi prediksi $\sim 0.33\%$ mencerminkan rentang volatilitas wajar emas per 4 jam.
5. **Mengapa $R^2$ (+0.0006) Bernilai Negatif Mendekati Nol?**:
   - Sesuai literatur *Empirical Asset Pricing* (Gu, Kelly, & Xiu 2020), return harga intraday didominasi oleh *microstructure noise*. Standar evaluasi kuantitatif institusional bertumpu pada **Directional Hit Ratio** dan **Rank IC**, bukan $R^2$.
