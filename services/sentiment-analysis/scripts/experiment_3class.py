"""Eksperimen: klasifikasi 3 kelas (negatif/netral/positif) di bucket 4H.

Tujuan: cek apakah sentimen TERTABUR ke label 3 kelas menghasilkan nilai
bertambah dibanding model TANPA sentimen — sebelum diputuskan menggantikan
regresi ret_4h sebagai model utama.

Protokol (sama dengan src.models.train, anti look-ahead):
- Label dari ret_4h vs k * vol_pre (point-in-time, tanpa teks masa depan).
- Split chronological + embargo (kolom ``split`` dari bucketed_features).
- FeatureReducer difit ulang di tiap lipatan CV pada porsi train lipatan.
- Champion dipilih oleh CV, tidak hardcode.
- Baseline jujur: fitur TANPA sentimen (polarity, interaksi sentimen, teks,
  artikel) tapi dengan event + makro + waktu + volatilitas.
- Sensitivitas: k = 0.5 dan k = 1.0.

Non-destruktif: tidak menimpa champion/reports yang ada; hasil ditulis ke
reports/experiment_3class.json.
"""

import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd
import yaml
from lightgbm import LGBMClassifier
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
from sklearn.base import clone
from xgboost import XGBClassifier

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from src.features.reduce import FeatureReducer  # noqa: E402

FEATURES = "data/processed/bucketed_features.parquet"
OUT = "reports/experiment_3class.json"
LABEL_NAMES = {0: "negatif", 1: "netral", 2: "positif"}

# Kolom yang definisikan "sentimen" (polarity + teks + aktivitas berita).
SENTIMENT_BASE = {
    "sentiment_score",
    "sentiment_min",
    "sentiment_max",
    "overall_sentiment_score",
    "article_count",
    "sentiment_x_surprise_pos",
    "sentiment_x_surprise_neg",
}
SENTIMENT_BLOCKS = ("interaction", "tfidf", "embedding")  # cols mulai: sentiment_x_*, tfidf_*, emb_pc*


def make_label(ret: pd.Series, vol: pd.Series, k: float) -> pd.Series:
    thr = k * vol
    y = pd.Series(1, index=ret.index, dtype=int)
    y[ret > thr] = 2
    y[ret < -thr] = 0
    return y


def get_models(seed: int) -> dict:
    return {
        "LogisticRegression": LogisticRegression(
            max_iter=5000, class_weight="balanced", random_state=seed
        ),
        "LightGBM": LGBMClassifier(
            n_estimators=150, learning_rate=0.05, num_leaves=15, min_child_samples=20,
            subsample=0.8, subsample_freq=1, colsample_bytree=0.8,
            class_weight="balanced", random_state=seed, verbose=-1, n_jobs=-1,
        ),
        "XGBoost": XGBClassifier(
            n_estimators=150, max_depth=3, learning_rate=0.05, subsample=0.8,
            colsample_bytree=0.8, class_weight="balanced", random_state=seed,
            eval_metric="mlogloss", verbosity=0, n_jobs=-1,
        ),
        "RandomForest": RandomForestClassifier(
            n_estimators=150, max_depth=6, min_samples_leaf=20,
            class_weight="balanced", random_state=seed, n_jobs=-1,
        ),
    }


def cm_labels(cm: np.ndarray):
    return [LABEL_NAMES[i] for i in range(3)]


def run_k(df, train_val, test, k: float, seed: int) -> dict:
    lab = make_label(train_val["ret_4h"], train_val["vol_pre"], k)
    tv = train_val.copy()
    tv["y"] = lab.values
    te = test.copy()
    te["y"] = make_label(test["ret_4h"], test["vol_pre"], k).values

    models = get_models(seed)
    tscv = TimeSeriesSplit(n_splits=5)
    cv = {name: {"bal_acc": [], "macro_f1": []} for name in models}
    cv_base = {name: {"bal_acc": [], "macro_f1": []} for name in models}

    print(f"\n=== k = {k} | distribusi label (train+val): "
          f"{np.bincount(tv['y'], minlength=3)} ===")
    for fold, (tr_idx, va_idx) in enumerate(tscv.split(tv)):
        reducer = FeatureReducer().fit(tv.iloc[tr_idx])
        X_tr = reducer.transform(tv.iloc[tr_idx]).to_numpy(dtype=float)
        X_va = reducer.transform(tv.iloc[va_idx]).to_numpy(dtype=float)
        sent_cols = (
            [c for c in reducer.base_cols if c in SENTIMENT_BASE]
            + sum((reducer.block_columns(b) for b in SENTIMENT_BLOCKS), [])
        )
        keep = [i for i, c in enumerate(reducer.feature_cols) if c not in set(sent_cols)]
        base_cols_tr = X_tr[:, keep]
        base_cols_va = X_va[:, keep]
        y_tr = tv["y"].values[tr_idx]
        y_va = tv["y"].values[va_idx]
        for name, est in models.items():
            m = clone(est).fit(X_tr, y_tr)
            p = m.predict(X_va)
            cv[name]["bal_acc"].append(balanced_accuracy_score(y_va, p))
            cv[name]["macro_f1"].append(f1_score(y_va, p, average="macro", zero_division=0))
            mb = clone(est).fit(base_cols_tr, y_tr)
            pb = mb.predict(base_cols_va)
            cv_base[name]["bal_acc"].append(balanced_accuracy_score(y_va, pb))
            cv_base[name]["macro_f1"].append(f1_score(y_va, pb, average="macro", zero_division=0))
        print(f"  fold {fold + 1} done")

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
    baseline_champion = max(
        cv_summary, key=lambda n: (cv_summary[n]["baseline_macro_f1"], cv_summary[n]["baseline_bal_acc"])
    )

    # Final: fit pada train+val, evaluasi di test (out-of-time).
    reducer = FeatureReducer().fit(tv)
    X_tr = reducer.transform(tv).to_numpy(dtype=float)
    X_te = reducer.transform(te).to_numpy(dtype=float)
    sent_cols = (
        [c for c in reducer.base_cols if c in SENTIMENT_BASE]
        + sum((reducer.block_columns(b) for b in SENTIMENT_BLOCKS), [])
    )
    keep = [i for i, c in enumerate(reducer.feature_cols) if c not in set(sent_cols)]

    y_te = te["y"].values
    maj = int(np.bincount(y_te, minlength=3).argmax())
    acc_base = accuracy_score(y_te, np.full_like(y_te, maj))
    bal_acc_base = balanced_accuracy_score(y_te, np.full_like(y_te, maj))

    final = {}
    for name in models:
        m_full = clone(models[name]).fit(X_tr, tv["y"].values)
        m_base = clone(models[name]).fit(X_tr[:, keep], tv["y"].values)
        p_full = m_full.predict(X_te)
        p_base = m_base.predict(X_te[:, keep])
        final[name] = {
            "full": {
                "accuracy": round(float(accuracy_score(y_te, p_full)), 4),
                "balanced_accuracy": round(float(balanced_accuracy_score(y_te, p_full)), 4),
                "macro_f1": round(float(f1_score(y_te, p_full, average="macro", zero_division=0)), 4),
                "confusion": confusion_matrix(y_te, p_full).tolist(),
                "report": classification_report(
                    y_te, p_full, target_names=cm_labels(None), zero_division=0, output_dict=True
                ),
            },
            "baseline_nosent": {
                "accuracy": round(float(accuracy_score(y_te, p_base)), 4),
                "balanced_accuracy": round(float(balanced_accuracy_score(y_te, p_base)), 4),
                "macro_f1": round(float(f1_score(y_te, p_base, average="macro", zero_division=0)), 4),
                "confusion": confusion_matrix(y_te, p_base).tolist(),
            },
        }
        # paired bootstrap accuracy full vs baseline (test, resample baris)
        rng = np.random.default_rng(seed)
        n = len(y_te)
        diffs = []
        for _ in range(1000):
            idx = rng.integers(0, n, n)
            diffs.append(
                accuracy_score(y_te[idx], p_full[idx]) - accuracy_score(y_te[idx], p_base[idx])
            )
        final[name]["paired_bootstrap_acc_delta_vs_nosent"] = {
            "delta_mean": round(float(np.mean(diffs)), 4),
            "p_full_wins": round(float(np.mean(np.asarray(diffs) > 0)), 4),
            "n_boot": 1000,
        }

    print(f"\n--- k={k} CV (mean 5-fold) ---")
    for name, s in cv_summary.items():
        print(
            f"{name:20s} full ba={s['full_bal_acc']:.4f} f1={s['full_macro_f1']:.4f} | "
            f"no-sent ba={s['baseline_bal_acc']:.4f} f1={s['baseline_macro_f1']:.4f}"
        )
    print(f"--- k={k} TEST (n={len(y_te)}) | majority acc={acc_base:.4f} bal_acc={bal_acc_base:.4f} ---")
    for name, f in final.items():
        d = f["paired_bootstrap_acc_delta_vs_nosent"]
        print(
            f"{name:20s} full acc={f['full']['accuracy']:.4f} ba={f['full']['balanced_accuracy']:.4f} "
            f"f1={f['full']['macro_f1']:.4f} | nosent acc={f['baseline_nosent']['accuracy']:.4f} "
            f"ba={f['baseline_nosent']['balanced_accuracy']:.4f} | Δacc={d['delta_mean']:+.4f} "
            f"(p win={d['p_full_wins']})"
        )

    return {
        "k": k,
        "label_distribution": {
            "train_val": {LABEL_NAMES[i]: int(n) for i, n in enumerate(np.bincount(tv["y"], minlength=3))},
            "test": {LABEL_NAMES[i]: int(n) for i, n in enumerate(np.bincount(y_te, minlength=3))},
        },
        "cv_summary": cv_summary,
        "champion_by_cv_macro_f1": champion,
        "baseline_champion_by_cv_macro_f1": baseline_champion,
        "test_majority": {"class": LABEL_NAMES[maj], "accuracy": round(acc_base, 4), "balanced_accuracy": round(bal_acc_base, 4)},
        "final": final,
    }


def main():
    cfg = yaml.safe_load(open("config.yaml"))
    seed = cfg.get("project", {}).get("seed", 42)
    df = pd.read_parquet(FEATURES)
    df = df[df["split"].isin(["train", "val", "test"])].reset_index(drop=True)
    train_val = df[df["split"].isin(["train", "val"])].reset_index(drop=True)
    # TimeSeriesSplit butuh urutan kronologis
    train_val = train_val.sort_values("time_bucket").reset_index(drop=True)
    test = df[df["split"] == "test"].sort_values("time_bucket").reset_index(drop=True)
    # lab dibuat di run_k dari index df; pastikan konsisten
    df_sorted = (
        pd.concat([train_val, test], ignore_index=True)
        .sort_values("time_bucket")
        .reset_index(drop=True)
    )
    # rebuild dengan satu frame terurut agar index label aman
    tv = df_sorted[df_sorted["split"].isin(["train", "val"])].reset_index(drop=True)
    te = df_sorted[df_sorted["split"] == "test"].reset_index(drop=True)

    out = {"seed": seed, "features": FEATURES, "target": "ret_4h (4H)", "models": list(get_models(seed)), "per_k": {}}
    for k in (0.5, 1.0):
        out["per_k"][str(k)] = run_k(df_sorted, tv, te, k, seed)

    Path(OUT).write_text(json.dumps(out, indent=2, default=str))
    print(f"\n[Experiment3Class] hasil disimpan ke {OUT}")
    return out


if __name__ == "__main__":
    main()
