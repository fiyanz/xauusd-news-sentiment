#!/usr/bin/env bash
set -euo pipefail

BACKEND_URI="${MLFLOW_BACKEND_STORE_URI:-sqlite:////mlflow/data/mlflow.db}"
ARTIFACTS_DEST="${MLFLOW_ARTIFACTS_DESTINATION:-/mlflow/artifacts}"

if [ -n "${MLFLOW_WORKERS:-}" ]; then
  WORKERS="$MLFLOW_WORKERS"
elif [[ "$BACKEND_URI" == sqlite:* ]]; then
  WORKERS="1"
else
  WORKERS="2"
fi

mkdir -p /mlflow/data "$ARTIFACTS_DEST"

exec mlflow server \
  --host 0.0.0.0 \
  --port 5000 \
  --backend-store-uri "$BACKEND_URI" \
  --artifacts-destination "$ARTIFACTS_DEST" \
  --serve-artifacts \
  --workers "$WORKERS"
