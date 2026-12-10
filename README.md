# XAUUSD Market Intelligence Terminal

Sistem informasi pasar emas (XAUUSD) dan analisis dampak rilis berita makro.
Monorepo **Bun + TypeScript** (Next.js, Fastify) dengan service **Python (uv)**
untuk pipeline data dan ML.

- **Repo:** https://github.com/fiyanz/xauusd-news-sentiment
- **Data:** https://www.kaggle.com/datasets/kyoushin/xauusd-news-sentiment-data

> **Integritas data:** seluruh angka analisis bersumber dari data nyata
> (BLS, FRED, yfinance, RSS, CFTC) dan setiap artefak membawa metadata
> *provenance*. Bila sumber tidak tersedia, sistem mengembalikan
> `status: "unavailable"` — bukan data sintetis.

---

## 1. Struktur Repositori

```text
sistem-informasi-market-xauusd/
├── apps/
│   ├── api/          # REST + SSE (Fastify) — harga, kalender, event study, COT, digest
│   ├── web/          # Terminal chart (Next.js 15 + lightweight-charts) + API routes
│   └── worker/       # Scheduled ingestion pipeline
├── packages/
│   ├── types/              # Skema Zod bersama (OHLCV, COT, dst.)
│   ├── database/           # Skema Drizzle (PostgreSQL) + migrasi
│   ├── core-analytics/     # Surprise, reaction windows, agregasi event study
│   └── financial-clients/  # Kalender, COT CFTC, candle XAUUSD
├── services/
│   └── sentiment-analysis/ # Pipeline Python: acquire → process → features → ML
├── docs/                   # PRD, arsitektur, diagram
├── .agents/skills/         # Skill agent (Claude Code / Hermes)
└── .env.example
```

## 2. Quickstart

```bash
# 1. Dependensi TypeScript (Bun)
bun install

# 2. Service Python
cd services/sentiment-analysis
uv sync
uv run python -m nltk.downloader vader_lexicon   # sekali saja

# 3. Database PostgreSQL
#    Salin .env.example ke .env (root) dan sesuaikan DATABASE_URL.
cd ../../packages/database
bun run db:migrate        # menerapkan migration dari ./drizzle

# 4. Pipeline data + ML (opsional: config default memakai artifact repo)
cd ../../services/sentiment-analysis
uv run python -m src.pipeline.sync
uv run python -m src.pipeline.backfill_sql   # backfill data live/pipeline ke PostgreSQL

# 5. Jalankan aplikasi (dari root + service HTTP sentiment)
bun run dev
#   web    -> http://localhost:3000
#   api    -> http://localhost:4000
#   worker -> bun x tsx apps/worker/src/index.ts

# Service sentiment (dari services/sentiment-analysis)
ENABLE_NEWS_WATCHER=true uv run uvicorn src.serve:app --host 0.0.0.0 --port 8000
```

## 3. Sumber Data

| Kebutuhan | Sumber | Keterangan |
|---|---|---|
| Actual CPI / core CPI / NFP | BLS API v2 | Tanpa key (batas 25 query/hari, di-cache) |
| Core PCE, FOMC target rate | FRED CSV publik | `fredgraph.csv?id=...` |
| H1 history + intraday 5m/15m | yfinance `GC=F` | Intraday maks ~60 hari |
| Berita & sentimen | RSS + VADER, HuggingFace, GDELT, newsapi.org, GNews | Lihat §3.1 |
| COT | CFTC `deafut.txt` | Non-commercial long/short emas |
| Forecast konsensus | — | Tidak ada sumber keyless; surprise = actual − previous |

### 3.1 Korpus Berita

| Sumber | Isi | Volume | Catatan |
|---|---|---|---|
| HuggingFace `ashraq/financial-news` | judul | 12.471 | Snapshot 2010–2020, keyless |
| GDELT News Headlines 2022 | judul | 20.629 | Keyless, dataset HF |
| HuggingFace `ashraq/financial-news-articles` | **isi** | 563 | 2018 |
| HuggingFace `openalphalab/gdelt-news` | **isi** | 430 | 2020 |
| newsapi.org (`NEWS_API_KEY`) | **isi** | ~363 | Berita terkini, 1 halaman/query |
| GNews (`GNEWS_API_KEY`) | **isi** | ~40 | Berita terkini |
| RSS (9 feed) | judul + ringkasan | ~465 | ~14 hari terakhir |

Key dibaca dari `.env` (repo root). Hanya ~5,6% artikel yang punya isi penuh;
sisanya judul saja. API gratis hanya untuk berita **terkini**, bukan historis.

`config.yaml` (`services/sentiment-analysis`) memegang daftar feed, ticker makro,
dan *lookback* berita. Path dataset eksternal (`price_file_raw`,
`calendar_file_raw`) bersifat opsional; bila `null`, pipeline memakai artifact
yang sudah ada di repo.

## 4. Pipeline Data & ML

Alur lengkap (`src/pipeline/sync.py`):

```text
price → intraday → macro → calendar → news → harmonize
      → features → buckets → retrain → evaluate → predict → provenance
```

```mermaid
flowchart LR
    subgraph ACQ[Acquire]
        BLS[BLS API v2] --> P[(data/raw)]
        FRED[FRED CSV] --> P
        YF[yfinance GC=F] --> P
        CAL[Calendar] --> P
        RSS[RSS + VADER] --> C[(news_corpus.jsonl)]
        HF[HuggingFace news] --> C
        GD[GDELT 2022] --> C
        API[newsapi.org + GNews] --> C
    end
    P --> H[harmonize]
    C --> H
    H --> F[features + TF-IDF + embedding]
    F --> B[bucket 4H]
    B --> R[retrain + eval + predict]
    R --> O[reports + latest_prediction]
    R --> M[(models)]
```

- **Bucket full-history** (`src/process/price_buckets.py`, `data.bucket_mode:
  price_history`): bucket dibuat untuk **seluruh history harga** (2010–2026,
  ~26k bucket 4H), fitur berita netral (0) bila tidak ada artikel. Ukuran sampel
  tidak lagi dibatasi cakupan berita, sehingga evaluasi benar-benar bermakna.
  Mode `news_only` (bucket hanya saat ada artikel) masih tersedia.
  `split_mode: chronological | news_era` memilih cara pembagian train/test.

- **Retrain stage** (`src/pipeline/retrain.py`) menjalankan `train → significance
  → eval fair → eval models → predict` di atas artifact terbaru, sehingga model
  dan laporan tidak tertinggal dari data.
- **Pipeline realtime** (`src/pipeline/realtime.py`): loop berulang yang menjalankan
  sync penuh dengan jeda `--interval` (default 30 menit), status tercatat di
  `data/processed/realtime_status.json`, berhenti anggun saat Ctrl+C, dan kegagalan
  satu siklus tidak menghentikan loop.
- **Preprocessing fitur** (`src/features/reduce.py`): blok berkorelasi (makro,
  topik, interaksi sentimen, TF-IDF) dikompresi PCA yang difit pada data
  training saja; waktu di-encode siklikal; TF-IDF ikut dipakai.
- **Embedding kalimat** (`src/features/embeddings.py`): sentence-transformers
  `all-MiniLM-L6-v2` (384 dimensi) untuk judul + isi berita; PCA difit pada
  training saja; embedding mentah di-cache di `models/embeddings/`.
- **Preprocessing teks** (`src/features/text_preprocess.py`): stemming Porter +
  stop words + TF-IDF n-gram (1,2) 300 fitur.
- **Bobot topik** (`src/features/topic_weights.py`): bobot dari data training
  saja (SMD return positif vs negatif, dipotong 0,25–2,0).
- **Korpus berita persisten** (`src/acquire/corpus.py`, append-only, dedupe URL)
  + **GDELT historis** + **HuggingFace financial news** + **API berita berisi**
  (`src/acquire/news_api.py`, `src/acquire/news_body.py`).
- **Surprise carry-forward** (`src/process/bucket_harmonize.py`): fitur makro
  tidak lagi NaN di bucket tanpa rilis — diisi surprise rilis terakhir yang
  sudah terbit + `surprise_age_hours` (point-in-time safe).
- **Evaluasi kontribusi sentimen** (`src/evaluate/significance.py`): `sentiment_adds_value`
  diuji dengan *paired bootstrap* (1.000 resampling) apakah model penuh
  mengungguli baseline makro — bukan sekadar p-value model penuh. Laporan
  memuat `baseline_rank_ic`, `delta_rank_ic`, dan `paired_ic_test`.
- Guard: bila sampel < 20 bucket, training dilewati dan model lama dipertahankan
  (tidak ada hasil yang difabrikasi).
- `data/processed/provenance.json` mencatat sumber, `generated_at`, dan status
  simulasi setiap artefak.
- **Pre-Event Macro Forecaster 2-Tahap** (`src/models/dl_event_forecaster.py`,
  `src/process/event_panel.py`): Stage 1 memprediksi rilis makro mendatang
  (NFP, CPI, PCE, FOMC — termasuk `FOMCMacroNet` 25 fitur makro inti dengan
  `hidden_dim=12`, dropout `0.45`, weight decay `0.12`, damped class weights,
  dan temperature scaling) lalu Stage 2 memproyeksikan arah serta lebar ayunan
  1 jam harga XAU/USD.
- **Persistensi PostgreSQL (SQL + JSONB)** (`packages/database` 20 tabel Drizzle
  + `services/sentiment-analysis/src/db.py`): seluruh data live & pipeline
  operasional (kalender + audit revisi, seri makro harian/bulanan, berita live,
  histori forecast, arsip Prediksi vs Aktual dengan immutability SQL atomik,
  evaluasi model, dan log `pipeline_runs`) tersimpan di PostgreSQL, sementara
  parquet training historis yang besar tetap disimpan di disk/Kaggle.

## 5. Output & Laporan

| File | Isi |
|---|---|
| `reports/significance.json` | champion, rank IC + p-value, hit ratio + CI95 + p-value, Pesaran-Timmermann, negative control, `sentiment_adds_value` |
| `reports/full_metrics_evaluation.json` | metrik lengkap semua model pada test set |
| `reports/fair_comparison_results.json` | baseline vs full model |
| `reports/reformed_evaluation.md` | laporan evaluasi signifikansi statistik |
| `data/processed/latest_prediction.json` | prediksi 4H terbaru untuk API |

## 6. Referensi API

| Endpoint | Fungsi |
|---|---|
| `GET /api/v1/market/xauusd/latest` | harga terakhir |
| `GET /api/v1/market/xauusd/candles` | candle per timeframe (intraday nyata bila ada) |
| `GET /api/v1/market/xauusd/stream` | SSE tick (ditandai `isSimulated`) |
| `GET /api/v1/calendar/upcoming` | kalender ekonomi (DB-first PostgreSQL dengan fallback CSV) |
| `GET /api/v1/analytics/event-study/:code` | event study dari data nyata |
| `GET /api/v1/analytics/macro-sentiment/latest` | prediksi model |
| `GET /api/v1/analytics/event-forecasts` | proyeksi event makro & dampak XAU/USD (+ fallback PostgreSQL) |
| `GET /api/v1/analytics/event-forecasts/history` | histori append-only `event_forecast_runs` |
| `GET /api/v1/analytics/event-archive` | arsip Prediksi vs Aktual (JSON / CSV dari PostgreSQL) |
| `POST /api/v1/analytics/event-forecasts/refresh` | refresh proyeksi (default `fast=true` + cooldown 30s; `fast=false` wajib `x-pipeline-token`) |
| `GET /api/v1/reports/cot/latest` | COT CFTC |
| `GET /api/v1/reports/daily/latest` | digest harian |
| `GET /api/v1/pipeline/runs` | riwayat eksekusi pipeline tersanitasi |
| `POST /api/v1/pipeline/sync` | trigger pipeline (wajib `x-pipeline-token`, constant-time) |

Route web (`/api/market/*`) adalah proksi/fallback yang membaca file pipeline
secara langsung; semua menerapkan kontrak `unavailable`.

## 7. Pengujian

```bash
bun run test          # 4 workspace (core-analytics, financial-clients, web, worker)
bun run check-types   # tsc --noEmit semua package
bun run lint
bun run build

cd apps/api
bunx vitest@2.1.9 run test/agent-runtime.test.ts test/security-fixes.test.ts

cd ../../services/sentiment-analysis
uv run pytest -q
```

## 8. Cara Kerja Analisis Sentimen

Lihat [docs/CARA_KERJA_SENTIMEN.md](docs/CARA_KERJA_SENTIMEN.md) untuk penjelasan
teknis lengkap mengenai ekstraksi fitur berita, interaksi topik, strategi
pembagian data, serta hasil evaluasi dampak sentimen.

- Berita diberi skor sentimen (VADER / Loughran-McDonald) dan dipasangkan dengan
  return 4 jam **setelah** waktu terbit (anti look-ahead).
- Analisis dampak menunjukkan berita negatif berhubungan dengan return 4h
  rata-rata −0,0355% (signifikan), sedangkan berita positif rata-rata +0,0111%
  (tidak menunjukkan sinyal signifikan).
- Per topik, berita **komoditas/emas** menunjukkan sinyal signifikan (p=0,0005),
  sedangkan topik umum (*financial_markets*) tidak menunjukkan sinyal signifikan.
- Evaluasi *paired bootstrap* antara model penuh dan baseline makro saat ini
  menunjukkan sentimen belum terbukti menambah nilai prediktif secara signifikan.

## 9. Keterbatasan

- **Isi berita terbatas.** Hanya ~5,6% artikel yang punya isi penuh; sisanya
  judul saja. API gratis (newsapi.org/GNews) hanya berita terkini, jadi tidak
  menambah data historis.
- **Gap 2021–2025.** Periode ini tidak punya berita (kecuali 2022 dari GDELT),
  sehingga model tidak dapat diuji di sana.
- **Surprise makro seringkali kosong.** Bila tidak ada rilis makro dengan
  *actual* yang overlap jendela berita (mis. rilis belum masuk BLS), fitur
  `surprise_val`/`z_score` bernilai NaN dan diimputasi 0 dengan `has_event = 0`;
  ini diungkapkan di bundle model.
- **Migrasi DB** butuh PostgreSQL yang sedang jalan (`bun run db:migrate`).
- **Dataset eksternal lama** (`expert-advisor-trade`) opsional; regenerasi
  historis penuh butuh path tersebut di `config.yaml`.

## 10. Distribusi Dataset

Data olahan (korpus, fitur, bucket, harga, kalender, makro) disimpan di dataset publik Kaggle, bukan di repo Git. Repo hanya berisi kode.

- **Repo kode:** https://github.com/fiyanz/xauusd-news-sentiment
- **Dataset:** https://www.kaggle.com/datasets/kyoushin/xauusd-news-sentiment-data

Dataset: `kyoushin/xauusd-news-sentiment-data` (publik — bisa diunduh **tanpa Kaggle API key**):

```bash
# Cara cepat (tanpa API key, otomatis petakan ke services/sentiment-analysis/data/):
./scripts/fetch-kaggle-data.sh --version 4 --require-all

# Atau via Kaggle CLI:
kaggle datasets download -d kyoushin/xauusd-news-sentiment-data -p /tmp/kaggle_data --unzip
```

Isi dataset:

| Path | Isi |
|---|---|
| `raw/price/xauusd_h1_complete.csv` | harga H1 XAU/USD 2010–2026 |
| `raw/price/xauusd_m5.csv`, `xauusd_m15.csv` | bar intraday M5 & M15 |
| `raw/calendar/economic_calendar_enriched.csv` | kalender makro AS + surprise PIT |
| `raw/macro/macro_context.csv` | konteks makro harian (`shift(1)` PIT) |
| `raw/macro/macro_monthly_indicators.csv` | indikator makro bulanan PIT (`PPI`, `UNRATE`, `CPI`, upah) |
| `raw/news/news_sentiment_feed.json` | feed berita RSS + skor VADER |
| `raw/news/hf_gold_news.parquet`, `loughran_mcdonald.csv` | arsip berita HF & kamus Loughran-McDonald |
| `processed/news_corpus.jsonl` | korpus berita 35k+ artikel (2010–2026) |
| `processed/dataset_article.parquet`, `dataset_hourly.parquet` | dataset harmonisasi per artikel & per jam |
| `processed/features.parquet`, `bucketed_features.parquet` | matriks fitur & bucket 4H + label |
| `processed/upcoming_event_forecasts.json`, `event_forecast_scoreboard.json` | hasil forecast event DL + scoreboard |
| `processed/forecast_archive/*`, `provenance.json` | arsip Prediksi vs Aktual & manifest lineage |

## 11. Keamanan & Operasi

- `PIPELINE_SYNC_TOKEN` divalidasi secara *constant-time* pada header
  `x-pipeline-token` untuk `POST /api/v1/pipeline/sync`,
  `POST /api/v1/analytics/event-forecasts/refresh?fast=false`, serta endpoint
  mutasi internal pada `:8000` (token belum diset → `503`, token tidak valid → `401`).
- `POST /api/v1/analytics/event-forecasts/refresh` memakai default `fast=true`
  dengan *cooldown* 30 detik (`429 rate_limited`) untuk mencegah beban CPU berlebih.
- URL berita eksternal divalidasi hanya untuk protokol `http:`/`https:` pada layer
  ingestion (`db.py`) dan rendering UI (`news-panel.tsx`) untuk mencegah XSS.
- Respons error HTTP `503` dan `GET /api/v1/pipeline/runs` disanitasi agar detail
  exception internal atau koneksi database tidak terekspos ke client.
- CORS dibatasi ke `WEB_ORIGIN` (default `http://localhost:3000`).
- Path data portabel via `REPO_ROOT` (env) atau diturunkan dari cwd.
- `.env` dibaca dari repo root oleh `loadEnv()` (turbo menjalankan task per-package).
