#!/usr/bin/env bash
# =============================================================================
# prod-deploy.sh — Deployment produksi canonical ke VPS.
# Mendukung coexist dengan Docker Compose lain di server:
#   - Default: bind loopback host 127.0.0.1:${APP_HTTP_PORT:-8080} (bebas bentrok port 80)
#   - External network: jika SERVER_PROXY_NETWORK diisi di .env, otomatis memakai
#     compose.server-network.yaml (tanpa publish port host, alias `xauusd-gateway`)
#
# Urutan:
#   1. Validasi .env (tidak ada placeholder <GANTI_...>)
#   2. Pastikan volume sentiment-data sudah ter-seed (kecuali --skip-seed-check)
#   3. Validasi network eksternal jika SERVER_PROXY_NETWORK terisi
#   4. Pull image (atau build lokal dengan --build)
#   5. Jalankan db + mlflow, lalu register & promote model ke MLflow (@production)
#   6. Jalankan migrate + sentiment + api + worker + web + nginx (`up -d`)
#   7. Verifikasi health endpoint & status model MLflow
# =============================================================================
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

DO_BUILD=false
SKIP_SEED_CHECK=false
FORCE_REGISTER=false

for arg in "$@"; do
  case "$arg" in
    --build) DO_BUILD=true ;;
    --skip-seed-check) SKIP_SEED_CHECK=true ;;
    --force-register) FORCE_REGISTER=true ;;
    -h|--help)
      echo "Penggunaan: $0 [--build] [--skip-seed-check] [--force-register]"
      exit 0
      ;;
    *)
      echo "[Error] Argumen tidak dikenal: $arg" >&2
      exit 1
      ;;
  esac
done

read_env_var() {
  local key="$1"
  grep -E "^[[:space:]]*${key}=" .env | tail -n 1 | cut -d= -f2- | tr -d '"' | tr -d "'" | xargs || true
}

if [ ! -f .env ]; then
  echo "[Error] File .env tidak ditemukan. Jalankan: cp .env.production.example .env" >&2
  exit 1
fi

if grep -q '<GANTI_' .env; then
  echo "[Error] Masih ada placeholder <GANTI_...> di .env. Isi DATABASE_URL & PIPELINE_SYNC_TOKEN terlebih dahulu." >&2
  exit 1
fi

DATABASE_URL_VAL="$(read_env_var DATABASE_URL)"
if [ -z "$DATABASE_URL_VAL" ]; then
  echo "[Error] DATABASE_URL di .env masih kosong. Proyek ini memakai Cloud PostgreSQL (mis. TiDB Cloud PG dengan ?sslmode=require)." >&2
  exit 1
fi

if [ "$SKIP_SEED_CHECK" = false ]; then
  if ! docker volume inspect xauusd-news-sentiment_sentiment-data >/dev/null 2>&1; then
    echo "[Error] Volume 'xauusd-news-sentiment_sentiment-data' belum ada." >&2
    echo "Seed data historis dulu sebelum deploy pertama (lihat docs/deployment.md §5):" >&2
    echo "  docker volume create xauusd-news-sentiment_sentiment-data" >&2
    echo "  docker run --rm -v xauusd-news-sentiment_sentiment-data:/dst -v \"\$PWD/services/sentiment-analysis/data\":/src:ro alpine:3.20 sh -c 'cp -a /src/. /dst/ && chown -R 10001:10001 /dst'" >&2
    exit 1
  fi
fi

SERVER_PROXY_NETWORK="$(read_env_var SERVER_PROXY_NETWORK)"
APP_BIND_HOST="$(read_env_var APP_BIND_HOST)"
APP_HTTP_PORT="$(read_env_var APP_HTTP_PORT)"
APP_BIND_HOST="${APP_BIND_HOST:-127.0.0.1}"
APP_HTTP_PORT="${APP_HTTP_PORT:-8080}"

COMPOSE_ARGS=(-f compose.yaml)
if [ -n "$SERVER_PROXY_NETWORK" ]; then
  if ! docker network inspect "$SERVER_PROXY_NETWORK" >/dev/null 2>&1; then
    echo "[Error] Docker network eksternal '${SERVER_PROXY_NETWORK}' tidak ditemukan." >&2
    echo "Daftar network Docker yang tersedia saat ini:" >&2
    docker network ls --format '  - {{.Name}} ({{.Driver}})' >&2 || true
    exit 1
  fi
  COMPOSE_ARGS+=(-f compose.server-network.yaml)
  echo "[Deploy] Mode gateway: external Docker network '${SERVER_PROXY_NETWORK}' (alias: xauusd-gateway:80, zero host ports)."
else
  echo "[Deploy] Mode gateway: host loopback '${APP_BIND_HOST}:${APP_HTTP_PORT}' -> nginx:80."
fi

if [ "$DO_BUILD" = true ]; then
  echo "[Deploy] Building production images..."
  docker compose "${COMPOSE_ARGS[@]}" build
else
  echo "[Deploy] Pulling production images..."
  docker compose "${COMPOSE_ARGS[@]}" pull
fi

echo "[Deploy] Step 1/3: Deploy models ke MLflow Registry..."
if [ "$FORCE_REGISTER" = true ]; then
  "$ROOT_DIR/scripts/deploy-models-mlflow.sh" --force
else
  "$ROOT_DIR/scripts/deploy-models-mlflow.sh"
fi

echo "[Deploy] Step 2/3: Start full production stack (migrate -> sentiment -> api/worker -> web -> nginx)..."
docker compose "${COMPOSE_ARGS[@]}" up -d

echo "[Deploy] Step 3/3: Verifikasi health layanan (internal container nginx -> api + web)..."
for attempt in $(seq 1 24); do
  if docker compose "${COMPOSE_ARGS[@]}" exec -T nginx wget -qO- http://127.0.0.1:80/api/v1/system/health >/dev/null 2>&1 \
    && docker compose "${COMPOSE_ARGS[@]}" exec -T nginx wget -q --spider http://127.0.0.1:80/ >/dev/null 2>&1; then
    echo "[Deploy] Health check gateway OK (nginx -> api + web)."
    break
  fi
  if [ "$attempt" -eq 24 ]; then
    echo "[Warn] Endpoint gateway belum merespons dalam 120 detik; cek log dengan 'docker compose ${COMPOSE_ARGS[*]} logs -f'." >&2
  fi
  sleep 5
done

echo "[Deploy] Status model MLflow di container sentiment:"
docker compose "${COMPOSE_ARGS[@]}" exec -T sentiment \
  python -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8000/models/status', timeout=5).read().decode())" || true

docker compose "${COMPOSE_ARGS[@]}" ps
