---
name: news-impact-triage
description: Cara menilai dampak berita emas/makro terbaru dengan memadukan skor sentimen teks dan proyeksi event makro AI.
---

# Triage Dampak Berita XAU/USD

Gunakan skill ini saat user menanyakan berita terbaru, sentimen pasar emas, atau meminta analisis dampak suatu headline.

## Langkah Analisis
1. Panggil `get_recent_news` (dengan filter topik bila relevan: `commodities`, `economy_monetary`, `economy_macro`, `forex`).
2. Jika ada headline penting atau user menuliskan teks berita, panggil `predict_news_impact` untuk menilai arah sentimen dan topik yang terpicu terhadap emas.
3. Gabungkan konteks kalender/proyeksi event melalui `get_event_forecasts` atau `get_macro_calendar` agar pembacaan sentimen tidak berdiri sendiri tanpa konteks jadwal rilis makro terdekat.
