"""Eksperimen lanjutan: klasifikasi 3 kelas HANYA pada bucket yang punya berita.

Motivasi: scan horizon (experiment_horizon_scan.json) menunjukkan IC sentimen
terkuat di horizon 4-24 jam, tapi eksperimen di SEMUA bucket gagal karena 89%
baris train tanpa berita (fitur sentimen kosong -> full vs no-sentiment tidak
bisa dibedakan). Model "berbicara" hanya saat ada berita — seperti rating
Forex Factory yang kosong saat tidak ada news.

Protocol: sama dengan experiment_3class.py (anti look-ahead, walk-forward CV,
champion by CV, paired bootstrap full vs tanpa-sentimen).
Target: ret_4h dan ret_24h. k = 0.5 dan 1.0.
Peringatan: test set kecil (n=125) -> p-value kasar, hasil eksploratif.
"""

import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd
import yaml
from lightgbm import LGBMClassifier
from sklearn.base import clone
from sklearn.ensemble import RandomForestClassifier
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import (
    accuracy_score,
    balanced_accuracy_score,
    classification_report,
    confusion_matrix,
    f1_score,
)
from sklearn.model_selection import TimeSeriesSplit
from xgboost import XGBClassifier

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from src.features.reduce import FeatureReducer  # noqa: E402

FEATURES = "data/processed/bucketed_features.parquet"
OUT = "reports/experiment_3class_news_buckets.json"
LABEL_NAMES = {0: "negatif", 1: "netral", 2: "positif"}

SENTIMENT_BASE = {
    "sentiment_score",
    "sentiment_min",
    "sentiment_max",
    "overall_sentiment_score",
    "article_count",
    "sentiment_x_surprise_pos",
    "sentiment_x_surprise_neg",
}
SENTIMENT_BLOCKS = ("interaction", "tfidf", "embedding")


def make_label(ret: pd.Series, vol: pd.Series, k: float) -> pd.Series:
    thr = k * vol
    y = pd.Series(1, index=ret.index, dtype=int)
    y[ret > thr] = 2
    y[ret < -thr] = 0
    return y


def get_models(seed: int) -> dict:
    return {
        "LogisticRegression": LogisticRegression(max_iter=5000, class_weight="balanced", random_state=seed),
        "LightGBM": LGBMClassifier(
            n_estimators=150, learning_rate=0.05, num_leaves=15, min_child_samples=10,
            subsample=0.8, subsample_freq=1, colsample_bytree=0.8,
            class_weight="balanced", random_state=seed, verbose=-1, n_jobs=-1,
        ),
        "XGBoost": XGBClassifier(
            n_estimators=150, max_depth=3, learning_rate=0.05, subsample=0.8,
            colsample_bytree=0.8, class_weight="balanced", random_state=seed,
            eval_metric="mlogloss", verbosity=0, n_jobs=-1,
        ),
        "RandomForest": RandomForestClassifier(
            n_estimators=150, max_depth=6, min_samples_leaf=10,
            class_weight="balanced", random_state=seed, n_jobs=-1,
        ),
    }


def sentiment_mask(reducer: FeatureReducer) -> tuple[list, set]:
    sent_cols = (
        [c for c in reducer.base_cols if c in SENTIMENT_BASE]
        + sum((reducer.block_columns(b) for b in SENTIMENT_BLOCKS), [])
    )
    keep = [i for i, c in enumerate(reducer.feature_cols) if c not in set(sent_cols)]
    return keep, set(sent_cols)


def run_target(df, tv, te, target: str, k: float, seed: int) -> dict:
    tv = tv.copy()
    tv["y"] = make_label(tv[target], tv["vol_pre"], k).values
    te = te.copy()
    te["y"] = make_label(te[target], te["vol_pre"], k).values

    models = get_models(seed)
    tscv = TimeSeriesSplit(n_splits=5)
    cv = {name: {"bal_acc": [], "macro_f1": []} for name in models}
    cv_base = {name: {"bal_acc": [], "macro_f1": []} for name in models}

    dist_tv = np.bincount(tv["y"], minlength=3)
    print(f"\n--- {target} k={k} | label train+val (neg/netral/pos): {dist_tv.tolist()} "
          f"| test: {np.bincount(te['y'], minlength=3).tolist()} ---")

    for fold, (tr_idx, va_idx) in enumerate(tscv.split(tv)):
        reducer = FeatureReducer().fit(tv.iloc[tr_idx])
        X_tr = reducer.transform(tv.iloc[tr_idx]).to_numpy(dtype=float)
        X_va = reducer.transform(tv.iloc[va_idx]).to_numpy(dtype=float)
        keep, _ = sentiment_mask(reducer)
        y_tr = tv["y"].values[tr_idx]
        y_va = tv["y"].values[va_idx]
        for name, est in models.items():
            m = clone(est).fit(X_tr, y_tr)
            cv[name]["bal_acc"].append(balanced_accuracy_score(y_va, m.predict(X_va)))
            cv[name]["macro_f1"].append(f1_score(y_va, m.predict(X_va), average="macro", zero_division=0))
            mb = clone(est).fit(X_tr[:, keep], y_tr)
            pb = mb.predict(X_va[:, keep])
            cv_base[name]["bal_acc"].append(balanced_accuracy_score(y_va, pb))
            cv_base[name]["macro_f1"].append(f1_score(y_va, pb, average="macro", zero_division=0))

    cv_summary = {
        name: {
            "full_bal_acc": round(float(np.mean(cv[name]["bal_acc"])), 4),
            "full_macro_f1": round(float(np.mean(cv[name]["macro_f1"])), 4),
            "baseline_bal_acc": round(float(np.mean(cv_base[name]["bal_acc"])), 4),
            "baseline_macro_f1": round(float(np.mean(cv_base[name]["macro_f1"])), 4),
        }
        for name in models
    }
    champion = max(cv_summary, key=lambda n: (cv_summary[n]["full_macro_f1"], cv_summary[n]["full_bal_acc"]))

    # Final fit di train+val, evaluasi di test.
    reducer = FeatureReducer().fit(tv)
    X_tr = reducer.transform(tv).to_numpy(dtype=float)
    X_te = reducer.transform(te).to_numpy(dtype=float)
    keep, _ = sentiment_mask(reducer)
    y_te = te["y"].values
    maj = int(np.bincount(y_te, minlength=3).argmax())
    acc_base = float(accuracy_score(y_te, np.full_like(y_te, maj)))
    bal_acc_base = float(balanced_accuracy_score(y_te, np.full_like(y_te, maj)))

    final = {}
    for name, est in models.items():
        m_full = clone(est).fit(X_tr, tv["y"].values)
        m_base = clone(est).fit(X_tr[:, keep], tv["y"].values)
        p_full = m_full.predict(X_te)
        p_base = m_base.predict(X_te[:, keep])
        full = {
            "accuracy": round(float(accuracy_score(y_te, p_full)), 4),
            "balanced_accuracy": round(float(balanced_accuracy_score(y_te, p_full)), 4),
            "macro_f1": round(float(f1_score(y_te, p_full, average="macro", zero_division=0)), 4),
            "confusion": confusion_matrix(y_te, p_full, labels=[0, 1, 2]).tolist(),
            "report": classification_report(
                y_te, p_full, labels=[0, 1, 2],
                target_names=[LABEL_NAMES[i] for i in range(3)], zero_division=0, output_dict=True,
            ),
        }
        rng = np.random.default_rng(seed)
        n = len(y_te)
        diffs = [
            float(accuracy_score(y_te[i], p_full[i]) - accuracy_score(y_te[i], p_base[i]))
            for i in [rng.integers(0, n, n) for _ in range(1000)]
        ]
        final[name] = {
            "full": full,
            "baseline_nosent": {
                "accuracy": round(float(accuracy_score(y_te, p_base)), 4),
                "balanced_accuracy": round(float(balanced_accuracy_score(y_te, p_base)), 4),
                "macro_f1": round(float(f1_score(y_te, p_base, average="macro", zero_division=0)), 4),
                "confusion": confusion_matrix(y_te, p_base, labels=[0, 1, 2]).tolist(),
            },
            "paired_bootstrap_acc_delta_vs_nosent": {
                "delta_mean": round(float(np.mean(diffs)), 4),
                "p_full_wins": round(float(np.mean(np.asarray(diffs) > 0)), 4),
                "n_boot": 1000,
            },
        }

    print(f"  CV: " + " | ".join(
        f"{n}: full f1={s['full_macro_f1']:.3f}/ba={s['full_bal_acc']:.3f} "
        f"vs nosent f1={s['baseline_macro_f1']:.3f}/ba={s['baseline_bal_acc']:.3f}"
        for n, s in cv_summary.items()
    ))
    print(f"  TEST (n={len(y_te)}, majority={LABEL_NAMES[maj]} acc={acc_base:.3f}):")
    for name, f in final.items():
        d = f["paired_bootstrap_acc_delta_vs_nosent"]
        print(
            f"    {name:20s} acc={f['full']['accuracy']:.3f} ba={f['full']['balanced_accuracy']:.3f} "
            f"f1={f['full']['macro_f1']:.3f} | nosent acc={f['baseline_nosent']['accuracy']:.3f} "
            f"| Dacc={d['delta_mean']:+.4f} (p win={d['p_full_wins']})"
        )

    return {
        "k": k,
        "target": target,
        "n_train_val": int(len(tv)),
        "n_test": int(len(te)),
        "label_distribution": {
            "train_val": {LABEL_NAMES[i]: int(n) for i, n in enumerate(dist_tv)},
            "test": {LABEL_NAMES[i]: int(n) for i, n in enumerate(np.bincount(y_te, minlength=3))},
        },
        "cv_summary": cv_summary,
        "champion_by_cv_macro_f1": champion,
        "test_majority": {"class": LABEL_NAMES[maj], "accuracy": round(acc_base, 4),
                          "balanced_accuracy": round(bal_acc_base, 4)},
        "final": final,
    }


def main():
    cfg = yaml.safe_load(open("config.yaml"))
    seed = cfg.get("project", {}).get("seed", 42)
    df = pd.read_parquet(FEATURES)
    df = df[df["split"].isin(["train", "val", "test"])].copy()
    df = df[df["article_count"] > 0].sort_values("time_bucket").reset_index(drop=True)
    tv = df[df["split"].isin(["train", "val"])].reset_index(drop=True)
    te = df[df["split"] == "test"].reset_index(drop=True)

    out = {
        "seed": seed,
        "subset": "bucket 4H dengan berita (article_count > 0) saja",
        "caveat": "test set kecil (n~125); hasil eksploratif, bukan klaim final",
        "per_target_k": {},
    }
    for target in ("ret_4h", "ret_24h"):
        for k in (0.5, 1.0):
            out["per_target_k"][f"{target}_k{k}"] = run_target(df, tv, te, target, k, seed)

    Path(OUT).write_text(json.dumps(out, indent=2, default=str))
    print(f"\n[Experiment3ClassNewsBuckets] disimpan ke {OUT}")


if __name__ == "__main__":
    main()
