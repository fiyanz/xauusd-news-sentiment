# Research Log — XAUUSD News Sentiment

## 2026-11-15 — Inisialisasi

- Membuat workspace `research/` (state, findings, literature, experiments, to_human).
- Bootstrap literatur: 5 kelompok relevan (emas+sentimen, FinBERT, FX, leksikon,
  embedding). Lihat `literature/survey.md`.
- Gap: embedding kalimat kontekstual belum diuji; isi berita minim; evaluasi
  paired bootstrap belum lazim.
- Hipotesis awal: H1 (embedding), H2 (isi berita), H3 (interaksi surprise),
  H4 (gap data).
- Baseline: chronological delta -0.0047 (p 0.683); news_era +0.0023 (p 0.326);
  news_era + topic weighting +0.0055 (p 0.163). `sentiment_adds_value=False`.
- Arah: uji H1 (embedding) lebih dulu karena representasi teks adalah akar
  masalah dan paling murah diuji.

## 2026-11-15 — Inner Loop `run_001` & `run_002` (H1 & H2)

- `run_001` (H1): Menambah embedding `all-MiniLM-L6-v2` + PCA 16 komponen (train-only) menaikkan rank IC pada bucket berberita (`n=2.701`) dari `0.0569` menjadi `0.1091` (`delta=+0.0522`, `p=0.013`).
- `run_002` (H2): Penambahan isi artikel (`title+body` vs `title-only`) mengarah positif (`0.1091` vs `0.0952`, `delta=+0.0141`, `p=0.166`), namun daya statistik masih kurang karena baru ~5,6% artikel memiliki isi penuh.

## 2026-11-28 s.d. 2026-12-01 — Inner Loop `run_003`–`run_005` (Horizon Scan & 3-Class)

- `run_003` (`experiment_horizon_scan.py`, `n=21.862`): Sinyal sentimen di level artikel terkuat di horizon **4H (`IC=0.0528`, `p<0.0001`)**, sedangkan 1H tidak signifikan (`IC=0.0094`, `p=0.165`).
- `run_004` (`experiment_3class.py`, `n_test=5.200`): Klasifikasi 3 kelas di seluruh bucket 4H menghasilkan `macro_f1=0.3686` vs baseline `0.3617` (`k=0.5`, XGBoost), terencerkan oleh 89% bucket tanpa berita.
- `run_005` (`experiment_3class_news_buckets.py`, `n_test=125`): Khusus bucket berberita, 4H gagal mengalahkan baseline macro-F1 (`0.3448` vs `0.3876`), sedangkan 24H `k=0.5` LightGBM menang tipis di akurasi (`delta_acc=+0.1125`) pada sampel test kecil (`n=125`, eksploratif).

## 2026-12-03 — Outer Loop Cycle 1 & Integrasi Sistem

- Merefleksikan hasil `run_001`–`run_005`: mempertahankan regresi `Ridge_Linear` di produksi dengan pelaporan jujur (`sentiment_adds_value=false` pada keseluruhan bucket), sambil menambahkan jalur *fast inference* memakai `champion_fair_model.joblib` untuk `news_watcher` dan panel **News & Prediksi** di Web UI.
- Laporan visual Cycle 1 disiapkan di `research/to_human/progress_cycle1.html`.
