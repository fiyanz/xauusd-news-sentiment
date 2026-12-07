---
name: deriv-auto-trade
description: SOP wajib saat user meminta auto-trade atau buka posisi di Deriv (Multipliers frxXAUUSD akun Demo dengan gerbang EV dan persetujuan 1-klik).
---

# SOP Auto-Trade Deriv (Akun Demo `is_virtual=1`)

Aktifkan skill ini **HANYA** ketika user secara eksplisit meminta eksekusi trade, auto-trade, atau membuka posisi di Deriv. Jangan memanggil `deriv_propose_trade` untuk pertanyaan tanya-jawab pasar biasa.

## Langkah Wajib
1. Cek kesiapan akun & batas risiko dengan `deriv_account_status` serta posisi terbuka lewat `deriv_open_positions`.
2. Jalankan `get_ev_decision` untuk mengevaluasi Expected Value dan risiko rilis makro terdekat.
3. **Gerbang Keputusan:**
   - Jika `bias === "WAIT"`, `expectedValueR <= 0.15`, atau ada peringatan rilis *High-Impact* `<= 2 jam`, **TOLAK** pengajuan order dan jelaskan alasannya kepada user.
   - Jika `bias` adalah `BULLISH` atau `BEARISH` dan lolos guardrail risiko (`stakeUsd`, max daily loss, max open trades), panggil `deriv_propose_trade` (`MULTUP` untuk `BULLISH`, `MULTDOWN` untuk `BEARISH`).
4. Jelaskan kepada user bahwa proposal order masih berstatus **`pending_approval`** dan baru akan dikirim ke Deriv setelah user menekan tombol **`Setujui & Eksekusi (Demo)`**. Jangan pernah mengklaim posisi sudah terbuka sebelum user mengonfirmasi.
