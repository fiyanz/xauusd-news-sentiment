# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

XAUUSD market intelligence terminal: monorepo Bun + TypeScript (Next.js, Fastify, worker) + service Python (uv) untuk pipeline data & ML. Bahasa UI & docs: Indonesia.

## Commands

TypeScript (root, bun 1.4.2 + turbo):
- `bun install` — semua dependency workspace
- `bun run dev` — web :3000, api :4000, worker (turbo, cwd per-package)
- `bun run build` / `bun run check-types` / `bun run lint` / `bun run test`
- Single test (vitest 2.x): `cd apps/web && bunx vitest run test/chart-viewport.test.ts` (pilih file; `-t "name"` untuk satu case). Test di: `packages/core-analytics`, `packages/financial-clients`, `apps/web`, `apps/worker`.
- Gotcha: `apps/api/test/server-contract.test.ts` adalah characterization test LIVE — butuh dev server :4000 + DB + sentiment service; body di-compare byte-exact vs `apps/api/test/fixtures/*.json`. Update fixture kalau shape response sengaja berubah.

Python (`cd services/sentiment-analysis`):
- `uv sync`; sekali saja: `uv run python -m nltk.downloader vader_lexicon`
- Test: `uv run pytest -q` (single: `uv run pytest tests/test_harmonize.py -q`)
- Pipeline penuh: `uv run python -m src.pipeline.sync`; retrain saja: `-m src.pipeline.retrain`; loop realtime: `-m src.pipeline.realtime --interval 1800`
- Service HTTP :8000: `uv run uvicorn src.serve:app --host 0.0.0.0 --port 8000`
- Makefile ada: `make test/data/features/train/eval`

Database: `cd packages/database && bun run db:migrate` (butuh Postgres jalan, `DATABASE_URL` dari root `.env`; skema berubah → `db:generate` dulu, jangan edit SQL migration manual).

## Architecture

Big picture yang butuh lintas-file:

- **Data integrity adalah kontrak sistem**: semua sumber data nyata (BLS, FRED, yfinance, RSS, CFTC, Deriv). Sumber gagal → response kontrak `unavailable` (JSON shaped: `status:"unavailable"` + field null), **bukan** angka palsu dan bukan error mentah. Berlaku semua endpoint TS, HTTP layer sentiment (503), dan pipeline (`status:"skipped"|"unavailable"`). Jangan pernah "mempercantik" kegagalan dengan data sintetis.
- **apps/api** (Fastify, `src/server.ts`): semua route `/api/v1`, satu plugin per domain di `src/routes/*.ts` + `src/feed/deriv-sse.ts` (SSE, satu WebSocket Deriv `frxXAUUSD` shared, tick tidak disimpan ke DB). `server.ts` memakai hand-rolled `loadEnv()` dari root `.env` lalu dynamic-import plugin — env constants module-level, **urutan import load-bearing**. Cache candle 30s in-process (TiDB query ~4.6s).
- **apps/web** (Next 15): satu halaman terminal (`src/app/page.tsx`). Chart: `src/lib/chart-viewport.ts` (geometri pure, deep module) + `src/components/market-chart.tsx` (adapter tipis lightweight-charts **v5**; volume overlay, RSI di pane 1) + `src/lib/indicators.ts` (MA/EMA/BB/RSI murni) + `src/components/chart-drawings.tsx` (SVG overlay: trendline/horizontal/measure). API routes `src/app/api/market/*` pattern: proxy ke api :4000 → fallback baca file lokal → `unavailable`.
- **apps/worker**: loop ingest (5 min dev / 15 min prod), heartbeat `/tmp/worker-heartbeat`. Semua write `price_candles` HANYA lewat `src/candle-store.ts` (batch 500; guard provenance: hanya baris `source='deriv-cfd'` boleh refresh, CSV/synthetic selalu skip-existing).
- **packages/**: `@repo/types` = kontrak Zod tunggal; `@repo/database` (Drizzle, 8 tabel, re-export `db`); `@repo/core-analytics` (pure: surprise, `runEventStudy`); `@repo/financial-clients` (`candle-repository`: resolusi DB → CSV → unavailable, provenance vocabulary `'deriv-cfd' | 'csv-historical'`). Packages dikonsumsi **source TS** (`main` → `src/index.ts`, tanpa build). apps/web import `candle-repository` via **subpath** (webpack Next tak remap NodeNext `.js`→`.ts` di barrel).
- **services/sentiment-analysis** (Python, dijalankan `python -m src.…` dari dir service, bukan package terinstall): `src/pipeline/sync.py` = orchestrator (price → intraday → macro → calendar → news → harmonize → features → 4H buckets → retrain → eval → predict → provenance; urutan penting untuk point-in-time). `src/serve.py` = FastAPI (`POST /sync` single-flight 409, `/sync/status`, `/prediction`, `/health`). Config satu tempat: `config.yaml`.
- **Alur deploy**: volume `sentiment-data` satu-satunya penulis artifact pipeline (RW di sentiment, RO di api/worker — lihat compose.yaml). api/worker bicara ke sentiment via HTTP; web boleh fallback baca file lokal.

## Invariants (jangan dilanggar)

1. **Unavailable, bukan karangan** — lihat di atas. Tick SSE selalu ber-flag `isSimulated` saat bukan real.
2. **Point-in-time safety** — `merge_asof direction="backward"` di harmonize/bucketing; PCA & topic-weight difit pada data training saja; guard `MIN_SAMPLES=20` bucket di `src/pipeline/retrain.py` (skip training, pertahankan model lama). Ubah arah merge = korang validitas training/eval.
3. **Provenance** — tiap artifact punya `{source, generated_at, is_simulated}` di `data/processed/provenance.json` (di-merge, tidak di-replace; helper di `src/pipeline/provenance.py`).
4. **Single writer** — artifact pipeline ditulis hanya oleh service sentiment.
5. **Decoupling** — apps TS harus tetap berfungsi (dengan `unavailable`) saat sentiment service down; web membaca artifact/file lokal sebagai fallback.
6. **Honesty** — hasil model tidak signifikan dilaporkan apa adanya (`sentiment_adds_value` di `reports/significance.json`), tidak dikemas sebagai alpha.

## Ops & gotchas

- Root `.env` (dari `.env.example`) dibaca TS via hand-rolled `loadEnv()` (turbo menjalankan cwd per-package); Python hanya membacanya untuk API key berita opsional; path portable via `REPO_ROOT` (fallback `cwd/../..`).
- `POST /api/v1/pipeline/sync` wajib header `x-pipeline-token` (`PIPELINE_SYNC_TOKEN`); token tak diset → 503, salah → 401.
- Compose produksi: selalu `docker compose -f compose.yaml` (`compose.override.yaml` = dev-only). nginx :80 satu-satunya port publik (SSE-aware). Urutan: db → migrate (one-shot) → sentiment → api+worker → web → nginx.
- `data/` sentiment sengaja tidak masuk image (`.dockerignore`) — volume harus di-seed dari `data/` repo sebelum deploy pertama (docs/deployment.md §5). `docker compose down -v` = kehilangan semua data yang di-ingest.
- CI (`.github/workflows/deploy.yml`) hanya build+push 3 image ke GHCR + deploy SSH opsional; test jalan di `.github/workflows/ci.yml`.
- `pnpm-workspace.yaml` ada tapi vestigial — manager aktual bun.
- Docs penting: `docs/ARCHITECTURE.md` (module map + invariants), `docs/deployment.md`, `docs/STREAMING_CHART_ARCHITECTURE.md`, `docs/REALTIME_CHART_ARCHITECTURE.md`, `docs/CARA_KERJA_SENTIMEN.md`.
