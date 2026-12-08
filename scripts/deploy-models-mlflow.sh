#!/usr/bin/env bash
# =============================================================================
# deploy-models-mlflow.sh — Deploy/register model produksi ke MLflow Registry
# sebelum stack runtime (`sentiment`, `api`, `worker`, `web`, `nginx`) jalan.
#
# Penggunaan:
#   ./scripts/deploy-models-mlflow.sh          # register + promote @production
#   ./scripts/deploy-models-mlflow.sh --force  # paksa buat versi baru
# =============================================================================
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [ ! -f .env ]; then
  echo "[Error] File .env belum ada. Salin dari .env.production.example lalu isi secret terlebih dahulu." >&2
  exit 1
fi

FORCE_FLAG=""
for arg in "$@"; do
  case "$arg" in
    --force) FORCE_FLAG="--force" ;;
    -h|--help)
      echo "Penggunaan: $0 [--force]"
      exit 0
      ;;
    *)
      echo "[Error] Argumen tidak dikenal: $arg" >&2
      exit 1
      ;;
  esac
done

TRACKING_URI="$(grep -E '^[[:space:]]*MLFLOW_TRACKING_URI=' .env | tail -n 1 | cut -d= -f2- | tr -d '"' | tr -d "'" | xargs || true)"
TRACKING_URI="${TRACKING_URI:-http://mlflow:5000}"

if [[ "$TRACKING_URI" == "http://mlflow"* || "$TRACKING_URI" == "https://mlflow"* ]]; then
  echo "[MLflow Deploy] Memastikan container MLflow server (mlflow) sehat..."
  docker compose -f compose.yaml up -d mlflow --wait
else
  echo "[MLflow Deploy] Memakai server MLflow eksternal: $TRACKING_URI"
fi

echo "[MLflow Deploy] Mendaftarkan & mempromosikan model ke alias @production..."
if [ -n "$FORCE_FLAG" ]; then
  docker compose -f compose.yaml --profile mlflow-deploy run --rm --no-deps mlflow-register \
    python -m src.models.mlflow_registry register --promote --force
else
  docker compose -f compose.yaml --profile mlflow-deploy run --rm --no-deps mlflow-register \
    python -m src.models.mlflow_registry register --promote
fi

echo "[MLflow Deploy] Verifikasi status alias di MLflow Registry:"
docker compose -f compose.yaml --profile mlflow-deploy run --rm --no-deps mlflow-register \
  python -m src.models.mlflow_registry status
