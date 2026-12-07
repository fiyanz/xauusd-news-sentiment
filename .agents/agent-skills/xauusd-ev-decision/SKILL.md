---
name: xauusd-ev-decision
description: Prosedur standar mengevaluasi setup XAU/USD menggunakan Expected Value Decision Engine (Prediksi Event Makro AI, teknikal H1/15m, kalender makro, sentimen berita, dan CFTC COT).
---

# SOP Analisis Keputusan EV XAU/USD

Gunakan skill ini ketika user meminta analisis setup trading, titik invalidasi, atau proyeksi terukur (bukan sekadar tanya-jawab ringan).

## Langkah Wajib
1. Panggil `get_ev_decision` untuk menghitung Bias (`BULLISH` / `BEARISH` / `WAIT`), level Entry referensi, Stop Loss (`1.5 x ATR14`), Take Profit, rasio Risk:Reward, Expected Value (`EV` dalam satuan `R` dan `pips`), serta skor 5 komponen sinyal.
2. Panggil `get_live_market_snapshot` (`1h` dan `15m`) jika perlu menjelaskan struktur `MA20`, `Bollinger Bands`, dan `RSI14`.
3. Periksa `eventRiskWarning` dan apakah pilar `event_forecast_dl` berstatus `divergen priced-in`: jika `bias === "WAIT"` atau `expectedValueR <= 0.15`, sampaikan secara jujur mengapa setup ditahan (jangan memaksakan entry).
4. Sertakan kondisi invalidasi (`invalidationNote`) dan pengingat analisis berbasis data historis.
