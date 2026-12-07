# Cara Kerja Model: Dari Data Mentah Sampai Output

Dokumen ini melacak **satu baris prediksi** dari sumber data mentah sampai
muncul di UI terminal — lengkap dengan angka nyata dari data saat ini.
Untuk penjelasan *kenapa* sinyal sentimen kadang hilang, baca
`CARA_KERJA_SENTIMEN.md`; dokumen ini fokus pada **cara kerja alurnya**.

---

## 0. Peta keseluruhan

```mermaid
flowchart TD
    subgraph S1["1. Akuisisi (sumber nyata)"]
        P["Harga H1 XAUUSD<br/>Deriv CFD, 2010-sekarang"]
        N["Berita: RSS + GDELT + HF<br/>+ API berita opsional"]
        C["Kalender makro<br/>CPI, FOMC, NFP, ..."]
        M["Makro: US10Y, DXY, oil<br/>(yfinance/FRED/BLS)"]
    end

    subgraph S2["2. Perbaikan data"]
        H["harmonize: merge_asof backward<br/>(point-in-time)"]
        F["Fitur per artikel<br/>sentimen, topik, vol, waktu"]
        B["Bucketing 4 jam<br/>satu baris per 4 jam"]
    end

    subgraph S3["3. Modeling"]
        L["Label: return 4 jam ke depan"]
        T["Training walk-forward CV<br/>4 algoritma, champion by CV"]
        E["Evaluasi jujur<br/>baseline tanpa-sentimen + bootstrap"]
    end

    subgraph S4["4. Output"]
        J["Bundle model .joblib<br/>+ reports/significance.json"]
        PJ["Prediksi live<br/>latest_prediction.json"]
        W["API :4000 -> Web terminal<br/>(fallback unavailable, bukan karangan)"]
    end

    P --> H
    N --> H
    C --> H
    M --> H
    H --> F --> B
    B --> L --> T --> E
    T --> J --> PJ --> W
    E --> J
```

Semua tahap berjalan di `services/sentiment-analysis` (Python). Service TS
(web/api/worker) **hanya membaca** hasil — invariant *single writer*.

---

## 1. Akuisisi data (4 sumber)

| Sumber | File | Isi | Catatan |
|---|---|---|---|
| Harga | `data/raw/price/xauusd_h1_complete.csv` | Candle H1, 97.924 baris, 2010 → sekarang | Provenance `deriv-cfd`; tick SSE real tidak disimpan |
| Berita | `data/raw/news/*` → `data/processed/news_corpus.jsonl` | 31.024 artikel | RSS (CNBC/WSJ/FT/Bloomberg/Investing + Google News), GDELT historis (rate-limited), HuggingFace headline emas 2010–2020, API berita (opsional, butuh key) |
| Kalender | `data/raw/calendar/economic_calendar_enriched.csv` | Event makro + nilai aktual vs ekspektasi | Kolom `surprise_val` = kejutan rilis |
| Makro | `data/raw/macro/macro_context.csv` | US10Y, DXY, crude oil, daily | Lag 1 hari saat masuk fitur |

**Kontrak integritas**: bila sumber gagal, tahap menulis `status: unavailable`
(JSON berbentuk, field null) — **bukan** angka palsu. Ini berlaku di semua
layer (TS, HTTP sentiment 503, pipeline).

---

## 2. Skor sentimen per artikel

Setiap judul/summary artikel diberi dua skor (keduanya selalu disimpan):

- **VADER** (`overall_sentiment_score`): skor umum −1 … +1, sensitif terhadap
  gaya teks media ("surge", "crisis", "slump"). Dipakai sebagai default
  (`config.yaml: news.sentiment_column`).
- **Loughran-McDonald** (`sentiment_lm`): kamus sentimen keuangan (mis.
  "write-down", "liability"). Hit rate lebih rendah (~23% artikel), jadi
  default-nya VADER.

Skor ini **per artikel** — belum tahu apa pun soal harga.

---

## 3. Harmonize: menghubungkan waktu berita dengan harga

Tahap krusial anti look-ahead (`src/process/harmonize.py`):

- Setiap artikel di-*merge* ke candle H1 **setelah** waktu publikasinya
  (`merge_asof direction="backward"` pada sumbu waktu harga).
  Artikel jam 14:05 → dipasangkan candle 14:00–14:00 (yang sudah terjadi),
  **bukan** candle jam 14:05.
- Dari sana dihitung return ke depan: `ret_1h`, `ret_4h`, `ret_24h`
  (harga t + h jam vs harga t) dan `vol_pre` (volatilitas 20 hari sebelum t).
- Hasil: `dataset_article.parquet` — 31.024 baris, satu baris = satu artikel
  dengan semua konteksnya (sentimen, topik, vol, session, jam, event terkait).

**Aturan emas**: fitur hanya boleh memakai informasi ≤ waktu artikel.
Return ke depan hanya menjadi **label**, bukan fitur.

---

## 4. Fitur per artikel

Dibangun di atas `dataset_article` (`src/features/`):

| Blok | Contoh kolom | Fungsi |
|---|---|---|
| Sentimen | `overall_sentiment_score`, `sentiment_lm` | nada berita |
| Topik | `topic_cpi`, `topic_fomc`, `topic_dollar`, `topic_safehaven`, … | apa yang dibahas |
| Interaksi | `sentiment_x_cpi`, `sentiment_x_dollar` | nada × topik (satu fitur, dua sumbu) |
| Waktu | `hour_utc`, `session` (Asia/London/NY) | ritme pasar |
| Event | `related_event`, `surprise_val` | berita dekat rilis makro |
| Volatilitas | `vol_pre` | skala gerak normal |
| Teks | `text_full` → 50 komponen TF-IDF | isi kosakata (dipakai via PCA) |

---

## 5. Bucketing 4 jam: unit prediksi model

Model tidak belajar per artikel, melainkan per **bucket 4 jam**
(`bucketed_features.parquet`, 25.997 baris, 137 kolom). Setiap baris:

```
time_bucket = 2024-03-15 12:00 (menutup 12:00-16:00 UTC)
  FITUR (model LIHAT saat t=16:00):
    - sentimen agregat jendela 4 jam: skor rata/min/maks, jumlah artikel
    - embedding teks: 16 komponen (PCA pada train saja)
    - event: ada event? surprise? umur surprise?
    - makro lag 1 hari: US10Y, DXY, oil
    - waktu: jam, hari, session
  LABEL (model harus TEBAK):
    - ret_4h = return harga 16:00 -> 20:00
```

Kenapa 4 jam? Dua alasan:
1. Per artikel, sinyal IC di horizon 4–6 jam adalah yang terkuat (bagian 9).
2. Agregasi 4 jam menghaluskan noise per artikel dan memberi sampel lebih stabil.

**Fitur dikompres dengan PCA per blok** (`src/features/reduce.py`): blok
berkorelasi (makro, topik, interaksi, TF-IDF) dikompres ke beberapa komponen —
difiksikan agar **semua** fitur asli tetap berkontribusi lewat komponennya,
bukan dibuang. PCA dan scaler **hanya difit pada data training** (per lipatan
CV dan pada Train+Val final), sehingga basis komponen tidak pernah menyentuh
validasi/test.

Fakta penting: **hanya 2.759 dari 25.997 bucket (10,6%) yang punya berita** —
sisanya fitur sentimen kosong (nilai netral 0). Konsekuensinya bagian 9.

---

## 6. Label

### 6.1 Label utama (produksi): return kontinu

`ret_4h` — persen return harga 4 jam ke depan dari penutupan bucket.
Model utama saat ini adalah **regresor** (memprediksi besarnya return).

### 6.2 Label 3 kelas (eksperimen, gaya Forex Factory)

```
ambang = k × vol_pre            (k = 0.5 atau 1.0)
ret_4h > +ambang   ->  POSITIF   (naik signifikan)
ret_4h < -ambang   ->  NEGATIF   (turun signifikan)
selain itu         ->  NETRAL    (gerak normal)
```

`vol_pre` sebagai pembagi supaya "naik 0,1%" di pasar tenang berbobot lain
daripada di pasar bergejolak. Label dibuat **sebelum** training, hanya dari
harga — tidak memakai informasi masa depan.

---

## 7. Split data (anti look-ahead tingkat kedua)

- Mode `chronological`: urutkan seluruh history, potong 60% train / 20% val /
  20% test **berurutan waktu**, plus **embargo 24 jam** di tiap perbatasan
  (baris dalam 24 jam sebelum perbatasan dibuang) supaya label 4 jam train
  tidak tumpang-tindih dengan test.
- Alternatif `news_era`: split berdasarkan era berita agar test punya sampel
  berita (fallback otomatis ke chronological bila berita minim).

Aturan: model **tidak pernah** belajar dari data test; test hanya diuji sekali.

---

## 8. Training (`src/models/train.py`)

1. **4 kandidat**: Random Forest, XGBoost, LightGBM, Ridge (linear).
2. **Walk-forward CV 5 lipatan** (`TimeSeriesSplit`): tiap lipatan model
   dilatih di masa lalu dan diuji di masa yang lebih muda; reducer (scaler +
   PCA) difit ulang di porsi train lipatan itu. Rata-rata rank IC per lipatan
   = skor CV tiap model.
3. **Champion = argmax skor CV** — tidak ada model yang di-hardcode.
4. Champion + reducer + metadata dibundel jadi satu file
   `models/champion_fair_model.joblib` (model, fitur, baseline, dan
   `cv_summary` tersimpan bersama supaya prediksi live tidak bisa "drift"
   dari yang dievaluasi).
5. **Fair baseline** disimpan dalam bundle: model lain terbaik, dilatih hanya
   pada fitur *tanpa sentimen* (event + makro + waktu + volatilitas) — ini
   pembanding jujur untuk uji "apakah sentimen menambah nilai?".

Champion saat ini: **Ridge_Linear** (dipilih CV, bukan manual).

---

## 9. Evaluasi jujur (`src/evaluate/`)

Tiga lapisan bukti, hasilnya di `reports/significance.json`:

### 9.1 Model vs acak
- **Rank IC** (Spearman prediksi ↔ realisasi): mengukur apakah peringkat
  prediksi mengikuti peringkat realisasi. Champion: IC 0.0338, p=0.015.
- **Hit ratio** pada gerak signifikan (|return| > 0.5×vol): 51.8% (p=0.028).
  R2 negatf tidak mengherankan di pasar efisien — yang dicari korelasi
  peringkat, bukan penjelasan varians.

### 9.2 Model penuh vs baseline tanpa-sentimen
- Paired bootstrap 1.000×: resample baris test yang sama, hitung selisih IC.
- Hasil saat ini: ΔIC −0.001, p=0.562 → **`sentiment_adds_value: false`**
  (dilaporkan apa adanya — invariant *Honesty*: tidak dikemas jadi alpha).

### 9.3 Kontrol negatif
Fitur diacak (shuffled) → IC harus ~0. Champion: −0.0207 (gagal menemukan
struktur pada noise) → model tidak "memecah" sinyal semu.

### 9.4 Temuan eksperimen pendukung

**Scan horizon** (`scripts/experiment_horizon_scan.py`, level artikel, n=21.862):

| Horizon | IC sentimen↔return | p-value |
|---|---|---|
| 1 jam | 0.009 | 0.165 (tidak signifikan) |
| **4 jam** | **0.053** | **<0.0001** |
| 6 jam | 0.043 | <0.0001 |
| 12 jam | 0.023 | 0.0008 |
| 24 jam | 0.036 | <0.0001 |

Sinyal ada dan paling kuat di 4–6 jam — dasar pemilihan horizon 4H.

**Klasifikasi 3 kelas di bucket 4H** (`scripts/experiment_3class.py`):
tidak menemukan nilai tambah (Δ ≈ 0, p besar) — karena 89% baris train
tanpa berita, jadi full vs tanpa-sentimen tidak bisa dibedakan di sana.
Eksperimen lanjutan (hanya bucket dengan berita) masih berjalan.

---

## 10. Output

### 10.1 Artifact (ditulis service sentiment, single writer)

| Artifact | Isi |
|---|---|
| `models/champion_fair_model.joblib` | Champion + reducer + baseline + CV |
| `reports/significance.json` | IC, hit ratio, paired bootstrap, `sentiment_adds_value` |
| `reports/fair_comparison_results.json` | Detail per model vs baseline |
| `data/processed/latest_prediction.json` | Prediksi live terbaru |
| `data/processed/provenance.json` | Manifest: setiap artifact punya `{source, generated_at, is_simulated}` — di-merge, tidak di-replace |

### 10.2 Prediksi live (`src/models/predict.py`)

Fitur terakhir (bucket berjalan) → `bundle.reducer.transform` →
`bundle.champion_model.predict` → JSON:

```json
{
  "predicted_ret": 0.0012,
  "probability_positive": 0.55,
  "direction": "up",
  "generated_at": "2026-12-01T...Z",
  "is_simulated": false
}
```

Service HTTP (`src/serve.py`, port 8000):
- `POST /sync` — jalankan pipeline (single-flight: 409 bila sedang jalan)
- `GET /sync/status`, `GET /prediction`, `GET /health`
- Gagal = 503, **bukan** data karangan.

### 10.3 Konsumsi di terminal web

`apps/api` (:4000) mengambil `/prediction` dan `/sync` → cache; `apps/web`
menampilkan panel "dampak berita" di terminal chart. Bila service down:
web fallback membaca artifact lokal; bila itu juga tak ada: response
`unavailable` — model tidak pernah berbohong.

### 10.4 Pre-Event Macro Forecaster (2-Tahap) & Persistensi PostgreSQL

Selain model arah 4H, pipeline menjalankan Pre-Event Forecaster 2-tahap
(`src/models/dl_event_forecaster.py`, `src/process/event_panel.py`) untuk
4 event makro utama (**NFP**, **CPI**, **PCE**, **FOMC**):

1. **Stage 1 (Prediksi Rilis Makro)**: memprediksi angka/keputusan ekonomi
   yang akan dirilis. Khusus FOMC, `FOMCMacroNet` dipangkas ke 25 fitur makro
   inti dengan regularisasi ketat (`hidden_dim=12`, dropout `0.45`, weight decay
   `0.12`, label smoothing `0.14`, damped inverse-frequency class weights pada
   train fold, early stopping, serta validation temperature scaling) — menekan
   rasio loss train/val ke **0.948x** dengan OOS Brier score **0.4824** (vs
   baseline **0.6933**).
2. **Stage 2 (Dampak Langsung XAU/USD)**: memproyeksikan median delta (USD &
   pips) serta lebar ayunan 1 jam saat rilis; dirangkum di top bar web sebagai
   `AgendaImpactPill` non-ambigu.
3. **Persistensi PostgreSQL**: setiap hasil inferensi, arsip Prediksi vs
   Aktual, serta evaluasi scoreboard disimpan ke `event_forecast_runs`,
   `event_forecast_archive` (dengan guard SQL atomik `CASE WHEN` agar baris live
   yang sudah `graded` tidak pernah tertimpa), dan `model_evaluations`.

---

## 11. Alur satu hari operasional

```mermaid
sequenceDiagram
    participant W as Worker (TS)
    participant S as Sentiment (Python)
    participant A as API (TS)
    participant U as Web UI
    W->>S: POST /sync + token (setiap ingest)
    S->>S: refresh berita, harmonize, bucket, retrain, eval
    S-->>W: status ok
    A->>S: GET /prediction
    S-->>A: JSON prediksi + is_simulated
    A->>A: cache (fallback baca file lokal)
    U->>A: baca panel dampak berita
```

- Sinkronisasi terjadwal: dev 5 menit (worker ingest) / prod 15 menit;
  pipeline penuh juga bisa dipicu manual atau loop realtime
  (`python -m src.pipeline.realtime --interval 1800`).
- **Prediksi otomatis saat ada berita** (`src/pipeline/news_watcher.py`,
  `make watch`): loop ringan mem-poll RSS gold-specific tiap 15 menit; bila
  ada artikel **baru** (dedup URL persisten di `news_watcher_state.json`),
  `run_full_sync` dijalankan sekali sehingga `latest_prediction.json` selalu
  diperbarui tepat saat berita masuk — bukan tiap interval. Fallback: sync
  paksa bila 3 jam tanpa berita (anti basi). Siklus pertama selalu sync untuk
  baseline. Tidak ada artikel yang dikarang demi memicu sync; feed gagal →
  tidak ada trigger, dicatat di `news_watcher_status.json`.
- Retraining otomatis setiap sync (jaga model tidak basi); bila sampel
  < `MIN_SAMPLES=20`, stage skip dan **model lama dipertahankan** — tidak
  pernah menimpa champion dengan training noise.

---

## 12. Glosarium

| Istilah | Arti |
|---|---|
| **Point-in-time** | Fitur hanya memakai informasi yang sudah ada saat itu |
| **Anti look-ahead** | Tidak memakai data masa depan untuk training (label, merge, fit PCA) |
| **Embargo** | Baris 24 jam di tiap perbatasan split dibuang agar label tidak bocor |
| **Walk-forward CV** | Validasi bergeser: latih di masa lalu, uji di masa lebih muda, berulang |
| **Rank IC** | Korelasi peringkat (Spearman) antara prediksi dan realisasi |
| **Hit ratio** | Proporsi prediksi searah dengan realisasi (diFiltered ke gerak signifikan) |
| **Paired bootstrap** | Uji selisih dua model pada sampel yang sama, resampling 1.000× |
| **Baseline tanpa-sentimen** | Model dengan fitur event+makro+waktu saja; pembanding untuk klaim "sentimen menambah nilai" |
| **Champion** | Model terpilih berdasarkan skor CV (bukan manual) |
| **Provenance** | Manifest asal, waktu pembuatan, dan flag simulasi tiap artifact |
| **Unavailable** | Kontrak kegagalan: response berbentuk, field null, bukan angka palsu |
