# Research Findings — XAUUSD News Sentiment

## Research Question

Apakah fitur sentimen berita (VADER / Loughran-McDonald / embedding kalimat)
menambah nilai prediksi return XAUUSD 4 jam di atas baseline makro, dan
representasi teks mana yang paling berpengaruh?

## Current Understanding

1. **Sinyal berita memang ada secara empiris di level artikel** (`run_003`, `experiment_horizon_scan.py`, $n = 21.862$ artikel point-in-time): korelasi peringkat (Spearman IC) sentimen terhadap return ke depan memuncak di horizon **4 jam (`IC = 0.0528`, `p < 0.0001`, akurasi arah gerak kuat `55.19%`)** dan tetap signifikan di 6–24 jam (`IC = 0.0432` di 6H, `0.0357` di 24H), sementara di 1 jam tidak signifikan (`IC = 0.0094`, `p = 0.165`). Pada subset artikel relevan emas/makro ($n = 20.544$), IC 4H naik ke **`0.0563`**.
2. **Representasi embedding kalimat (`all-MiniLM-L6-v2` + PCA 16 train-only) memberi tambahan nyata saat berita ada** (`run_001` / H1): pada subset bucket berberita ($n = 2.701$), menambah embedding menaikkan rank IC dari baseline makro `0.0569` menjadi `0.1091` (`delta = +0.0522`, `p = 0.013`). Penambahan isi berita (*body*, H2) mengarah positif (`0.1091` vs `0.0952` *title-only*), tetapi belum signifikan (`p = 0.166`) karena hanya ~5,6% artikel memiliki isi penuh.
3. **Di tingkat pipeline produksi penuh (`chronological` seluruh history harga, `reports/significance.json` 1 Des 2026), sinyal makro tetap dominan**: hanya ~10,6% dari 25.997 bucket 4H yang berisi berita. Champion `Ridge_Linear` mencapai `rank_ic = 0.032` (`p = 0.02103`) dan `hit_ratio_sig = 51.38%` (`n = 5.201` test), namun kalah dari baseline makro `XGBoost` (`0.0503`, `delta = -0.0183`, paired bootstrap `p = 0.97`) sehingga `sentiment_adds_value = false` dilaporkan apa adanya.
4. **Klasifikasi 3 kelas (`run_004` & `run_005`) belum layak menggantikan regresi `ret_4h`**:
   - Pada seluruh bucket 4H (`run_004`, `n_test = 5.200`), 89% baris tanpa berita membuat fitur penuh dan tanpa-sentimen nyaris identik (`k = 0.5` XGBoost `macro_f1 = 0.3686` vs `0.3617`, `delta_acc = +0.0072`, `win_frac = 0.948`).
   - Pada filter bucket berberita saja (`run_005`, `n_train_val = 2.633`, `n_test = 125`), `ret_4h` (`k = 0.5` RandomForest) gagal mengalahkan macro-F1 baseline (`0.3448` vs `0.3876`, `delta_acc = +0.0011`), sementara `ret_24h` (`k = 0.5` LightGBM) menang akurasi (`delta_acc = +0.1125`, `win_frac = 0.966`, `macro_f1 = 0.3196` vs `0.2453`) tetapi ukuran test sangat kecil (`n = 125`) dan masih bersifat eksploratif.

## Key Results

| Run | Eksperimen / Split | Model / Metrik | Full | Baseline | Delta / Catatan |
|---|---|---|---|---|---|
| `prod` | Chronological 4H all (`n=5.201`) | `Ridge_Linear` (Rank IC) | `0.0320` (`p=0.021`) | `0.0503` (`XGBoost`) | `-0.0183` (`p=0.97`, `adds_value=false`) |
| `run_001` | H1 Embedding · bucket berita (`n=2.701`) | `Ridge` (Rank IC) | `0.1091` | `0.0569` | **`+0.0522` (`p=0.013`)** |
| `run_002` | H2 Title+Body vs Title-only (`n=2.701`) | `Ridge` (Rank IC) | `0.1091` | `0.0952` | `+0.0141` (`p=0.166`, daya kurang) |
| `run_003` | Scan horizon level artikel (`n=21.862`) | Model-free Spearman IC | 4H: **`0.0528`** | 1H: `0.0094` | Puncak sinyal di 4H–6H (`p<1e-4`) |
| `run_004` | 3-Class all 4H buckets (`k=0.5`, `n=5.200`) | `XGBoost` (Macro F1) | `0.3686` | `0.3617` | `Δacc=+0.0072` (`win_frac=0.948`) |
| `run_005a` | 3-Class news-only 4H (`k=0.5`, `n=125`) | `RandomForest` (Macro F1) | `0.3448` | `0.3876` | `Δacc=+0.0011` (`win_frac=0.475`) |
| `run_005b` | 3-Class news-only 24H (`k=0.5`, `n=125`) | `LightGBM` (Macro F1) | `0.3196` | `0.2453` | `Δacc=+0.1125` (`win_frac=0.966`, eksploratif) |

## Patterns and Insights

- **Sparsity vs Signal Dilution**: Sentimen berita membawa sinyal paling jernih saat diukur tepat pada jendela berita (`IC 0.0528`–`0.0563` di 4H, dan `H1` `+0.0522` di bucket berberita), tetapi terencerkan ketika digabung ke 25.997 bucket chronological di mana 89,4% bucket kosong berita dan fitur makro (DXY, US10Y, kejutan CPI/NFP) selalu aktif.
- **Horizon Emas = 4–6 Jam**: Efek berita XAUUSD bukan instan 1 jam (`IC 0.0094`), melainkan terakumulasi di jendela 4–6 jam.
- **Regime Gap 2021–2025**: Korpus berita tidak seragam di seluruh rentang harga 2010–2026 (HF 2010–2020, GDELT sebagian, RSS 14 hari), sehingga split chronological menempatkan periode miskin-berita ke test set produksi.

## Lessons and Constraints

- `p_full_wins` di skrip eksperimen 3-kelas adalah proporsi bootstrap menang (`diffs > 0`), bukan p-value dua sisi (`p-value ≈ 1 - p_full_wins`).
- Jangan mencampurkan kolom target/masa depan (`p_4h`, `p_24h`, `ret_*`) ke fitur; selalu pakai daftar fitur resmi dari `FeatureReducer` di bundle.
- Untuk penggunaan real-time pada aplikasi web, **fast inference** atas model champion yang ada (`champion_fair_model.joblib`) harus memisahkan prediksi cepat (detik) dari retrain berkala (10–20 menit), sekaligus tetap menampilkan `sentiment_adds_value = false` secara jujur (FR-10).

## Open Questions

- Apakah mengombinasikan **two-stage / gated inference** (pakai sinyal berita hanya ketika `article_count > 0` dan `gold_relevance` tinggi, serta makro-only saat tidak ada berita) mengungguli model tunggal pada test set `news_era` yang lebih besar?
- Apakah penambahan arsip berita berisi penuh untuk rentang 2021–2025 dapat meningkatkan `n_test` bucket berberita dari `125` menjadi `> 1.000` sehingga uji H2 dan H5 memiliki daya statistik yang cukup?

## Optimization Trajectory

- `run_001` (H1): Rank IC bucket berita `0.0569` → **`0.1091`** (`+0.0522`, `p=0.013`).
- `run_002` (H2): Title-only `0.0952` → Title+Body `0.1091` (`+0.0141`, `p=0.166`).
- `run_003`: Konfirmasi mekanistik horizon 4H sebagai titik optimum sinyal (`IC=0.0528`).
- `run_004` & `run_005`: Uji alternatif label 3-kelas (belum mengalahkan regresi/baseline secara meyakinkan; dipertahankan di riset, belum menggantikan champion produksi).
