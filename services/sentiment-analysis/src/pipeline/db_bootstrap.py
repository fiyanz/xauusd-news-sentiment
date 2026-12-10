"""Hydrate local pipeline working files in `data/` directly from Cloud PostgreSQL.

Di server produksi (pull-only tanpa git clone & tanpa download Kaggle), volume
`sentiment-data` dimulai dalam keadaan kosong. Modul ini membaca data historis
yang sudah tersimpan di Cloud PostgreSQL (`price_candles`, `economic_releases`,
`macro_daily_observations`, `macro_monthly_indicators`, `news_articles`) dan
mengekspornya sekali ke disk secara idempoten.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

_SERVICE_DIR = Path(__file__).resolve().parents[2]
if str(_SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(_SERVICE_DIR))

DEFAULT_DATA_DIR = _SERVICE_DIR / "data"


def _file_ready(path: Path) -> bool:
    return path.is_file() and path.stat().st_size > 0


def _write_df_csv_atomic(df: Any, target: Path) -> int:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_suffix(target.suffix + ".tmp")
    df.to_csv(tmp, index=False)
    tmp.replace(target)
    return int(len(df))


def _write_news_artifacts_atomic(
    articles: list[dict[str, Any]],
    corpus_path: Path,
    feed_path: Path,
) -> int:
    corpus_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_corpus = corpus_path.with_suffix(".jsonl.tmp")
    with open(tmp_corpus, "w", encoding="utf-8") as fh:
        for art in articles:
            fh.write(json.dumps(art, ensure_ascii=False) + "\n")
    tmp_corpus.replace(corpus_path)

    if not _file_ready(feed_path):
        feed_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_feed = feed_path.with_suffix(".json.tmp")
        feed_payload = {
            "status": "ok",
            "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S+00:00"),
            "source": "postgres_bootstrap",
            "articles": articles[-200:],
        }
        tmp_feed.write_text(json.dumps(feed_payload, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp_feed.replace(feed_path)

    return len(articles)


def bootstrap_data_from_db(
    *,
    data_dir: Path | str = DEFAULT_DATA_DIR,
    force: bool = False,
) -> dict[str, Any]:
    """Ekspor artefak mentah yang masih kosong dari Cloud PostgreSQL ke `data_dir`."""
    from src.db import (
        is_db_configured,
        load_economic_calendar_df,
        load_macro_daily_df,
        load_macro_monthly_df,
        load_news_articles_records,
        load_price_candles_df,
    )

    dest = Path(data_dir)
    if not is_db_configured():
        return {"status": "skipped", "reason": "db_not_configured", "exported": {}}

    exported: dict[str, int] = {}
    targets = {
        "h1": dest / "raw" / "price" / "xauusd_h1_complete.csv",
        "m15": dest / "raw" / "price" / "xauusd_m15.csv",
        "calendar": dest / "raw" / "calendar" / "economic_calendar_enriched.csv",
        "macro_daily": dest / "raw" / "macro" / "macro_context.csv",
        "macro_monthly": dest / "raw" / "macro" / "macro_monthly_indicators.csv",
        "news_corpus": dest / "processed" / "news_corpus.jsonl",
        "news_feed": dest / "raw" / "news" / "news_sentiment_feed.json",
    }

    if force or not _file_ready(targets["h1"]):
        df_h1 = load_price_candles_df("1h")
        if df_h1 is not None and not df_h1.empty:
            exported["h1"] = _write_df_csv_atomic(df_h1, targets["h1"])

    if force or not _file_ready(targets["m15"]):
        df_m15 = load_price_candles_df("15m")
        if df_m15 is not None and not df_m15.empty:
            exported["m15"] = _write_df_csv_atomic(df_m15, targets["m15"])

    if force or not _file_ready(targets["calendar"]):
        df_cal = load_economic_calendar_df()
        if df_cal is not None and not df_cal.empty:
            exported["calendar"] = _write_df_csv_atomic(df_cal, targets["calendar"])

    if force or not _file_ready(targets["macro_daily"]):
        df_macro = load_macro_daily_df()
        if df_macro is not None and not df_macro.empty:
            exported["macro_daily"] = _write_df_csv_atomic(df_macro, targets["macro_daily"])

    if force or not _file_ready(targets["macro_monthly"]):
        df_monthly = load_macro_monthly_df()
        if df_monthly is not None and not df_monthly.empty:
            exported["macro_monthly"] = _write_df_csv_atomic(df_monthly, targets["macro_monthly"])

    if force or not _file_ready(targets["news_corpus"]):
        articles = load_news_articles_records()
        if articles:
            exported["news_corpus"] = _write_news_artifacts_atomic(
                articles,
                targets["news_corpus"],
                targets["news_feed"],
            )

    if exported:
        print(f"[DBBootstrap] Diekspor dari PostgreSQL ke {dest}: {exported}", flush=True)
    else:
        print(f"[DBBootstrap] Data di {dest} sudah lengkap (tidak perlu ekspor DB).", flush=True)

    return {"status": "ok", "data_dir": str(dest), "exported": exported}


def main() -> int:
    parser = argparse.ArgumentParser(description="Hydrate data/ dari Cloud PostgreSQL.")
    parser.add_argument("--dest", default=str(DEFAULT_DATA_DIR))
    parser.add_argument("--force", action="store_true", default=False)
    args = parser.parse_args()

    result = bootstrap_data_from_db(data_dir=args.dest, force=args.force)
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
