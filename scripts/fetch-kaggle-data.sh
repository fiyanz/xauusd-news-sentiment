#!/usr/bin/env bash
# =============================================================================
# fetch-kaggle-data.sh — Unduh dataset PUBLIK Kaggle tanpa API key lalu petakan
# ke struktur services/sentiment-analysis/data/{raw,processed}.
#
#   ./scripts/fetch-kaggle-data.sh [--dest DIR] [--cache-zip FILE] [--force]
#                                  [--version N] [--require-all]
#
# --dest         Tujuan ekstraksi (default: services/sentiment-analysis/data)
# --cache-zip    Lokasi zip yang di-cache (dipakai GitHub Actions cache)
# --force        Unduh ulang walau zip cache sudah ada
# --version N    Pin versi dataset Kaggle (reproducible CI). Default: terbaru
#                (atau env KAGGLE_DATASET_VERSION)
# --require-all  Gagal bila artefak Desember 2026 (kalender, makro bulanan,
#                upcoming_event_forecasts) tidak ada di snapshot
# =============================================================================
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATASET_URL="https://www.kaggle.com/api/v1/datasets/download/kyoushin/xauusd-news-sentiment-data"
DEST="$ROOT_DIR/services/sentiment-analysis/data"
CACHE_ZIP=""
FORCE=false
VERSION="${KAGGLE_DATASET_VERSION:-}"
REQUIRE_ALL=false

while [ $# -gt 0 ]; do
  case "$1" in
    --dest) DEST="$2"; shift 2 ;;
    --cache-zip) CACHE_ZIP="$2"; shift 2 ;;
    --force) FORCE=true; shift ;;
    --version) VERSION="$2"; shift 2 ;;
    --require-all) REQUIRE_ALL=true; shift ;;
    -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
    *) echo "[Error] Argumen tidak dikenal: $1" >&2; exit 1 ;;
  esac
done

[ -n "$VERSION" ] && DATASET_URL="${DATASET_URL}?datasetVersionNumber=${VERSION}"
TMP_DIR="$(mktemp -d /tmp/kaggle-fetch.XXXXXX)"
trap 'rm -rf "$TMP_DIR"' EXIT
ZIP_PATH="${CACHE_ZIP:-$TMP_DIR/dataset.zip}"
mkdir -p "$(dirname "$ZIP_PATH")" "$DEST"

if [ "$FORCE" = true ] || [ ! -s "$ZIP_PATH" ]; then
  echo "[Kaggle Fetch] Mengunduh dataset publik (tanpa API key)..."
  curl -fsSL --retry 3 --retry-delay 5 "$DATASET_URL" -o "$TMP_DIR/download.zip"
  python3 -c 'import sys, zipfile; sys.exit(0 if zipfile.is_zipfile(sys.argv[1]) else 1)' "$TMP_DIR/download.zip"
  mv "$TMP_DIR/download.zip" "$ZIP_PATH"
else
  echo "[Kaggle Fetch] Memakai zip cache: $ZIP_PATH"
fi

python3 - "$ZIP_PATH" "$DEST" "$REQUIRE_ALL" <<'PY'
import io
import shutil
import sys
import zipfile
from pathlib import Path

zip_path, dest = Path(sys.argv[1]), Path(sys.argv[2])
require_all = sys.argv[3] == "true"
dest.mkdir(parents=True, exist_ok=True)

# Layout lama (flat): folder/berkas top-level -> sub-folder raw/ atau processed/.
LEGACY_RAW = {
    "price": "raw/price",
    "macro": "raw/macro",
    "calendar": "raw/calendar",
}
LEGACY_RAW_FILES = {
    "news_sentiment_feed.json": "raw/news",
    "hf_gold_news.parquet": "raw/news",
    "loughran_mcdonald.csv": "raw/news",
}


def target_for(name: str) -> Path | None:
    parts = Path(name).parts
    if not parts or name.endswith("/") or name == "dataset-metadata.json":
        return None
    head = parts[0]
    if head in ("raw", "processed"):
        return dest / Path(*parts)
    if head in LEGACY_RAW:
        return dest / LEGACY_RAW[head] / Path(*parts[1:])
    if len(parts) == 1 and head in LEGACY_RAW_FILES:
        return dest / LEGACY_RAW_FILES[head] / head
    return None


def extract(zf: zipfile.ZipFile, prefix: str = "") -> None:
    for info in zf.infolist():
        if info.is_dir():
            continue
        name = info.filename
        # Zip bersarang (raw.zip / processed.zip dari `kaggle -r zip`).
        if name in ("raw.zip", "processed.zip"):
            nested_root = name[: -len(".zip")]
            with zipfile.ZipFile(io.BytesIO(zf.read(info))) as nested:
                for ninfo in nested.infolist():
                    if ninfo.is_dir():
                        continue
                    out = dest / nested_root / ninfo.filename
                    out.parent.mkdir(parents=True, exist_ok=True)
                    with nested.open(ninfo) as src, open(out, "wb") as dst:
                        shutil.copyfileobj(src, dst)
            continue
        out = target_for(name)
        if out is None:
            continue
        out.parent.mkdir(parents=True, exist_ok=True)
        with zf.open(info) as src, open(out, "wb") as dst:
            shutil.copyfileobj(src, dst)


with zipfile.ZipFile(zip_path) as zf:
    extract(zf)

required = [
    "raw/price/xauusd_h1_complete.csv",
    "raw/macro/macro_context.csv",
    "processed/bucketed_features.parquet",
    "processed/news_corpus.jsonl",
]
missing = [p for p in required if not (dest / p).is_file()]
if missing:
    print("[Error] File wajib tidak ditemukan setelah ekstraksi: " + ", ".join(missing), file=sys.stderr)
    sys.exit(1)

# Artefak Desember 2026: hanya peringatan bila snapshot Kaggle masih lama.
optional = [
    "raw/calendar/economic_calendar_enriched.csv",
    "raw/macro/macro_monthly_indicators.csv",
    "processed/upcoming_event_forecasts.json",
]
absent = [p for p in optional if not (dest / p).is_file()]
if absent:
    print("[Warn] Snapshot Kaggle belum memuat: " + ", ".join(absent), file=sys.stderr)
    if require_all:
        sys.exit(1)
print(f"[Kaggle Fetch] Ekstraksi selesai -> {dest}")
PY
