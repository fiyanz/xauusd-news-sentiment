# Laporan Evaluasi Komprehensif: LightGBM (Champion), Random_Forest, XGBoost, Ridge_Linear

## 1. Ringkasan Pengujian
- **Target Variabel**: Return Kontinu 4 Jam ($R_{4\text{H}}$).
- **Ukuran Set Uji (Out-of-Time Test Set)**: $N = 5206$ sampel (periode diisolasi dengan 24H Embargo).
- **Jumlah Fitur ($p$)**: 44 fitur (Makro Point-in-Time, Kalender Surprise, Sentimen Teks, & Interaksi Topik).
- **Champion**: `LightGBM` (dipilih by `cv_mean_rank_ic`, bukan hardcode).

---

## 2. Tabel Metrik Evaluasi Lengkap (MAE, MSE, RMSE, MAPE, R2, Adj R2, Hit Ratio)

| Algoritma Model | MAE (%) | MSE ($10^{-4}$) | RMSE (%) | MAPE (%) | $R^2$ Score | Adjusted $R^2$ | Hit Ratio Sig ($|R|>0.5\sigma$) | Hit Ratio All | Rank IC |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Random_Forest | 0.3338% | 0.2640 | 0.5138% | 98.61% | -0.0018 | -0.0103 | 53.34% | 53.21% | +0.0316 |
| XGBoost | 0.3338% | 0.2638 | 0.5136% | 98.41% | -0.0010 | -0.0095 | 53.44% | 53.30% | +0.0392 |
| **LightGBM (Champion)** | 0.3341% | 0.2644 | 0.5142% | 98.75% | -0.0032 | -0.0118 | 53.04% | 53.00% | +0.0167 |
| Ridge_Linear | 0.3339% | 0.2636 | 0.5134% | 103.54% | -0.0002 | -0.0087 | 51.76% | 51.25% | +0.0337 |

---

## 3. Diagnosa Overfitting (Train vs Test Gap)
| Model | Akurasi Latih (Train Hit) | Akurasi Uji (Test Hit Sig) | Gap Overfit (Train - Test) | Diagnosa |
| :--- | :---: | :---: | :---: | :--- |
| **Random_Forest** | 51.81% | **53.34%** | **-1.53%** | Moderat |
| **XGBoost** | 51.76% | **53.44%** | **-1.68%** | Moderat |
| **LightGBM** | 52.24% | **53.04%** | **-0.80%** | Rendah (Generalisasi Kuat) |
| **Ridge_Linear** | 53.32% | **51.76%** | **1.56%** | Moderat |

---

## 4. Signifikansi Statistik (Jujur)
1. **Akurasi Arah (Hit Ratio)**:
   - Champion `LightGBM` mencapai **`53.04%`** pada pergerakan signifikan ($N_{sig} = 3731$) dan **`53.00%`** pada seluruh data uji.
   - Uji binomial dua-arah terhadap tebakan acak 50%: **p = 0.00021**, CI95 Wilson = [0.5144, 0.5464].
2. **Rank IC**:
   - Champion `LightGBM`: **+0.0167** dengan **p = 0.22709** (Spearman).
3. **Kesimpulan**:
   - TIDAK ada bukti statistik yang signifikan pada α = 0.05. Angka ini **bukan** 'Strong Alpha'; klaim keunggulan atas tebakan acak 50% ditolak.
   - `sentiment_adds_value = false` (basis: `full model rank IC > baseline rank IC, paired bootstrap p < 0.05`; sumber: reports/significance.json).
4. **MAE (0.3341%) & RMSE (0.5142%)**:
   - Deviasi prediksi $\sim 0.33\%$ mencerminkan rentang volatilitas wajar emas per 4 jam.
5. **Mengapa $R^2$ (-0.0032) Bernilai Negatif Mendekati Nol?**:
   - Sesuai literatur *Empirical Asset Pricing* (Gu, Kelly, & Xiu 2020), return harga intraday didominasi oleh *microstructure noise*. Standar evaluasi kuantitatif institusional bertumpu pada **Directional Hit Ratio** dan **Rank IC**, bukan $R^2$.
