"""MLflow Experiment Tracking, Model Registry, and Runtime Loader.

Menghubungkan model terlatih lokal (Stage 1 `dl_macro_forecaster.pt`, Stage 2
`dl_xau_response.pt`, dan 4H/News `champion_fair_model.joblib`) dengan MLflow
Model Registry (`@production` alias by default) agar model selalu di-deploy
ke MLflow terlebih dahulu lalu di-pull saat startup/reload service.
"""

from __future__ import annotations

import argparse
import hashlib
import inspect
import json
import math
import os
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import mlflow
from mlflow.tracking import MlflowClient

DEFAULT_EXPERIMENT_NAME = "xauusd-market-intelligence"
DEFAULT_MODEL_ALIAS = "production"
DEFAULT_CACHE_DIR = "models/.mlflow_cache"
SERVICE_DIR = Path(__file__).resolve().parents[2]

MODEL_SPECS: dict[str, dict[str, Any]] = {
    "macro_forecaster": {
        "registered_name": "xauusd-macro-forecaster",
        "primary": "models/dl_macro_forecaster.pt",
        "extra": {},
        "eval_json": "reports/event_forecast_eval.json",
        "description": "Stage 1 PyTorch LSTM/GRU/Transformer pre-event macro quantile & FOMC classifier.",
    },
    "event_response": {
        "registered_name": "xauusd-event-response",
        "primary": "models/dl_xau_response.pt",
        "extra": {},
        "eval_json": "reports/event_forecast_eval.json",
        "description": "Stage 2 Hybrid PyTorch + LightGBM Range XAU/USD event impact forecaster.",
    },
    "news_champion": {
        "registered_name": "xauusd-news-champion",
        "primary": "models/champion_fair_model.joblib",
        "extra": {
            "emb_reducer": "models/embeddings/bucket_reducer.joblib",
            "tfidf": "models/embeddings/tfidf_vectorizer.joblib",
        },
        "eval_json": "reports/significance.json",
        "description": "4H & fast news sentiment impact champion bundle with PCA/TF-IDF transformers.",
    },
}

_registry_lock = threading.RLock()
_registry_state: dict[str, Any] = {
    "enabled": False,
    "tracking_uri": "",
    "alias": DEFAULT_MODEL_ALIAS,
    "last_sync_utc": None,
    "last_error": None,
    "models": {},
}


def _now_utc_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _is_truthy(val: str | None) -> bool:
    return (val or "").strip().lower() in ("1", "true", "yes", "on")


def _sanitize_empty_s3_env() -> None:
    """Hapus placeholder kosong (mis. dari .env) agar boto3 tidak menganggapnya endpoint/credential."""
    for env_key in (
        "MLFLOW_S3_ENDPOINT_URL",
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_SESSION_TOKEN",
        "AWS_DEFAULT_REGION",
    ):
        val = os.environ.get(env_key)
        if val is not None and not val.strip():
            os.environ.pop(env_key, None)


def redact_uri(uri: str) -> str:
    """Hilangkan username/password dari URI agar aman untuk log dan API status."""
    raw = (uri or "").strip()
    if not raw or "://" not in raw:
        return raw
    try:
        parts = urlsplit(raw)
        if not parts.username and not parts.password:
            return raw
        host = parts.hostname or ""
        if ":" in host and not host.startswith("["):
            host = f"[{host}]"
        netloc = f"{host}:{parts.port}" if parts.port else host
        return urlunsplit((parts.scheme, netloc, parts.path, parts.query, parts.fragment))
    except ValueError:
        return raw


def get_tracking_uri(tracking_uri: str | None = None) -> str:
    """Ambil MLFLOW_TRACKING_URI; nonaktif saat pytest kecuali diminta eksplisit."""
    if tracking_uri is not None:
        return tracking_uri.strip()
    if os.environ.get("PYTEST_CURRENT_TEST") and not _is_truthy(
        os.environ.get("ENABLE_MLFLOW_IN_TESTS")
    ):
        return ""
    return (os.environ.get("MLFLOW_TRACKING_URI") or "").strip()


def get_model_alias(alias: str | None = None) -> str:
    raw = alias if alias is not None else os.environ.get("MLFLOW_MODEL_ALIAS", DEFAULT_MODEL_ALIAS)
    cleaned = (raw or DEFAULT_MODEL_ALIAS).strip().lstrip("@")
    return cleaned or DEFAULT_MODEL_ALIAS


def get_experiment_name(experiment_name: str | None = None) -> str:
    raw = (
        experiment_name
        if experiment_name is not None
        else os.environ.get("MLFLOW_EXPERIMENT_NAME", DEFAULT_EXPERIMENT_NAME)
    )
    return (raw or DEFAULT_EXPERIMENT_NAME).strip() or DEFAULT_EXPERIMENT_NAME


class CheckpointArtifactModel(mlflow.pyfunc.PythonModel):
    """Wrapper MLflow PyFunc untuk bundle checkpoint PyTorch / joblib terversi."""

    def __init__(self, model_key: str, artifact_keys: list[str]) -> None:
        self.model_key = model_key
        self.artifact_keys = artifact_keys
        self._artifacts: dict[str, str] = {}

    def load_context(self, context: mlflow.pyfunc.PythonModelContext) -> None:
        self._artifacts = dict(getattr(context, "artifacts", {}) or {})

    def predict(self, context: mlflow.pyfunc.PythonModelContext, model_input):
        artifacts = dict(getattr(context, "artifacts", {}) or self._artifacts)
        n = len(model_input) if hasattr(model_input, "__len__") else 1
        meta = {"model_key": self.model_key, "artifacts": sorted(artifacts.keys())}
        return [meta for _ in range(max(1, n))]


def _resolve_base_dir(base_dir: str | Path | None) -> Path:
    if base_dir is not None:
        return Path(base_dir).resolve()
    return SERVICE_DIR


def _compute_bundle_sha256(files: dict[str, Path]) -> str:
    hasher = hashlib.sha256()
    for name in sorted(files):
        p = files[name]
        hasher.update(name.encode("utf-8"))
        hasher.update(b":")
        with open(p, "rb") as fh:
            while chunk := fh.read(1024 * 1024):
                hasher.update(chunk)
        hasher.update(b"\n")
    return hasher.hexdigest()


def _safe_float(val: Any) -> float | None:
    if isinstance(val, bool):
        return None
    try:
        f = float(val)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _extract_eval_metrics_and_params(
    model_key: str,
    eval_path: Path,
) -> tuple[dict[str, float], dict[str, Any]]:
    if not eval_path.exists():
        return {}, {}
    try:
        data = json.loads(eval_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}, {}
    if not isinstance(data, dict):
        return {}, {}

    metrics: dict[str, float] = {}
    params: dict[str, Any] = {}

    if model_key == "macro_forecaster":
        params["model_engine"] = str(data.get("model_engine") or "pytorch_deep_learning")
        params["evaluation_method"] = str(data.get("evaluation_method") or "expanding_window_walk_forward_cv")
        events = data.get("events") or {}
        for code, ev in events.items():
            if not isinstance(ev, dict):
                continue
            params[f"{code}_selected_model"] = str(ev.get("selected_model") or "")
            for field in (
                "mae_model",
                "mae_skill_pct",
                "direction_hit_rate_pct",
                "interval_80_coverage_pct",
                "brier_score",
                "n_oos",
            ):
                val = _safe_float(ev.get(field))
                if val is not None:
                    metrics[f"{code}_{field}"] = val
    elif model_key == "event_response":
        xau = data.get("xau_response_model") or {}
        params["model_engine"] = str(data.get("model_engine") or "pytorch_deep_learning")
        if xau.get("selected_model"):
            params["selected_model"] = str(xau["selected_model"])
        for field in (
            "pips_mae",
            "interval_80_coverage_pct",
            "range_skill_pct",
            "range_rank_ic",
            "direction_hit_rate_pct",
            "n_oos",
        ):
            val = _safe_float(xau.get(field))
            if val is not None:
                metrics[field] = val
    elif model_key == "news_champion":
        params["champion_name"] = str(data.get("champion_name") or "unknown")
        params["selection_method"] = str(data.get("selection_method") or "cv_mean_rank_ic")
        for field in (
            "rank_ic",
            "hit_ratio_sig",
            "test_samples",
            "baseline_rank_ic",
            "delta_rank_ic",
        ):
            val = _safe_float(data.get(field))
            if val is not None:
                metrics[field] = val

    return metrics, {k: v for k, v in params.items() if v != ""}


def _get_existing_version_by_alias(
    client: MlflowClient,
    registered_name: str,
    alias: str,
):
    try:
        return client.get_model_version_by_alias(registered_name, alias)
    except Exception:  # noqa: BLE001 - model atau alias belum ada
        return None


def _log_pyfunc_bundle(
    *,
    python_model: CheckpointArtifactModel,
    artifacts: dict[str, str],
    registered_name: str,
) -> Any:
    kwargs: dict[str, Any] = {
        "python_model": python_model,
        "artifacts": artifacts,
        "registered_model_name": registered_name,
        "pip_requirements": ["torch", "scikit-learn", "joblib", "numpy"],
    }
    sig_params = inspect.signature(mlflow.pyfunc.log_model).parameters
    if "name" in sig_params:
        kwargs["name"] = "model"
    else:
        kwargs["artifact_path"] = "model"
    return mlflow.pyfunc.log_model(**kwargs)


def register_local_models(
    *,
    tracking_uri: str | None = None,
    experiment_name: str | None = None,
    alias: str | None = None,
    promote: bool = True,
    force: bool = False,
    model_keys: tuple[str, ...] | list[str] | None = None,
    base_dir: str | Path | None = None,
) -> dict[str, Any]:
    """Daftarkan artefak model lokal ke MLflow Model Registry secara idempoten."""
    uri = get_tracking_uri(tracking_uri)
    if not uri:
        return {
            "status": "skipped",
            "reason": "MLFLOW_TRACKING_URI kosong atau dinonaktifkan.",
            "models": {},
        }

    root = _resolve_base_dir(base_dir)
    target_alias = get_model_alias(alias)
    exp_name = get_experiment_name(experiment_name)
    keys = list(model_keys) if model_keys is not None else list(MODEL_SPECS.keys())

    _sanitize_empty_s3_env()
    mlflow.set_tracking_uri(uri)
    mlflow.set_registry_uri(uri)
    mlflow.set_experiment(exp_name)
    client = MlflowClient(tracking_uri=uri, registry_uri=uri)

    results: dict[str, Any] = {}
    for key in keys:
        spec = MODEL_SPECS.get(key)
        if spec is None:
            results[key] = {"status": "unknown_model"}
            continue

        registered_name = spec["registered_name"]
        primary_path = root / spec["primary"]
        if not primary_path.exists():
            results[key] = {
                "status": "missing_artifact",
                "registered_name": registered_name,
                "path": str(primary_path),
            }
            continue

        bundle_files: dict[str, Path] = {"primary": primary_path}
        for extra_key, rel_path in (spec.get("extra") or {}).items():
            extra_p = root / rel_path
            if extra_p.exists():
                bundle_files[extra_key] = extra_p

        sha256 = _compute_bundle_sha256(bundle_files)
        existing = _get_existing_version_by_alias(client, registered_name, target_alias)
        if not force and existing is not None:
            existing_sha = (getattr(existing, "tags", {}) or {}).get("artifact_sha256")
            if existing_sha == sha256:
                results[key] = {
                    "status": "unchanged",
                    "registered_name": registered_name,
                    "version": str(existing.version),
                    "alias": target_alias if promote else None,
                    "sha256": sha256,
                }
                continue

        eval_metrics, eval_params = _extract_eval_metrics_and_params(
            key, root / spec["eval_json"]
        )
        artifacts_map = {k: str(v) for k, v in bundle_files.items()}

        with mlflow.start_run(run_name=f"register-{key}") as run:
            mlflow.log_params(
                {
                    "model_key": key,
                    "registered_name": registered_name,
                    **eval_params,
                }
            )
            if eval_metrics:
                mlflow.log_metrics(eval_metrics)
            mlflow.set_tags(
                {
                    "artifact_sha256": sha256,
                    "model_key": key,
                    "registered_at_utc": _now_utc_iso(),
                }
            )
            model_info = _log_pyfunc_bundle(
                python_model=CheckpointArtifactModel(key, sorted(artifacts_map.keys())),
                artifacts=artifacts_map,
                registered_name=registered_name,
            )
            run_id = run.info.run_id

        version = getattr(model_info, "registered_model_version", None)
        if version is None:
            versions = client.search_model_versions(f"name='{registered_name}'")
            matched = [v for v in versions if v.run_id == run_id]
            matched.sort(key=lambda v: int(v.version), reverse=True)
            if matched:
                version = matched[0].version
            elif versions:
                versions.sort(key=lambda v: int(v.version), reverse=True)
                version = versions[0].version

        if version is not None:
            client.set_model_version_tag(registered_name, str(version), "artifact_sha256", sha256)
            client.set_model_version_tag(registered_name, str(version), "model_key", key)
            try:
                client.update_model_version(
                    name=registered_name,
                    version=str(version),
                    description=spec["description"],
                )
            except Exception:  # noqa: BLE001
                pass
            if promote:
                client.set_registered_model_alias(registered_name, target_alias, str(version))

        results[key] = {
            "status": "registered",
            "registered_name": registered_name,
            "version": str(version) if version is not None else None,
            "run_id": run_id,
            "alias": target_alias if promote else None,
            "sha256": sha256,
            "artifacts": sorted(artifacts_map.keys()),
        }

    return {
        "status": "ok",
        "tracking_uri": redact_uri(uri),
        "experiment": exp_name,
        "alias": target_alias,
        "models": results,
    }


def _find_downloaded_file(download_root: Path, filename: str) -> Path | None:
    direct = download_root / filename
    if direct.is_file():
        return direct
    in_artifacts = download_root / "artifacts" / filename
    if in_artifacts.is_file():
        return in_artifacts
    matches = sorted(p for p in download_root.rglob(filename) if p.is_file())
    return matches[0] if matches else None


def sync_production_models_from_mlflow(
    *,
    tracking_uri: str | None = None,
    alias: str | None = None,
    cache_dir: str | Path | None = None,
    required: bool | None = None,
    base_dir: str | Path | None = None,
) -> dict[str, Any]:
    """Tarik artefak model `@production` dari MLflow Registry ke cache lokal runtime."""
    uri = get_tracking_uri(tracking_uri)
    target_alias = get_model_alias(alias)
    is_required = _is_truthy(os.environ.get("MLFLOW_REQUIRED")) if required is None else required
    root = _resolve_base_dir(base_dir)
    cache_root = Path(cache_dir) if cache_dir is not None else (root / DEFAULT_CACHE_DIR)

    if not uri:
        with _registry_lock:
            _registry_state.update(
                {
                    "enabled": False,
                    "tracking_uri": "",
                    "alias": target_alias,
                    "last_sync_utc": _now_utc_iso(),
                    "last_error": None,
                    "models": {
                        k: {
                            "registered_name": s["registered_name"],
                            "source": "local",
                            "version": None,
                            "paths": {},
                        }
                        for k, s in MODEL_SPECS.items()
                    },
                }
            )
            return dict(_registry_state)

    _sanitize_empty_s3_env()
    mlflow.set_tracking_uri(uri)
    mlflow.set_registry_uri(uri)
    client = MlflowClient(tracking_uri=uri, registry_uri=uri)

    synced_models: dict[str, Any] = {}
    errors: list[str] = []

    for key, spec in MODEL_SPECS.items():
        registered_name = spec["registered_name"]
        expected_filenames: dict[str, str] = {"primary": Path(spec["primary"]).name}
        for extra_k, rel_p in (spec.get("extra") or {}).items():
            expected_filenames[extra_k] = Path(rel_p).name

        try:
            mv = client.get_model_version_by_alias(registered_name, target_alias)
            version_str = str(mv.version)
            version_dir = cache_root / key / f"v{version_str}"
            meta_file = version_dir / ".meta.json"
            sha256 = (getattr(mv, "tags", {}) or {}).get("artifact_sha256")

            resolved_paths: dict[str, str] = {}
            cache_hit = False
            if meta_file.is_file():
                try:
                    cached_meta = json.loads(meta_file.read_text(encoding="utf-8"))
                    cached_paths = cached_meta.get("paths") or {}
                    primary_cached = cached_paths.get("primary")
                    if (
                        cached_meta.get("version") == version_str
                        and primary_cached
                        and Path(primary_cached).is_file()
                        and all(Path(p).is_file() for p in cached_paths.values())
                    ):
                        resolved_paths = dict(cached_paths)
                        cache_hit = True
                except (OSError, json.JSONDecodeError):
                    cache_hit = False

            if not cache_hit:
                version_dir.mkdir(parents=True, exist_ok=True)
                downloaded_str = mlflow.artifacts.download_artifacts(
                    artifact_uri=f"models:/{registered_name}@{target_alias}",
                    dst_path=str(version_dir),
                    tracking_uri=uri,
                    registry_uri=uri,
                )
                download_root = Path(downloaded_str)
                for art_key, fname in expected_filenames.items():
                    found = _find_downloaded_file(download_root, fname)
                    if found is None and download_root != version_dir:
                        found = _find_downloaded_file(version_dir, fname)
                    if found is not None:
                        resolved_paths[art_key] = str(found.resolve())

                if "primary" not in resolved_paths:
                    raise FileNotFoundError(
                        f"Artefak utama '{expected_filenames['primary']}' tidak ditemukan di bundle MLflow {registered_name}@{target_alias}."
                    )

                meta_file.write_text(
                    json.dumps(
                        {
                            "registered_name": registered_name,
                            "version": version_str,
                            "run_id": mv.run_id,
                            "alias": target_alias,
                            "sha256": sha256,
                            "paths": resolved_paths,
                            "synced_at_utc": _now_utc_iso(),
                        },
                        indent=2,
                    ),
                    encoding="utf-8",
                )

            synced_models[key] = {
                "registered_name": registered_name,
                "source": "mlflow",
                "version": version_str,
                "run_id": mv.run_id,
                "alias": target_alias,
                "sha256": sha256,
                "cache_hit": cache_hit,
                "paths": resolved_paths,
                "error": None,
            }
        except Exception as exc:  # noqa: BLE001
            err_msg = f"{type(exc).__name__}: {exc}"
            errors.append(f"{registered_name}@{target_alias}: {err_msg}")
            synced_models[key] = {
                "registered_name": registered_name,
                "source": "local_fallback",
                "version": None,
                "alias": target_alias,
                "paths": {},
                "error": err_msg,
            }

    if errors and is_required:
        raise RuntimeError("Gagal memuat model wajib dari MLflow: " + "; ".join(errors))

    with _registry_lock:
        _registry_state.update(
            {
                "enabled": True,
                "tracking_uri": redact_uri(uri),
                "alias": target_alias,
                "last_sync_utc": _now_utc_iso(),
                "last_error": "; ".join(errors) if errors else None,
                "models": synced_models,
            }
        )
        return json.loads(json.dumps(_registry_state))


def resolve_model_artifact_path(
    model_key: str,
    fallback_path: str | Path,
    *,
    artifact_name: str = "primary",
) -> Path:
    """Kembalikan path artefak dari MLflow cache jika aktif dan tersedia, selain itu fallback lokal."""
    with _registry_lock:
        if _registry_state.get("enabled"):
            entry = (_registry_state.get("models") or {}).get(model_key) or {}
            candidate = (entry.get("paths") or {}).get(artifact_name)
            if candidate:
                candidate_p = Path(candidate)
                if candidate_p.is_file():
                    return candidate_p
    return Path(fallback_path)


def get_registry_status() -> dict[str, Any]:
    """Kembalikan snapshot status sinkronisasi MLflow Model Registry untuk /health & /models/status."""
    with _registry_lock:
        return json.loads(json.dumps(_registry_state))


def clear_registry_state_for_tests() -> None:
    """Reset status in-memory MLflow (khusus isolation test)."""
    with _registry_lock:
        _registry_state.update(
            {
                "enabled": False,
                "tracking_uri": "",
                "alias": DEFAULT_MODEL_ALIAS,
                "last_sync_utc": None,
                "last_error": None,
                "models": {},
            }
        )


def _cli() -> int:
    parser = argparse.ArgumentParser(description="XAUUSD MLflow Registry CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    p_reg = sub.add_parser("register", help="Register dan promosikan model lokal ke MLflow.")
    p_reg.add_argument("--tracking-uri", default=None)
    p_reg.add_argument("--experiment-name", default=None)
    p_reg.add_argument("--alias", default=None)
    p_reg.add_argument("--promote", action=argparse.BooleanOptionalAction, default=True)
    p_reg.add_argument("--force", action="store_true", default=False)
    p_reg.add_argument("--models", default=None, help="Daftar model_key dipisah koma.")

    p_pull = sub.add_parser("pull", help="Tarik model produksi dari MLflow ke cache lokal.")
    p_pull.add_argument("--tracking-uri", default=None)
    p_pull.add_argument("--alias", default=None)
    p_pull.add_argument("--required", action="store_true", default=False)

    p_status = sub.add_parser("status", help="Cek model terdaftar di MLflow Model Registry.")
    p_status.add_argument("--tracking-uri", default=None)
    p_status.add_argument("--alias", default=None)

    args = parser.parse_args()
    if args.command == "register":
        keys = [k.strip() for k in args.models.split(",") if k.strip()] if args.models else None
        out = register_local_models(
            tracking_uri=args.tracking_uri,
            experiment_name=args.experiment_name,
            alias=args.alias,
            promote=args.promote,
            force=args.force,
            model_keys=keys,
        )
        print(json.dumps(out, indent=2))
        return 0

    if args.command == "pull":
        out = sync_production_models_from_mlflow(
            tracking_uri=args.tracking_uri,
            alias=args.alias,
            required=args.required,
        )
        print(json.dumps(out, indent=2))
        return 0

    uri = get_tracking_uri(args.tracking_uri)
    alias = get_model_alias(args.alias)
    if not uri:
        print(json.dumps({"enabled": False, "reason": "MLFLOW_TRACKING_URI kosong."}, indent=2))
        return 0
    _sanitize_empty_s3_env()
    mlflow.set_tracking_uri(uri)
    mlflow.set_registry_uri(uri)
    client = MlflowClient(tracking_uri=uri, registry_uri=uri)
    summary: dict[str, Any] = {"enabled": True, "tracking_uri": redact_uri(uri), "alias": alias, "models": {}}
    for key, spec in MODEL_SPECS.items():
        mv = _get_existing_version_by_alias(client, spec["registered_name"], alias)
        summary["models"][key] = {
            "registered_name": spec["registered_name"],
            "alias_version": str(mv.version) if mv is not None else None,
            "run_id": mv.run_id if mv is not None else None,
            "sha256": (getattr(mv, "tags", {}) or {}).get("artifact_sha256") if mv is not None else None,
        }
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(_cli())
