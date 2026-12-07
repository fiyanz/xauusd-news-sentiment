---
name: memory-curation
description: Panduan kapan menyimpan atau memperbarui memori persisten agent (preferensi user, batas risiko, rezim pasar, atau pelajaran evaluasi).
---

# Kurasi Memori Persisten (Hermes-Style)

Gunakan `memory_save`, `memory_search`, dan `memory_delete` secara selektif agar konteks penting tetap terbawa lintas sesi.

## Kapan Menyimpan Memori (`memory_save`)
- `user_pref`: user menyebut gaya risiko/preferensi eksplisit (mis. *"stake standar saya $10"*, *"saya fokus timeframe 1h"*, *"jangan trading saat sesi Asia"*).
- `market_regime`: temuan rezim penting yang masih berlaku beberapa hari (mis. tren kuat di atas MA20 + volatilitas ATR > $20).
- `lesson`: evaluasi penting dari keputusan masa lalu via `get_past_decisions`.
- `watchlist`: level kunci atau event yang ingin dipantau user.

Hindari menyimpan data harga/tick yang cepat basi per menit ke memori permanen.
