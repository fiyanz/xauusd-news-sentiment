# Arsitektur Sistem Informasi Pasar Emas (XAUUSD) & Analisis Dampak Berita

Dokumen ini menjelaskan arsitektur teknis sistem: monorepo TypeScript (Bun),
service pipeline Python, alur data, dan integrasi model ML.

---

## 1. Struktur Monorepo (Bun + Turborepo)

```text
sistem-informasi-market-xauusd/
├── apps/
│   ├── api/          # Fastify — REST + SSE (port 4000)
│   ├── web/          # Next.js 15 App Router + lightweight-charts (top bar `agenda-impact-pill.tsx`, sanitasi URL berita di `news-panel.tsx`, port 3000)
│   └── worker/       # Scheduled ingestion (tsx)
├── packages/
│   ├── types/              # Skema Zod bersama (OHLCV, COT, EconomicRelease, dst.)
│   ├── database/           # Skema Drizzle (20 tabel PostgreSQL) + adapter kanonik (`candle-adapter.ts`, `pipeline-adapter.ts` dengan `node:timers/promises`)
│   ├── core-analytics/     # Surprise, reaction windows, agregasi event study
│   └── financial-clients/  # Kalender, COT CFTC, candle XAUUSD (DB → CSV), HTTP peer sentiment
├── services/
│   └── sentiment-analysis/ # Pipeline Python (uv): acquire → process → ML
├── docs/                   # PRD, arsitektur, diagram
├── .agents/skills/         # Skill agent (Claude Code / Hermes)
├── turbo.json
└── package.json
```

---

## 2. Alur Data & ML (services/sentiment-analysis)

```mermaid
flowchart TB
    subgraph ACQ[Acquire — keyless / API]
        BLS[BLS API v2]
        FRED[FRED CSV]
        YF[yfinance GC=F]
        CAL[Calendar]
        RSS[RSS 9 feed + VADER]
        HF[HuggingFace news]
        GD[GDELT 2022]
        API[newsapi.org + GNews]
    end

    subgraph CORPUS[Korpus berita]
        NC[(news_corpus.jsonl<br/>35.100 artikel)]
    end

    subgraph RAW[Data mentah]
        DR[(data/raw<br/>price, macro, news)]
    end

    BLS --> DR
    FRED --> DR
    YF --> DR
    CAL --> DR
    RSS --> NC
    HF --> NC
    GD --> NC
    API --> NC

    DR --> H[harmonize<br/>merge_asof backward]
    NC --> H
    H --> F[features<br/>TF-IDF + embedding + PCA]
    F --> B[bucket 4H<br/>topic weights + surprise]
    B --> R[retrain]
    R --> S[significance<br/>paired bootstrap]
    R --> E[eval fair]
    R --> P[predict 4H]
    R --> O[reports + provenance]
    R --> M[(models/joblib)]
```

```text
price → intraday → macro → calendar → news → harmonize
      → features → buckets → retrain → evaluate → predict → provenance
```

Semua artifact membawa metadata *provenance* (`source`, `generated_at`,
`is_simulated`). Bila sumber gagal, nilai yang dikembalikan adalah
`unavailable`/NaN — bukan pengganti karangan.

### 2.1 Pilihan representasi teks

| Tahap | Modul | Keterangan |
|---|---|---|
| Tokenisasi + stemming | `features/text_preprocess.py` | Porter stemmer, stop words, TF-IDF n-gram (1,2) 300 fitur |
| Embedding kalimat | `features/embeddings.py` | sentence-transformers `all-MiniLM-L6-v2` (384 dim), PCA fit on train |
| Reduksi blok | `features/reduce.py` | PCA per blok (macro/topic/interaction/tfidf), 90% varians |
| Bobot topik | `features/topic_weights.py` | SMD return train, clip 0,25–2,0 |

### 2.2 Pipeline realtime

`src/pipeline/realtime.py` menjalankan siklus sync penuh berulang dengan jeda
`--interval` (default 30 menit). Status tercatat di
`data/processed/realtime_status.json`; loop berhenti anggun saat Ctrl+C dan
kegagalan satu siklus tidak menghentikan loop.

### 2.3 Persistensi PostgreSQL (Data Live & Pipeline)

Data operasional live dan histori pipeline disimpan ke PostgreSQL (SQL + JSONB)
melalui `packages/database/src/schema.ts` (20 tabel Drizzle) dan adapter Python
`services/sentiment-analysis/src/db.py` (`psycopg[binary]`, multi-values batch):

- **7 tabel pipeline operasional**: `economic_release_revisions` (audit revisi rilis),
  `macro_daily_observations` (seri makro harian ternormalisasi),
  `macro_monthly_indicators` (indikator bulanan makro), `pipeline_runs`
  (log eksekusi & durasi), `event_forecast_runs` (histori proyeksi append-only),
  `event_forecast_archive` (arsip Prediksi vs Aktual dengan immutability SQL atomik
  via `ON CONFLICT ... DO UPDATE SET ... CASE WHEN` untuk baris `live`/`live_pre_release`
  yang sudah `graded`), dan `model_evaluations` (scoreboard & evaluasi OOS).
- Parquet training historis berukuran besar tetap berada di disk lokal / Kaggle agar
  beban database produksi tetap ramping dan fokus ke data live serta riwayat analitik.

### 2.4 Pre-Event Deep Learning Forecaster (2-Tahap)

Modul `src/models/dl_event_forecaster.py` dan `src/process/event_panel.py`
menjalankan prediksi dua tahap per rilis makro utama (NFP, CPI, PCE, FOMC):

- **Stage 1 (Makro)**: memprediksi angka/keputusan rilis mendatang. Untuk FOMC,
  `FOMCMacroNet` memakai 25 fitur makro inti dengan regularisasi ketat (hidden
  dimension 12, dropout, weight decay, label smoothing, damped class weights pada
  train fold, early stopping, serta validation temperature scaling) agar terhindar
  dari overfitting.
- **Stage 2 (Dampak XAU/USD)**: memproyeksikan arah bersih (P50 dalam USD & pips)
  serta lebar ayunan 1 jam saat rilis. Di UI top bar (`agenda-impact-pill.tsx`),
  nilai ini dirangkum menjadi satu status non-ambigu (`Agenda ... | Potensi Gerak ...`).

---

## 3. Integrasi Aplikasi TypeScript

```mermaid
sequenceDiagram
    autonumber
    actor Analyst
    participant Web as apps/web (Next.js)
    participant API as apps/api (Fastify)
    participant FS as File pipeline (CSV/JSON)
    participant Worker as apps/worker

    Note over Worker: Scheduled (cron / recursive)
    Worker->>FS: Jalankan src.pipeline.sync (data + retrain)
    Worker->>FS: Update latest_prediction.json & significance.json

    Analyst->>Web: Buka terminal
    Web->>FS: /api/market/candles (cache TTL)
    FS-->>Web: candle (source: real | estimated)
    Web->>API: /api/v1/analytics/event-study/:code
    API->>FS: kalender + candle nyata
    API-->>Web: surprise, reactions, historical logs
    Web->>API: /api/v1/market/xauusd/stream (SSE)
    API-->>Web: tick (ditandai isSimulated)
    Web-->>Analyst: chart + panel analitik
```

---

## 4. Diagram Deployment

```mermaid
graph TB
    subgraph Client
        Browser["Browser<br/>Next.js + lightweight-charts"]
    end

    subgraph Host
        Web["apps/web<br/>Next.js :3000"]
        API["apps/api<br/>Fastify :4000"]
        Worker["apps/worker<br/>ingestion loop"]
        Python["services/sentiment-analysis<br/>uv pipeline"]
    end

    subgraph Storage
        Postgres[("PostgreSQL<br/>Drizzle migration")]
        Files[("data/ + reports/<br/>CSV, parquet, joblib, JSON")]
        Kaggle[("Kaggle dataset<br/>kyoushin/xauusd-news-sentiment-data")]
    end

    subgraph External["Sumber Eksternal (keyless / API)"]
        BLS["BLS API v2"]
        FRED["FRED CSV"]
        YF["yfinance GC=F"]
        RSS["RSS feeds"]
        CFTC["CFTC COT"]
        HF["HuggingFace"]
        GD["GDELT"]
        NEWS["newsapi.org / GNews"]
    end

    Browser -->|HTTPS| Web
    Web -->|internal /api/market/*| Files
    Web -->|REST/SSE| API
    API -->|read| Files
    API -->|optional| Postgres
    Worker -->|spawn| Python
    Python --> BLS
    Python --> FRED
    Python --> YF
    Python --> RSS
    Python --> HF
    Python --> GD
    Python --> NEWS
    API --> CFTC
    Python --> Files
    Files -.->|arsip data| Kaggle
```

---

## 5. Hubungan Antar Modul

1. **`packages/types`** adalah kontrak data tunggal (Zod) yang dipakai
   `database`, `core-analytics`, `api`, dan `web`.
2. **`packages/financial-clients`** mengisolasi pembacaan data (CSV parser
   tahan-quote, path portabel via `REPO_ROOT`) sehingga ganti sumber data tidak
   mengubah modul analitik.
3. **`packages/core-analytics`** berisi matematika event study murni (tanpa I/O),
   sehingga teruji unit secara terisolasi.
4. **`services/sentiment-analysis`** bersifat otonom: pipeline dapat dijalankan
   tanpa aplikasi TypeScript, dan sebaliknya aplikasi tetap berjalan dengan
   artifact yang sudah ada.
5. **`apps/web`** membaca pipeline output langsung (fallback) selain lewat API,
   sehingga chart tetap cepat walau API analitik sedang mati.

---

## 6. Integritas, Keamanan & Pelaporan

- Setiap angka analitik dapat ditelusuri ke sumbernya lewat
  `data/processed/provenance.json` dan tabel `pipeline_runs`.
- Model dilatih di atas fitur nyata; hasil yang tidak signifikan dilaporkan
  jujur (`sentiment_adds_value: false`), bukan dipaksa terlihat sebagai *alpha*.
- **Kontrol keamanan API & service**:
  - `verifyPipelineToken` (`apps/api/src/routes/pipeline-auth.ts`) dan
    `_verify_pipeline_token` (`services/sentiment-analysis/src/serve.py`)
    memvalidasi `x-pipeline-token` secara *constant-time* untuk operasi mutasi berat
    (`/api/v1/pipeline/sync`, `/api/v1/analytics/event-forecasts/refresh?fast=false`,
    dan endpoint refresh di `:8000`).
  - `POST /api/v1/analytics/event-forecasts/refresh` memakai default `fast=true`
    dengan cooldown 30 detik (`429 rate_limited`) untuk mencegah CPU exhaustion/DoS.
  - URL berita eksternal divalidasi hanya untuk skema `http:`/`https:` di
    `db.py:_sanitize_http_url` saat ingestion dan `news-panel.tsx:safeExternalUrl`
    saat render untuk mencegah XSS (`javascript:` / `data:`).
  - Endpoint publik (`/api/v1/pipeline/runs`, `/events/forecasts/history`, dan
    handler 503 di `serve.py`) men-sanitasi pesan error agar stack/exception DB
    internal tidak bocor ke client.
- Regression tests menjaga: anti look-ahead (merge `backward`), provenance,
  signifikansi, keamanan endpoint, immutability arsip, dan skema fitur.

## 7. Repositori & Penyimpanan Data

- **Repo GitHub** (`fiyanz/xauusd-news-sentiment`) hanya berisi **kode**.
  Data dan cache di-gitignore; riwayat pernah di-rewrite dengan
  `git-filter-repo` untuk menghapus cache parquet >100 MB.
  https://github.com/fiyanz/xauusd-news-sentiment
- **Kaggle** menyimpan data olahan:
  `kyoushin/xauusd-news-sentiment-data` (korpus, fitur, bucket, harga, makro).
  https://www.kaggle.com/datasets/kyoushin/xauusd-news-sentiment-data
- **Skill agent** dipusatkan di `.agents/skills/`; `.claude/` dan `.hermes/`
  di-gitignore.

```mermaid
flowchart LR
    Kode["Repo GitHub<br/>kode + skill"] -->|pipeline menghasilkan| Data["Data olahan"]
    Data -->|unggah| Kaggle["Kaggle dataset"]
    Kaggle -->|unduh| Lokal["data/ lokal<br/>(gitignored)"]
    Lokal --> Kode
```
