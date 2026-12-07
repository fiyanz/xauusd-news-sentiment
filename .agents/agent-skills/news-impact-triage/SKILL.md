---
name: news-impact-triage
description: Cara menilai dampak berita emas/makro terbaru dengan memadukan skor sentimen teks dan prediksi model champion.
---

# Triage Dampak Berita XAU/USD

Gunakan skill ini saat user menanyakan berita terbaru, sentimen pasar emas, atau meminta simulasi dampak suatu headline.

## Langkah Analisis
1. Panggil `get_recent_news` (dengan filter topik bila relevan: `commodities`, `economy_monetary`, `economy_macro`, `forex`).
2. Jika ada headline penting yang belum dievaluasi atau user menuliskan teks berita, panggil `predict_news_impact` untuk menghitung kontribusi teks terhadap proyeksi 4 jam (`news_delta_return_pct` vs `baseline_return_pct`).
3. Selalu panggil `get_ml_prediction_and_significance` atau periksa flag `sentiment_adds_value`: jelaskan secara jujur apabila sentimen teks belum terbukti mengungguli baseline makro (`sentiment_adds_value: false`) agar user tidak terlalu bergantung pada satu headline.
