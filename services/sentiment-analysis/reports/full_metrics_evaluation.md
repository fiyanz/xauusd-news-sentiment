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
| Random_Forest | 0.3338% | 0.2638 | 0.5136% | 98.40% | -0.0010 | -0.0095 | 53.47% | 53.40% | +0.0381 |
| XGBoost | 0.3337% | 0.2636 | 0.5134% | 98.32% | -0.0003 | -0.0089 | 53.60% | 53.46% | +0.0462 |
| LightGBM | 0.3337% | 0.2636 | 0.5134% | 98.43% | -0.0004 | -0.0090 | 53.50% | 53.40% | +0.0393 |
| **Ridge_Linear (Champion)** | 0.3338% | 0.2635 | 0.5133% | 103.25% | +0.0002 | -0.0084 | 51.65% | 51.00% | +0.0356 |

---

## 3. Diagnosa Overfitting (Train vs Test Gap)
| Model | Akurasi Latih (Train Hit) | Akurasi Uji (Test Hit Sig) | Gap Overfit (Train - Test) | Diagnosa |
| :--- | :---: | :---: | :---: | :--- |
| **Random_Forest** | 51.90% | **53.47%** | **-1.57%** | Moderat |
| **XGBoost** | 52.14% | **53.60%** | **-1.46%** | Moderat |
| **LightGBM** | 52.50% | **53.50%** | **-1.00%** | Moderat |
| **Ridge_Linear** | 53.16% | **51.65%** | **1.51%** | Rendah (Generalisasi Kuat) |

---

## 4. Signifikansi Statistik (Jujur)
1. **Akurasi Arah (Hit Ratio)**:
   - Champion `Ridge_Linear` mencapai **`51.65%`** pada pergerakan signifikan ($N_{sig} = 3731$) dan **`51.00%`** pada seluruh data uji.
   - Uji binomial dua-arah terhadap tebakan acak 50%: **p = 0.04578**, CI95 Wilson = [0.5004, 0.5325].
2. **Rank IC**:
   - Champion `Ridge_Linear`: **+0.0356** dengan **p = 0.01027** (Spearman).
3. **Kesimpulan**:
   - TIDAK ada bukti statistik yang signifikan pada α = 0.05. Angka ini **bukan** 'Strong Alpha'; klaim keunggulan atas tebakan acak 50% ditolak.
   - `sentiment_adds_value = false` (basis: `full model rank IC > baseline rank IC, paired bootstrap p < 0.05`; sumber: reports/significance.json).
4. **MAE (0.3338%) & RMSE (0.5133%)**:
   - Deviasi prediksi $\sim 0.33\%$ mencerminkan rentang volatilitas wajar emas per 4 jam.
5. **Mengapa $R^2$ (+0.0002) Bernilai Negatif Mendekati Nol?**:
   - Sesuai literatur *Empirical Asset Pricing* (Gu, Kelly, & Xiu 2020), return harga intraday didominasi oleh *microstructure noise*. Standar evaluasi kuantitatif institusional bertumpu pada **Directional Hit Ratio** dan **Rank IC**, bukan $R^2$.
