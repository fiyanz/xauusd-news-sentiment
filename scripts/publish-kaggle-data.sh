#!/usr/bin/env bash
# =============================================================================
# publish-kaggle-data.sh — Stage dataset terbaru + metadata English lalu upload
# versi baru ke Kaggle (`kyoushin/xauusd-news-sentiment-data`).
#
# Penggunaan:
#   ./scripts/publish-kaggle-data.sh "Pesan rilis opsional"
# =============================================================================
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA_DIR="$ROOT_DIR/services/sentiment-analysis/data"
META_FILE="$ROOT_DIR/infra/kaggle/dataset-metadata.json"
VERSION_NOTES="${1:-Update Dec 2026 XAUUSD dataset, enriched macro/calendar, and English metadata}"

if [ ! -f "$META_FILE" ]; then
  echo "[Error] Metadata tidak ditemukan: $META_FILE" >&2
  exit 1
fi

STAGE_DIR="$(mktemp -d /tmp/kaggle-publish.XXXXXX)"
cleanup() {
  rm -rf "$STAGE_DIR"
}
trap cleanup EXIT

copy_required() {
  local rel="$1"
  local src="$DATA_DIR/$rel"
  local dst="$STAGE_DIR/$rel"
  if [ ! -f "$src" ]; then
    echo "[Error] File wajib dataset tidak ada: $src" >&2
    exit 1
  fi
  mkdir -p "$(dirname "$dst")"
  cp -a "$src" "$dst"
}

copy_optional() {
  local rel="$1"
  local src="$DATA_DIR/$rel"
  local dst="$STAGE_DIR/$rel"
  if [ -f "$src" ]; then
    mkdir -p "$(dirname "$dst")"
    cp -a "$src" "$dst"
  fi
}

cp "$META_FILE" "$STAGE_DIR/dataset-metadata.json"

# Raw datasets
copy_required "raw/price/xauusd_h1_complete.csv"
copy_required "raw/price/xauusd_m15.csv"
copy_required "raw/price/xauusd_m5.csv"
copy_required "raw/calendar/economic_calendar_enriched.csv"
copy_required "raw/macro/macro_context.csv"
copy_required "raw/macro/macro_monthly_indicators.csv"
copy_required "raw/news/news_sentiment_feed.json"
copy_optional "raw/news/hf_gold_news.parquet"
copy_optional "raw/news/loughran_mcdonald.csv"

# Processed datasets & audit archive
copy_required "processed/bucketed_features.parquet"
copy_required "processed/dataset_article.parquet"
copy_required "processed/dataset_hourly.parquet"
copy_required "processed/features.parquet"
copy_required "processed/news_corpus.jsonl"
copy_required "processed/upcoming_event_forecasts.json"
copy_required "processed/provenance.json"
copy_optional "processed/event_forecast_scoreboard.json"
copy_optional "processed/latest_prediction.json"
copy_optional "processed/topic_weights.json"
copy_optional "processed/phase_dataset.parquet"
copy_optional "processed/realtime_status.json"
copy_optional "processed/forecast_archive/macro_pred_vs_actual.csv"
copy_optional "processed/forecast_archive/macro_pred_vs_actual.jsonl"
copy_optional "processed/forecast_archive/xau_pred_vs_actual.csv"
copy_optional "processed/forecast_archive/xau_pred_vs_actual.jsonl"
copy_optional "processed/forecast_archive/live_forecast_snapshots.jsonl"

echo "[Kaggle Publish] Staging siap ($(du -sh "$STAGE_DIR" | cut -f1)). Mengunggah versi baru ke Kaggle..."
uvx --with six kaggle datasets version \
  -p "$STAGE_DIR" \
  -m "$VERSION_NOTES" \
  -t \
  -r zip

echo "[Kaggle Publish] Memperbarui metadata (title, subtitle, description English)..."
uvx --with six kaggle datasets metadata -p "$STAGE_DIR" --update kyoushin/xauusd-news-sentiment-data

echo "[Kaggle Publish] Selesai! Tunggu 10-30 detik bila Kaggle masih memproses indeks versi baru."
