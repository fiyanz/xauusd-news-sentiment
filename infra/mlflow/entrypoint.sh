#!/usr/bin/env bash
set -euo pipefail

BACKEND_URI="${MLFLOW_BACKEND_STORE_URI:-sqlite:////mlflow/data/mlflow.db}"
ARTIFACTS_DEST="${MLFLOW_ARTIFACTS_DESTINATION:-/mlflow/artifacts}"

# Placeholder kosong di .env (mis. MLFLOW_S3_ENDPOINT_URL="") dapat memicu ValueError
# di boto3; bersihkan bila nilainya kosong.
[ -z "${MLFLOW_S3_ENDPOINT_URL:-}" ] && unset MLFLOW_S3_ENDPOINT_URL
[ -z "${AWS_ACCESS_KEY_ID:-}" ] && unset AWS_ACCESS_KEY_ID
[ -z "${AWS_SECRET_ACCESS_KEY:-}" ] && unset AWS_SECRET_ACCESS_KEY
[ -z "${AWS_DEFAULT_REGION:-}" ] && unset AWS_DEFAULT_REGION

# SQLAlchemy 2.x menolak skema `postgres://`; normalisasi ke `postgresql+psycopg2://`.
if [[ "$BACKEND_URI" == postgres://* ]]; then
  BACKEND_URI="postgresql+psycopg2://${BACKEND_URI#postgres://}"
fi

if [ -n "${MLFLOW_WORKERS:-}" ]; then
  WORKERS="$MLFLOW_WORKERS"
elif [[ "$BACKEND_URI" == sqlite:* ]]; then
  WORKERS="1"
else
  WORKERS="2"
fi

if [[ "$BACKEND_URI" == sqlite:* ]]; then
  mkdir -p /mlflow/data
fi
if [[ "$ARTIFACTS_DEST" != *://* ]]; then
  mkdir -p "$ARTIFACTS_DEST"
fi

# Izinkan hostname internal Docker Compose (`mlflow:5000`) pada middleware DNS-rebinding MLflow 3.x.
export MLFLOW_SERVER_ALLOWED_HOSTS="${MLFLOW_SERVER_ALLOWED_HOSTS:-mlflow:5000,mlflow,localhost:*,127.0.0.1:*}"

# Kompatibilitas boto3 >= 1.36 dengan Cloudflare R2 (hindari header checksum CRC32 otomatis).
export AWS_REQUEST_CHECKSUM_CALCULATION="${AWS_REQUEST_CHECKSUM_CALCULATION:-when_required}"
export AWS_RESPONSE_CHECKSUM_VALIDATION="${AWS_RESPONSE_CHECKSUM_VALIDATION:-when_required}"

exec mlflow server \
  --host 0.0.0.0 \
  --port 5000 \
  --backend-store-uri "$BACKEND_URI" \
  --artifacts-destination "$ARTIFACTS_DEST" \
  --serve-artifacts \
  --workers "$WORKERS"
