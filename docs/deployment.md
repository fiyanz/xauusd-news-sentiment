# Deployment Runbook — XAUUSD News Sentiment

Panduan deploy produksi ke VPS secara **pull-only langsung dari Docker Registry (GHCR) tanpa perlu `git clone` di server**.
Semua file yang sebelumnya dibind-mount (`nginx.conf`, `.agents/agent-skills`, model ML) sudah dibake ke image GHCR. Data historis diambil dari **Cloud PostgreSQL (`DATABASE_URL`)** — **server produksi tidak pernah mengunduh dataset Kaggle** (Kaggle hanya dipakai untuk testing di CI/CD).
Semua perintah memakai **`-f compose.yaml`** supaya `compose.override.yaml` (dev-only) tidak ikut terpakai.

> Server **tanpa `git clone`** cukup mengambil 2–3 file ini lalu `pull && up -d`:
> ```bash
> mkdir -p /opt/xauusd && cd /opt/xauusd
> curl -fsSLO https://raw.githubusercontent.com/fiyanz/xauusd-news-sentiment/main/compose.yaml
> curl -fsSLO https://raw.githubusercontent.com/fiyanz/xauusd-news-sentiment/main/compose.server-network.yaml
> curl -fsSL https://raw.githubusercontent.com/fiyanz/xauusd-news-sentiment/main/.env.production.example -o .env
> nano .env
> docker compose -f compose.yaml -f compose.server-network.yaml pull
> docker compose -f compose.yaml -f compose.server-network.yaml up -d
> ```
> Service one-shot `migrate` menerapkan skema ke Cloud `DATABASE_URL`, `bootstrap-data` mengisi volume `sentiment-data` dari Cloud PostgreSQL bila volume masih kosong (< 0.5 detik jika sudah ada), dan `mlflow-register` mendaftarkan model `@production` ke `mlflow`.

## 1. Arsitektur

```
Reverse proxy server (port 80/443)
   ├── Opsi A: loopback 127.0.0.1:8080 (default compose.yaml)
   └── Opsi B: external network SERVER_PROXY_NETWORK → http://xauusd-gateway:80 (compose.server-network.yaml)
         └── nginx (gateway internal stack, port container 80)
               ├── /api/v1/            → api:4000   (Fastify, SSE-aware)
               ├── /api/market/stream  → web:3000   (Next.js SSE proxy ke Deriv, buffering off)
               ├── /api/agent/*        → web:3000   (Next.js SSE proxy ke Hermes AI, buffering off)
               └── /                   → web:3000   (Next.js 15 standalone)
mlflow (:5000 internal / default host bind 127.0.0.1:5050) ──→ SQLite volume mlflow-data + mlflow-artifacts
sentiment (:8000 internal) ──→ pull @production dari mlflow:5000 + fallback models/ baked
api ── HTTP ──→ sentiment:8000 (/health /models/status /models/reload /sync /events/forecasts* /predict/news)
worker ─ HTTP ─→ sentiment:8000 (cron ingest + sync + /calendar/refresh)
api/worker/migrate/sentiment ──(TLS ?sslmode=require)──→ Cloud PostgreSQL (DATABASE_URL, mis. TiDB Cloud PG)
```

| Image | Isi | Catatan ukuran |
|---|---|---|
| `ghcr.io/fiyanz/xauusd-news-sentiment/web` | Next.js 15 standalone, node:22-slim | ~300 MB |
| `ghcr.io/fiyanz/xauusd-news-sentiment/app` (`runtime`) | api + worker (Node 22 + ca-certificates) | 1,03 GB |
| `ghcr.io/fiyanz/xauusd-news-sentiment/migrate` (`migrate`) | `drizzle-kit migrate` one-shot | 1,33 GB |
| `ghcr.io/fiyanz/xauusd-news-sentiment/sentiment` | python:3.12-slim + torch CPU + mlflow-skinny + ca-certificates + models/reports | ~3,5 GB |
| `ghcr.io/fiyanz/xauusd-news-sentiment/mlflow` | python:3.12-slim + `mlflow==3.18.0` + ca-certificates | ~350 MB |
| `ghcr.io/fiyanz/xauusd-news-sentiment/nginx` | Gateway `nginx:1.27-alpine` + `nginx.conf` baked (SSE-aware) | ~50 MB |
| `postgres:16.6-alpine` *(opsional `--profile local-db`)* | Tidak dijalankan di produksi default (memakai Cloud DB) | ~250 MB |

### Model Registry MLflow

Tiga bundle model di `services/sentiment-analysis/models/` dikelola sebagai **Registered Models** di MLflow dengan alias **`@production`** (bisa diganti lewat `MLFLOW_MODEL_ALIAS`):

| Model Key | Registered Model Name | Artefak Utama (+ Tambahan) |
|---|---|---|
| `macro_forecaster` | `xauusd-macro-forecaster` | `models/dl_macro_forecaster.pt` |
| `event_response` | `xauusd-event-response` | `models/dl_xau_response.pt` |
| `news_champion` | `xauusd-news-champion` | `models/champion_fair_model.joblib`, `bucket_reducer.joblib`, `tfidf_vectorizer.joblib` |

- Registrasi bersifat **idempoten** (berbasis tag `artifact_sha256`): jika bobot model tidak berubah, registrasi tidak membuat versi duplikat.
- Saat container `sentiment` start, ia menarik artefak `@production` ke volume `sentiment-mlflow-cache` (`/models/.mlflow_cache`). Jika `MLFLOW_REQUIRED=true` dan MLflow tidak siap / alias belum ada, startup fail-fast; jika `false` (default), fallback ke `models/` yang dibake di image.

## 2. Spesifikasi Minimum VPS

- **2 vCPU / 4 GB RAM / 25 GB disk** (disarankan **4 GB+ RAM** atau tambah swap 2 GB untuk torch CPU + Postgres + MLflow).
- OS: Ubuntu 22.04/24.04 LTS (atau Debian 12).
- **Bebas bentrok port dengan Docker Compose lain di server**: secara default stack ini tidak membinding port `80`, `443`, `5432`, atau `5000` di host — gateway hanya bind ke `127.0.0.1:8080` dan MLflow ke `127.0.0.1:5050` (atau zero host port bila memakai `compose.server-network.yaml`).

## 3. Instalasi Docker

```bash
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker $USER   # logout/login lagi setelah ini
docker compose version          # pastikan Compose v2+ tersedia
```

## 4. Kloning Repositori dan Konfigurasi `.env`

```bash
sudo mkdir -p /opt && sudo chown $USER /opt
cd /opt
git clone https://github.com/fiyanz/xauusd-news-sentiment.git
cd xauusd-news-sentiment

cp .env.production.example .env
nano .env
```

Variabel penting di `.env`:

| Variabel | Wajib | Keterangan |
|---|---|---|
| `DATABASE_URL` | **Ya** | URL Cloud PostgreSQL (mis. TiDB Cloud PG) lengkap dengan `?sslmode=require`. Tidak memakai container Postgres lokal. |
| `PIPELINE_SYNC_TOKEN` | **Ya** | Token acak (`openssl rand -hex 32`) untuk header `x-pipeline-token` (`/api/v1/pipeline/sync`, `/events/forecast/refresh?fast=false`, `/models/reload`). |
| `WEB_ORIGIN` | **Ya** | Origin web publik (CORS API), mis. `https://domain-anda.com`. |
| `APP_BIND_HOST` / `APP_HTTP_PORT` | Opsional | Default `127.0.0.1` / `8080` untuk gateway `nginx` (aman bila port `80` dipakai proxy server). |
| `SERVER_PROXY_NETWORK` | Opsional | Nama external Docker network proxy server (mis. `cloudflare_net` / `proxy`). Jika diisi, `prod-deploy.sh` otomatis memakai `compose.server-network.yaml` (alias `xauusd-gateway:80`, zero host port). |
| `MLFLOW_TRACKING_URI` | Opsional | Default `http://mlflow:5000`. Override bila memakai MLflow server eksternal. |
| `MLFLOW_BACKEND_STORE_URI` | Opsional | Default SQLite (`/mlflow/data/mlflow.db`). Untuk produksi bersih, arahkan ke Cloud PostgreSQL (mis. DB/schema `mlflow` + `?sslmode=require`). |
| `MLFLOW_ARTIFACTS_DESTINATION` | Opsional | Default `/mlflow/artifacts`. Isi `s3://<bucket>/mlflow-artifacts` + `MLFLOW_S3_ENDPOINT_URL` & credential AWS/R2 untuk menyimpan biner model di Cloudflare R2 / S3. |
| `MLFLOW_MODEL_ALIAS` | Opsional | Default `production` (`@production`). |
| `MLFLOW_REQUIRED` | Opsional | `false` (fallback lokal) atau `true` (wajib dari MLflow). |
| `MLFLOW_AUTO_REGISTER` / `MLFLOW_AUTO_PROMOTE` | Opsional | Auto-log run saat full retrain DL (`true`/`false`). |
| `LLM_CHAT_BASE_URL` / `LLM_CHAT_API_KEY` / `LLM_CHAT_MODEL` | Opsional | Konfigurasi LLM untuk panel **Hermes AI**. |
| `DECISION_LLM_BASE_URL` / `DECISION_LLM_API_KEY` / `DECISION_LLM_MODEL` | Opsional | Konfigurasi LLM decision engine. |
| `DERIV_APP_ID` / `DERIV_API_TOKEN` | Opsional | Akun demo/trade Deriv untuk eksekusi & jurnal trade. |
| `NEWSAPI_AI_KEY` / `NEWS_API_KEY` / `GNEWS_API_KEY` | Opsional | API key berita eksternal untuk pipeline Python. |

## 5. Deployment Pull-Only di Server (Tanpa `git clone`)

Seluruh config (`nginx.conf`, `.agents/agent-skills`) & seeder data sudah masuk image GHCR. Saat deploy pertama di server:

```bash
mkdir -p /opt/xauusd && cd /opt/xauusd
curl -fsSLO https://raw.githubusercontent.com/fiyanz/xauusd-news-sentiment/main/compose.yaml
curl -fsSLO https://raw.githubusercontent.com/fiyanz/xauusd-news-sentiment/main/compose.server-network.yaml
curl -fsSL https://raw.githubusercontent.com/fiyanz/xauusd-news-sentiment/main/.env.production.example -o .env
nano .env   # isi DATABASE_URL, PIPELINE_SYNC_TOKEN, WEB_ORIGIN, SERVER_PROXY_NETWORK="cloudflare_net"

docker compose -f compose.yaml -f compose.server-network.yaml pull
docker compose -f compose.yaml -f compose.server-network.yaml up -d
```

Urutan startup otomatis pada `up -d` (Mode Server Stateless):
1. **`mlflow`** start sampai sehat (`MLFLOW_BACKEND_STORE_URI` Cloud PG / SQLite + `MLFLOW_ARTIFACTS_DESTINATION` R2/S3 / volume), dan **`migrate`** menjalankan migrasi ke Cloud `DATABASE_URL`.
2. **`mlflow-register`** (one-shot idempoten via tag SHA-256) memastikan model terdaftar di MLflow alias **`@production`**.
3. **`sentiment`** menarik model `@production` dari `mlflow` lalu start dalam mode stateless DB-first (`STATELESS_DB_FIRST=true`, tanpa `bootstrap-data`, tanpa download Kaggle, dan tanpa `POST /sync` berat di server).
4. **`api`** & **`worker`** (`WORKER_STATELESS_DB_ONLY=true`: hanya sync candle Deriv & event study langsung ke Cloud PG) start → **`web`** start → **`nginx`** (`xauusd-gateway:80` pada `cloudflare_net`) start.

> Catatan: pipeline sync berita/makro/kalender/forecast periodik dijalankan di luar server lewat GitHub Actions workflow `.github/workflows/pipeline-sync.yml` (set `DATABASE_URL` di GitHub Secrets) dan langsung menyimpan hasilnya ke Cloud PostgreSQL.

## 6. Integrasi dengan Docker Compose Reverse Proxy Server

Jika server Anda sudah menjalankan stack Docker Compose lain (mis. Nginx/Caddy/Traefik yang memegang port `80`/`443`), cek dulu container, network, dan port yang sedang terpakai di VPS:

```bash
docker ps --format 'table {{.Names}}\t{{.Ports}}\t{{.Networks}}'
docker network ls
ss -tulpn | grep -E ':80|:443|:5000|:5432|:8080' || true
```

Pilih salah satu pola integrasi berikut:

### Opsi A — Forward lewat loopback host (`127.0.0.1:8080`, default)

Tidak perlu mengubah `SERVER_PROXY_NETWORK`. Jika port `8080` juga sudah dipakai service lain, cukup ubah `APP_HTTP_PORT="8081"` (atau port kosong lainnya) di `.env`.

**Contoh Caddy (`Caddyfile`):**
```caddyfile
xauusd.domain-anda.com {
    reverse_proxy 127.0.0.1:8080 {
        flush_interval -1
    }
}
```

**Contoh Nginx host (`server` block):**
```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_read_timeout 3600s;
}
```

### Opsi B — Join external Docker network server (`SERVER_PROXY_NETWORK="cloudflare_net"`)

Direkomendasikan bila server Anda memakai **Cloudflare Tunnel (`cloudflared`)** atau reverse proxy Docker Compose lain pada network eksternal (misalnya `cloudflare_net` seperti di `kudostack-workspace`). Isi nama network di `.env`:
```dotenv
SERVER_PROXY_NETWORK="cloudflare_net"
```
Saat `./scripts/prod-deploy.sh` dijalankan, `compose.server-network.yaml` otomatis diaktifkan:
- Container `nginx` stack ini **tidak membuka port host sama sekali**, dan terhubung ke network `cloudflare_net` dengan hostname DNS **`xauusd-gateway:80`**.
- Cukup arahkan Cloudflare Tunnel public hostname (atau Nginx/Caddy di network `cloudflare_net`) ke Service URL:
  - **`http://xauusd-gateway:80`**

```caddyfile
# Atau jika proxy Caddy/Nginx ada di network cloudflare_net:
xauusd.domain-anda.com {
    reverse_proxy xauusd-gateway:80 {
        flush_interval -1
    }
}
```

### Opsi C — Server sudah punya MLflow / PostgreSQL sendiri

- **MLflow eksternal**: set `MLFLOW_TRACKING_URI="https://mlflow.internal"` (atau URL container MLflow server Anda) di `.env`, lalu deploy model dengan `./scripts/deploy-models-mlflow.sh`.
- **PostgreSQL eksternal**: uncomment dan isi `DATABASE_URL="postgres://user:pass@host:5432/xauusd_market"` di `.env`.

## 7. Mengakses MLflow UI & Hot-Reload Model

Karena port MLflow default hanya bind di `127.0.0.1:5050` di server, buka via SSH tunnel dari laptop:

```bash
ssh -N -L 5050:127.0.0.1:5050 user@ip-vps
# Lalu buka di browser lokal: http://127.0.0.1:5050
```

Saat ada model baru di MLflow Registry (setelah `./scripts/deploy-models-mlflow.sh --force` atau promosi versi di UI MLflow), `sentiment` bisa memuat ulang tanpa restart container:

```bash
docker compose -f compose.yaml exec sentiment python -c "
import os, urllib.request
req = urllib.request.Request(
  'http://127.0.0.1:8000/models/reload',
  method='POST',
  headers={'x-pipeline-token': os.environ['PIPELINE_SYNC_TOKEN']},
)
print(urllib.request.urlopen(req).read().decode())
"
```

## 8. Verifikasi Pasca-Deploy

```bash
docker compose -f compose.yaml ps
# Jika memakai external network: tambahkan `-f compose.server-network.yaml`
curl -fsS http://127.0.0.1:8080/api/v1/system/health   # (Opsi A loopback)
curl -fsS http://127.0.0.1:8080/ -o /dev/null -w '%{http_code}\n'
# Cek status sinkronisasi model MLflow di container sentiment:
docker compose -f compose.yaml exec -T sentiment \
  python -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8000/models/status').read().decode())"
# Verifikasi SSE live stream (tidak ter-buffer nginx):
curl -N --max-time 10 http://127.0.0.1:8080/api/v1/market/xauusd/stream
```

## 9. Pembaruan Rilis & CI/CD

Push ke branch `main` memicu GitHub Actions (`.github/workflows/deploy.yml`) untuk membangun 6 image (`web`, `app`, `migrate`, `sentiment`, `mlflow`, `nginx`) ke GHCR. Jika secrets SSH diisi (`SSH_HOST`, `SSH_USER`, `SSH_KEY`, `DEPLOY_PATH`), job `deploy` otomatis memperbarui `compose*.yaml`, menjalankan `pull`, lalu `up -d --remove-orphans` (tanpa butuh `git clone` di `DEPLOY_PATH`).

Untuk update manual di server:

```bash
cd /opt/xauusd
docker compose -f compose.yaml -f compose.server-network.yaml pull
docker compose -f compose.yaml -f compose.server-network.yaml up -d --remove-orphans
```

## 10. Backup & Perlindungan Data

- **JANGAN pernah menjalankan `docker compose down -v`** kecuali memang ingin menghapus volume MLflow (`mlflow-data`, `mlflow-artifacts`), dataset (`sentiment-data`), laporan (`sentiment-reports`), dan cache model (`sentiment-mlflow-cache`).
- Data aplikasi tersimpan aman di **Cloud PostgreSQL** (`DATABASE_URL`), bukan di container lokal — gunakan mekanisme backup/snapshot dari provider cloud database Anda (atau `pg_dump "$DATABASE_URL"`).
- Backup volume MLflow (`mlflow-data` + `mlflow-artifacts`):

```bash
docker run --rm -v xauusd-news-sentiment_mlflow-data:/data -v "$PWD":/backup alpine:3.20 \
  tar czf /backup/mlflow-data-$(date +%F).tar.gz -C /data .
docker run --rm -v xauusd-news-sentiment_mlflow-artifacts:/data -v "$PWD":/backup alpine:3.20 \
  tar czf /backup/mlflow-artifacts-$(date +%F).tar.gz -C /data .
```

## 11. Lingkungan Pengembangan Docker

```bash
docker compose up --build        # otomatis load compose.override.yaml (dev)
docker compose watch             # sync source + rebuild bila lockfile berubah
```

Mode dev membuka port `3000` (web), `4000` (api), `5000` (mlflow UI), `8000` (sentiment), `8080` (nginx), dan `5432` (postgres) di host. Jangan pakai mode ini di server produksi.

## 12. Catatan Teknis

- **Node type stripping (`packages/*`)**: Runtime `node:22-slim` memakai `NODE_OPTIONS=--experimental-transform-types`, dengan hasil `tsc` disalin ke sebelah `src/` di `Dockerfile.app`.
- **Bun Docker linker & ownership**: Semua Dockerfile JS/TS memakai `chown -R bun:bun /app` sebelum `USER bun` dan `bun install --frozen-lockfile --linker=hoisted`; `migrate` berjalan dari `working_dir: /app/packages/database`.
- **Nginx SSE Proxy**: `/api/v1/`, `/api/market/stream`, dan `/api/agent/*` memiliki blok `location` khusus dengan `proxy_buffering off` dan timeout 3600 detik agar streaming Deriv & Hermes AI tidak putus atau tertahan buffer.
- **Semua container berjalan non-root** (`node`, `bun`, `appuser`, `mlflowuser`) dengan log rotation 10 MB × 3 file.
