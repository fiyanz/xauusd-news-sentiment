# Laporan Evaluasi Komprehensif: Ridge_Linear (Champion), Random_Forest, XGBoost, LightGBM

## 1. Ringkasan Pengujian
- **Target Variabel**: Return Kontinu 4 Jam ($R_{4\text{H}}$).
- **Ukuran Set Uji (Out-of-Time Test Set)**: $N = 5206$ sampel (periode diisolasi dengan 24H Embargo).
- **Jumlah Fitur ($p$)**: 44 fitur (Makro Point-in-Time, Kalender Surprise, Sentimen Teks, & Interaksi Topik).
- **Champion**: `Ridge_Linear` (dipilih by `cv_mean_rank_ic`, bukan hardcode).

---

## 2. Tabel Metrik Evaluasi Lengkap (MAE, MSE, RMSE, MAPE, R2, Adj R2, Hit Ratio)

| Algoritma Model | MAE (%) | MSE ($10^{-4}$) | RMSE (%) | MAPE (%) | $R^2$ Score | Adjusted $R^2$ | Hit Ratio Sig ($|R|>0.5\sigma$) | Hit Ratio All | Rank IC |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Random_Forest | 0.3338% | 0.2640 | 0.5138% | 98.60% | -0.0017 | -0.0102 | 53.47% | 53.32% | +0.0229 |
| XGBoost | 0.3338% | 0.2638 | 0.5136% | 98.38% | -0.0010 | -0.0095 | 53.31% | 53.23% | +0.0397 |
| LightGBM | 0.3341% | 0.2644 | 0.5142% | 98.77% | -0.0034 | -0.0119 | 53.26% | 53.07% | +0.0231 |
| **Ridge_Linear (Champion)** | 0.3340% | 0.2636 | 0.5134% | 103.50% | -0.0003 | -0.0088 | 51.92% | 51.36% | +0.0324 |

---

## 3. Diagnosa Overfitting (Train vs Test Gap)
| Model | Akurasi Latih (Train Hit) | Akurasi Uji (Test Hit Sig) | Gap Overfit (Train - Test) | Diagnosa |
| :--- | :---: | :---: | :---: | :--- |
| **Random_Forest** | 51.84% | **53.47%** | **-1.63%** | Moderat |
| **XGBoost** | 51.83% | **53.31%** | **-1.48%** | Moderat |
| **LightGBM** | 52.31% | **53.26%** | **-0.95%** | Moderat |
| **Ridge_Linear** | 53.33% | **51.92%** | **1.41%** | Rendah (Generalisasi Kuat) |

---

## 4. Signifikansi Statistik (Jujur)
1. **Akurasi Arah (Hit Ratio)**:
   - Champion `Ridge_Linear` mencapai **`51.92%`** pada pergerakan signifikan ($N_{sig} = 3731$) dan **`51.36%`** pada seluruh data uji.
   - Uji binomial dua-arah terhadap tebakan acak 50%: **p = 0.02007**, CI95 Wilson = [0.5031, 0.5352].
2. **Rank IC**:
   - Champion `Ridge_Linear`: **+0.0324** dengan **p = 0.01943** (Spearman).
3. **Kesimpulan**:
   - TIDAK ada bukti statistik yang signifikan pada α = 0.05. Angka ini **bukan** 'Strong Alpha'; klaim keunggulan atas tebakan acak 50% ditolak.
   - `sentiment_adds_value = false` (basis: `full model rank IC > baseline rank IC, paired bootstrap p < 0.05`; sumber: reports/significance.json).
4. **MAE (0.3340%) & RMSE (0.5134%)**:
   - Deviasi prediksi $\sim 0.33\%$ mencerminkan rentang volatilitas wajar emas per 4 jam.
5. **Mengapa $R^2$ (-0.0003) Bernilai Negatif Mendekati Nol?**:
   - Sesuai literatur *Empirical Asset Pricing* (Gu, Kelly, & Xiu 2020), return harga intraday didominasi oleh *microstructure noise*. Standar evaluasi kuantitatif institusional bertumpu pada **Directional Hit Ratio** dan **Rank IC**, bukan $R^2$.
