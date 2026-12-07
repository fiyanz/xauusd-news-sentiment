---
name: macro-event-playbook
description: Panduan menganalisis dampak kalender makro AS (CPI, NFP, FOMC, Core PCE) dan histori reaksi harga XAU/USD.
---

# Playbook Rilis Makro XAU/USD

Gunakan skill ini saat user menanyakan jadwal kalender ekonomi, potensi dampak NFP/CPI/FOMC/PCE, atau strategi sebelum/sesudah rilis data AS.

## Langkah Analisis
1. Panggil `get_economic_calendar` untuk melihat jadwal rilis berikutnya beserta hitungan jam menuju rilis (`hoursToNext`).
2. Panggil `get_event_study` sesuai kode event (`cpi`, `nfp`, `fomc`, atau `pce`) untuk memperoleh:
   - Reaksi rilis terakhir pada 5m, 15m, dan 60m.
   - Rata-rata & median reaksi historis (15m), konsistensi arah (`directionalConsistency`), dan rata-rata waktu balik arah (`avgRetraceMinutes`).
3. Tekankan batas risiko menjelang rilis: bila `<= 2 jam` sebelum rilis *High-Impact*, spread dan spike dapat melampaui SL normal; sarankan `WAIT` hingga struktur pasca-rilis terbentuk.
