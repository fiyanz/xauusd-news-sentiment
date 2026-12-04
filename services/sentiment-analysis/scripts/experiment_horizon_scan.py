"""Scan horizon: di timeframe berapa sentimen berita berhubungan dengan arah harga?

Model-free: hitung IC (Spearman) + kontras sentimen kuat + akurasi arah
label 3 kelas untuk horizon 1/4/6/12/24 jam, pada 3 subset:
seluruh artikel, artikel relevan (emas|makro), dan jendela event.

Point-in-time: hanya artikel dengan candle_time >= time_published;
horizon 6/12 dihitung dari close H1 (candle_time -> candle_time + h jam).
Asumsi: vol_pre berskala ~4H (sesuai label bucket 4H k*vol_pre), jadi
ambang = k * vol_pre * sqrt(h/4).
"""

import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd
from scipy.stats import norm, spearmanr

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from src.models.phase_model import GOLD_RE, MACRO_RE  # noqa: E402

ARTICLES = "data/processed/dataset_article.parquet"
PRICE = "data/raw/price/xauusd_h1_complete.csv"
OUT = "reports/experiment_horizon_scan.json"
K = 1.0


def load_returns(df: pd.DataFrame) -> pd.DataFrame:
    """Tambah ret_6h/ret_12h dari close H1; filter point-in-time."""
    tp = pd.to_datetime(df["time_published_utc"], utc=True)
    ct = pd.to_datetime(df["candle_time"], utc=True)
    out = df[ct >= tp].copy()  # point-in-time: candle mulai >= publikasi
    out["ct"] = ct[ct >= tp]

    px = pd.read_csv(PRICE, parse_dates=["time"], index_col="time")
    close = px["close"].sort_index()

    def ret_h(cts, h):
        base = close.reindex(cts).to_numpy()
        fwd = close.reindex(cts + pd.Timedelta(hours=h)).to_numpy()
        return pd.Series(fwd / base - 1.0, index=cts.index)

    # Semua return dihitung ulang dari close H1 (satu metode, konsisten antar horizon)
    for h in (1, 4, 6, 12, 24):
        out[f"ret_{h}h"] = ret_h(out["ct"], h)
    return out.dropna(subset=["ret_1h", "ret_4h", "ret_6h", "ret_12h", "ret_24h"])


def scan_one(sub: pd.DataFrame, h: int) -> dict:
    ret = sub[f"ret_{h}h"].values
    s = sub["overall_sentiment_score"].values
    vol = sub["vol_pre"].values
    n = len(sub)
    if n < 50:
        return {"n": n, "note": "sampel terlalu kecil"}

    ic, ic_p = spearmanr(s, ret)
    thr = K * vol * np.sqrt(h / 4.0)
    label = pd.Series(1, index=sub.index)
    label[ret > thr] = 2
    label[ret < -thr] = 0
    pos, neg = s > 0, s < 0
    dir_mask = (label != 1) & (pos | neg)
    acc_dir = float(np.mean(np.sign(s[dir_mask]) == (label[dir_mask] - 1))) if dir_mask.sum() > 30 else None

    # Kontras: sentimen kuat pos vs neg (kuartil teratas/terbawah)
    q25, q75 = np.quantile(s, [0.25, 0.75])
    strong_pos = ret[s >= q75]
    strong_neg = ret[s <= q25]
    diff = float(np.mean(strong_pos) - np.mean(strong_neg)) if len(strong_pos) > 30 and len(strong_neg) > 30 else None
    diff_se = None
    if diff is not None:
        se = float(np.sqrt(np.var(strong_pos) / len(strong_pos) + np.var(strong_neg) / len(strong_neg)))
        z = diff / se if se > 0 else np.inf
        diff_p = float(2 * norm.sf(abs(z)))
    else:
        diff_p = None

    return {
        "n": int(n),
        "mean_ret_pct": round(float(np.mean(ret) * 100), 4),
        "ic": round(float(ic), 4),
        "ic_pvalue": round(float(ic_p), 5),
        "ic_significant": bool(ic_p < 0.05),
        "n_directional": int(dir_mask.sum()),
        "dir_label_acc": round(acc_dir, 4) if acc_dir is not None else None,
        "strong_pos_mean_pct": round(float(np.mean(strong_pos) * 100), 4),
        "strong_neg_mean_pct": round(float(np.mean(strong_neg) * 100), 4),
        "strong_diff_pct": round(diff * 100, 4) if diff is not None else None,
        "strong_diff_pvalue": round(diff_p, 5) if diff_p is not None else None,
    }


def main():
    df = pd.read_parquet(ARTICLES)
    df = df[df["is_simulated"] == 0].copy()
    title = df["title"].fillna("")
    df["relevant"] = title.map(lambda t: bool(GOLD_RE.search(t) or MACRO_RE.search(t)))
    df = load_returns(df)

    subsets = {
        "all": df,
        "relevant_gold_macro": df[df["relevant"]],
        "event_window": df[df["is_event_window"] == 1],
    }
    out = {"k": K, "assumption": "vol_pre skala ~4H; ambang = k*vol_pre*sqrt(h/4)", "subsets": {}}
    for sname, sub in subsets.items():
        out["subsets"][sname] = {f"{h}h": scan_one(sub, h) for h in (1, 4, 6, 12, 24)}

    # Cetak tabel ringkas
    for sname, per_h in out["subsets"].items():
        print(f"\n=== {sname} ===")
        print(f"{'h':>4s} {'n':>6s} {'IC':>7s} {'pIC':>8s} {'dirAcc':>7s} {'diffPosNeg%':>12s} {'pDiff':>9s}")
        for h in (1, 4, 6, 12, 24):
            r = per_h[f"{h}h"]
            if "note" in r:
                print(f"{h:>4}h {r['n']:>6} {r['note']}")
                continue
            print(
                f"{h:>4}h {r['n']:>6} {r['ic']:>7.4f} {r['ic_pvalue']:>8.4f} "
                f"{str(r['dir_label_acc']):>7} {str(r['strong_diff_pct']):>12} {str(r['strong_diff_pvalue']):>9}"
            )
    Path(OUT).write_text(json.dumps(out, indent=2, default=str))
    print(f"\n[HorizonScan] disimpan ke {OUT}")


if __name__ == "__main__":
    main()
