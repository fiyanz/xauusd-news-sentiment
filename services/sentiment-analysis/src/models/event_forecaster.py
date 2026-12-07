"""Facade ramping Pre-Event Macro & XAU/USD Forecaster -> PyTorch Deep Learning engine."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from src.models.dl_event_forecaster import (
    DEFAULT_ARCHIVE_DIR,
    DEFAULT_EVAL_PATH,
    DEFAULT_FORECASTS_PATH,
    DEFAULT_SCOREBOARD_PATH,
    infer_events_from_checkpoints,
    refresh_event_forecasts_from_config,
    refresh_upcoming_event_forecasts,
    train_and_forecast_events_dl,
)


def train_and_forecast_events(
    calendar_path: str | Path = "data/raw/calendar/economic_calendar_enriched.csv",
    macro_path: str | Path = "data/raw/macro/macro_context.csv",
    price_path: str | Path = "data/raw/price/xauusd_h1_complete.csv",
    news_path: str | Path = "data/processed/news_corpus.jsonl",
    forecasts_path: str | Path = DEFAULT_FORECASTS_PATH,
    eval_path: str | Path = DEFAULT_EVAL_PATH,
    scoreboard_path: str | Path = DEFAULT_SCOREBOARD_PATH,
    archive_dir: str | Path = DEFAULT_ARCHIVE_DIR,
    **_unused: Any,
) -> dict[str, Any]:
    """Entrypoint utama training + evaluasi walk-forward PyTorch DL + prediksi event."""
    return train_and_forecast_events_dl(
        calendar_path=calendar_path,
        macro_path=macro_path,
        price_path=price_path,
        news_path=news_path,
        forecasts_path=forecasts_path,
        eval_path=eval_path,
        scoreboard_path=scoreboard_path,
        archive_dir=archive_dir,
    )


__all__ = [
    "DEFAULT_ARCHIVE_DIR",
    "DEFAULT_EVAL_PATH",
    "DEFAULT_FORECASTS_PATH",
    "DEFAULT_SCOREBOARD_PATH",
    "infer_events_from_checkpoints",
    "refresh_event_forecasts_from_config",
    "refresh_upcoming_event_forecasts",
    "train_and_forecast_events",
]
