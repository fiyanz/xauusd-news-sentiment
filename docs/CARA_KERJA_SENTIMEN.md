# Cara Kerja Analisis Sentimen Berita Emas (XAUUSD)

Dokumen ini menjelaskan arsitektur pemrosesan berita, penilaian sentimen,
agregasi horizon waktu, serta metodologi evaluasi model terhadap harga emas
(XAUUSD).

---

## 0. Diagram Alur Sistem

```mermaid
flowchart TD
    subgraph Sumber["1. Sumber Berita"]
        RSS["RSS feeds<br/>CNBC, WSJ, FT, Bloomberg, ..."]
        HF["HuggingFace<br/>headline emas 2010-2020"]
        GDELT["GDELT historis<br/>rate-limited"]
    end

    subgraph Skor["2. Skor Sentimen"]
        VADER["VADER<br/>skor umum -1..+1"]
        LM["Loughran-McDonald<br/>kamus keuangan"]
    end

    subgraph Label["3. Pasang Label (waktu)"]
        MERGE["merge_asof backward<br/>artikel -> harga H1"]
        RET["return 4 jam<br/>harga t+4h vs t"]
    end

    subgraph Kelompok["4. Kelompokkan"]
        BY_SENT["Per kelompok sentimen<br/>positif / netral / negatif"]
        BY_TOPIC["Per topik<br/>cpi, fomc, dollar, ..."]
    end

    subgraph Model["5. Model ML"]
        FEAT["Fitur: sentimen + topik<br/>+ makro + waktu"]
        TRAIN["Train: cari pola"]
        TEST["Test: uji out-of-time"]
        BOOT["Paired bootstrap<br/>full vs baseline"]
    end

    RSS --> VADER
    HF --> VADER
    GDELT --> VADER
    RSS --> LM
    HF --> LM
    VADER --> MERGE
    LM --> MERGE
    MERGE --> RET
    RET --> BY_SENT
    RET --> BY_TOPIC
    BY_SENT --> FEAT
    BY_TOPIC --> FEAT
    FEAT --> TRAIN --> TEST --> BOOT
```

---

## 1. Latar Belakang Permasalahan

> "Setiap berita memiliki dampak berbeda-beda. Berita CPI dapat berdampak
> negatif maupun positif tergantung konteksnya. Apabila digabungkan dalam satu
> kategori umum, sinyal naik dan turun berisiko saling meniadakan."

Pernyataan tersebut tepat. Berita dengan topik serupa dapat menggerakkan harga
emas ke arah berlawanan apabila diagregasikan tanpa memisahkan dimensi konten dan
waktu publikasi.

---

## 2. Dimensi Analisis: Konten Berita dan Horizon Waktu

Pemodelan dampak berita memisahkan dua sumbu analisis utama:

```mermaid
flowchart LR
    subgraph SumbuA["Sumbu A: Isi Berita"]
        A1["Berita CPI negatif"] --> A2["Emas bisa TURUN<br/>(takut Fed)"]
        A3["Berita CPI positif"] --> A4["Emas bisa NAIK<br/>(takut inflasi)"]
        A5["Berita geopolitik"] --> A6["Emas NAIK<br/>(safe haven)"]
    end

    subgraph SumbuB["Sumbu B: Waktu"]
        B1["Berita jam 14:00"] --> B2["Harga jam 14:00"]
        B2 --> B3["Harga jam 18:00"]
        B3 --> B4["Return 4 jam"]
    end

    SumbuA -. "digabung?" .-> SumbuB
```

### Sumbu A — Konten Berita
- Berita *"CPI naik"* dapat mendorong emas **naik** (lindung nilai inflasi)
  atau **turun** (ekspektasi pengetatan suku bunga The Fed).
- Berita *"Fed menurunkan suku bunga"* cenderung mendorong emas **naik**.
- Berita *"ketegangan geopolitik"* cenderung mendorong emas **naik** (permintaan *safe haven*).
- Dengan demikian, **topik yang sama dapat menghasilkan arah dampak berlawanan**
  tergantung konteks dan nada beritanya.

### Sumbu B — Horizon Waktu
- Harga emas bergerak kontinu; pengukuran dampak berita dilakukan dengan
  mengamati pergerakan harga **setelah** waktu publikasi.
- Artikel yang terbit pada pukul 14:00 dipasangkan dengan perubahan harga hingga
  pukul 18:00 (horizon 4 jam).

**Risiko pencampuran sumbu:**
- Menggabungkan seluruh berita CPI ke dalam satu agregat tanpa membedakan arah
  kejutan/sentimen membuat reaksi positif dan negatif saling meniadakan sehingga
  rata-ratanya mendekati nol.
- Sinyal prediktif tetap ada pada masing-masing arah, tetapi tertutup oleh
  agregasi berlawanan.

---

## 3. Alur Pemrosesan Sentimen

### Langkah 1 — Pengambilan Berita
- Sumber: RSS (CNBC, WSJ, FT, Bloomberg, dll.) + HuggingFace (headline emas
  2010–2020) + GDELT (historis, *rate-limited*).
- Setiap artikel menyimpan atribut: judul, waktu terbit, URL, topik, dan skor sentimen.

### Langkah 2 — Penilaian Sentimen
- **VADER**: skor polaritas umum (−1 hingga +1) yang peka terhadap kosakata media
  (*"surge"*, *"fall"*, *"crisis"*).
- **Loughran-McDonald**: leksikon khusus keuangan (misalnya *"liability"*, *"write-down"*).
- Skor sentimen bersifat leksikal dan **belum membedakan konteks topik**: berita
  CPI negatif dan berita geopolitik negatif dapat memperoleh skor serupa.

### Langkah 3 — Pemasangan Label Waktu
- Setiap artikel dipasangkan dengan harga emas **4 jam setelah** waktu publikasi.
- Perhitungan return: `(harga_4h − harga_sekarang) / harga_sekarang`.
- Pendekatan ini menerapkan prinsip **anti look-ahead**: fitur tidak pernah
  menggunakan data harga di masa depan.

### Langkah 4 — Agregasi dan Pengelompokan
Sistem menerapkan dua skema agregasi untuk mengisolasi karakteristik dampak berita:

#### Pendekatan 1 — Agregasi Berdasarkan Polaritas Sentimen
- Kelompok **positif**: skor > +0,05
- Kelompok **netral**: skor antara −0,05 dan +0,05
- Kelompok **negatif**: skor < −0,05
- Hitung rata-rata return 4 jam per kelompok.

**Hasil (11.700 artikel):**

```mermaid
flowchart LR
    subgraph Pos["Positif n=4.224"]
        P1["return +0,0111%"] --> P2["CI95 -0,0056% .. +0,0284%"]
        P2 --> P3["tidak signifikan"]
    end
    subgraph Net["Netral n=5.675"]
        N1["return -0,0024%"] --> N2["CI95 -0,0174% .. +0,0128%"]
        N2 --> N3["tidak signifikan"]
    end
    subgraph Neg["Negatif n=1.801"]
        G1["return -0,0355%"] --> G2["CI95 -0,0648% .. -0,0060%"]
        G2 --> G3["SIGNIFIKAN"]
    end
```

| Kelompok | Jumlah | Return 4 jam rata-rata | CI95 |
|---|---|---|---|
| positif | 4.224 | +0,0111% | [−0,0056%, +0,0284%] |
| netral | 5.675 | −0,0024% | [−0,0174%, +0,0128%] |
| negatif | 1.801 | **−0,0355%** | [−0,0648%, −0,0060%] |

**Interpretasi:** berita negatif berasosiasi dengan penurunan harga emas secara
signifikan; berita positif cenderung diikuti kenaikan tetapi belum signifikan
secara statistik; sedangkan kelompok netral berada di tengah.

#### Pendekatan 2 — Agregasi Berdasarkan Kategori Topik
- Topik: cpi, fomc, yield, payrolls, inflation, dollar, safehaven.
- Untuk tiap topik, hitung rata-rata return berita positif vs negatif.

**Hasil (VADER):**

```mermaid
flowchart LR
    subgraph Kuat["Sinyal kuat"]
        C["commodities<br/>n=10.604"] --> C2["+0,0595%"]
        C2 --> C3["p=0,0005"]
    end
    subgraph Lemah["Sinyal lemah"]
        M["economy_monetary<br/>n=521"] --> M2["+0,0722%"]
        M2 --> M3["p=0,177"]
        F["forex<br/>n=488"] --> F2["+0,0493%"]
        F2 --> F3["p=0,215"]
    end
    subgraph Nol["Tidak ada sinyal"]
        FM["financial_markets<br/>n=1.818"] --> FM2["-0,0065%"]
        FM2 --> FM3["p=0,557"]
        EM["economy_macro<br/>n=223"] --> EM2["-0,0613%"]
        EM2 --> EM3["p=0,749"]
    end
```

| Topik | n | Positif vs negatif | p-value |
|---|---|---|---|
| commodities | 10.604 | +0,0595% | **0,0005** |
| economy_monetary | 521 | +0,0722% | 0,177 |
| forex | 488 | +0,0493% | 0,215 |
| financial_markets | 1.818 | −0,0065% | 0,557 |
| economy_macro | 223 | −0,0613% | 0,749 |

**Interpretasi:** topik **commodities** (emas) memiliki sinyal paling kuat dan
konsisten. Topik **financial_markets** (pasar umum) tidak menunjukkan sinyal
signifikan karena mencakup beragam instrumen non-emas.

---

## 4. Evaluasi Dampak Agregasi Topik

Terkait potensi saling meniadakannya sinyal akibat pencampuran kategori:

1. **Pemisahan level topik:** topik dipisahkan ke dalam fitur dan pengujian
   masing-masing, sehingga pencampuran tidak terjadi pada level topik.

2. **Pencampuran pada level polaritas umum:** apabila seluruh berita lintas
   topik digabungkan hanya berdasarkan sentimen positif/negatif:
   - Berita CPI negatif (tekanan turun pada emas) tergabung dengan berita
     geopolitik negatif (dorongan naik pada emas), sehingga efeknya dapat saling
     meniadakan.
   - Oleh karena itu, agregasi polaritas global berpotensi mengecilkan magnitudo
     sinyal aktual.

3. **Bukti empiris:**
   - Per polaritas sentimen: negatif −0,0355% (signifikan), positif +0,0111%
     (tidak signifikan). Sinyal negatif lebih konsisten sementara sinyal positif
     sebagian tertutup oleh reaksi berlawanan antar-topik.
   - Per topik: *commodities* signifikan kuat (p=0,0005), sedangkan *financial_markets*
     tidak signifikan (p=0,557). **Spesifisitas topik sangat menentukan** kekuatan sinyal.

4. **Implikasi pemodelan:** berita yang spesifik membahas komoditas/emas
   memberikan sinyal lebih konsisten dibandingkan berita pasar keuangan umum.
   Memasukkan topik umum tanpa pembobotan berisiko menambah *noise* pada model.

---

## 5. Metodologi Pemodelan Machine Learning

Model ML (Ridge, XGBoost, LightGBM, Random Forest) dilatih dengan skema berikut:

1. **Fitur** (input): skor sentimen, topik, indikator makro (US10Y, DXY, oil), dan waktu.
2. **Target** (output): return 4 jam ke depan.
3. **Training**: mempelajari relasi fitur → target pada data historis.
4. **Test**: mengevaluasi generalisasi model pada data *out-of-time* yang lebih baru.

### Tantangan Utama: Pembagian Waktu vs Cakupan Berita

```mermaid
flowchart TB
    subgraph Chrono["Split chronological (default)"]
        direction LR
        T1["Train<br/>2010-2020<br/>15.551 bucket<br/>2.242 berita"] --> V1["Val<br/>2020-2023<br/>5.179 bucket<br/>97 berita"]
        V1 --> E1["Embargo 24h"]
        E1 --> X1["Test<br/>2023-2026<br/>5.187 bucket<br/>34 berita"]
    end

    subgraph NewsEra["Split news_era (baru)"]
        direction LR
        T2["Train<br/>2010-2018<br/>12.926 bucket<br/>1.806 berita"] --> V2["Val<br/>2018-2019<br/>1.762 bucket<br/>292 berita"]
        V2 --> E2["Embargo 24h"]
        E2 --> X2["Test<br/>2019-2026<br/>11.229 bucket<br/>273 berita"]
    end

    X1 -. "berita minim<br/>delta -0,0047" .-> X2
    X2 -. "berita ada<br/>delta +0,0023" .-> X2
```

- Split **chronological** (default): train 2010–2020, test 2023–2026.
  - Berita HuggingFace (2010–2020) terkonsentrasi pada porsi **train**.
  - Porsi **test** (2023–2026) hanya memiliki sedikit cakupan berita (34 bucket).
  - Akibatnya, pada data test hampir seluruh fitur sentimen bernilai 0, sehingga
    selisih performa terhadap baseline belum merepresentasikan kontribusi sentimen.
- Split **news_era**: train 2010–2018, val 2018–2019, test 2019–2026.
  - Data test mencakup **273 bucket berita** (dibandingkan 34 pada split default).
  - Selisih IC menjadi positif (+0,0023), namun p=0,326 sehingga belum signifikan.

### Mengapa Model Penuh Dapat Berkinerja di Bawah Baseline

```mermaid
flowchart LR
    subgraph Base["Baseline (makro + waktu)"]
        B1["US10Y, DXY, oil"] --> B2["return 4 jam"]
        B3["hour, day, session"] --> B2
    end
    subgraph Full["Model penuh (+ sentimen + topik + teks)"]
        F1["fitur tambahan"] --> F2["bawa informasi?"]
        F2 -->|ya| F3["lebih baik"]
        F2 -->|tidak/noise| F4["lebih buruk"]
    end
    Base -. "dibandingkan" .-> Full
```

- Baseline merupakan model tanpa sentimen (hanya makro dan waktu).
- Model penuh mencakup baseline ditambah fitur sentimen, topik, dan teks.
- Apabila fitur tambahan tidak membawa sinyal yang stabil (atau dominan *noise*),
  generalisasi model penuh dapat menurun — terlihat dari delta IC −0,0047 pada split chronological.
- Pada split `news_era`, delta menjadi positif (+0,0023), mengindikasikan
  kontribusi sentimen mulai muncul meski belum signifikan secara statistik.

### Uji Signifikansi: Paired Bootstrap

```mermaid
flowchart LR
    A["Prediksi model penuh"] --> C["Bootstrap 1.000x<br/>resampling baris test"]
    B["Prediksi baseline"] --> C
    C --> D["Selisih IC<br/>full - baseline"]
    D --> E{"selisih > 0<br/>dan p < 0,05?"}
    E -->|ya| F["sentimen menambah nilai"]
    E -->|tidak| G["belum terbukti"]
```

- Signifikansi model penuh saja belum cukup untuk membuktikan manfaat sentimen,
  karena performa tersebut dapat berasal dari fitur makro.
- Oleh karena itu diuji **apakah model penuh mengungguli baseline** pada sampel
  test yang identik melalui bootstrap 1.000× terhadap selisih Rank IC.
- Hasil saat ini: delta +0,0023 (p=0,326), sehingga klaim penambahan nilai dari
  sentimen belum terbukti secara statistik.

---

## 6. Rekomendasi Pengembangan

Berdasarkan temuan empiris di atas, prioritas perbaikan adalah sebagai berikut:

### Prioritas 1 — Pisahkan Topik Emas dari Topik Umum
- Terapkan fitur sentimen secara selektif pada berita komoditas/emas.
- Kurangi bobot atau keluarkan topik pasar umum (`financial_markets`) untuk
  menghilangkan saling-meniadakan antar-sinyal.

### Prioritas 2 — Pemodelan Terpisah untuk Sinyal Berlawanan
- Pertahankan pemisahan analisis per topik serta pertajam fitur interaksi
  `sentiment × topik`, atau pertimbangkan model khusus berita makro vs komoditas.

### Prioritas 3 — Perluasan Korpus Berita Periode Test
- Periode test 2019–2026 baru memiliki 273 bucket berita (terkonsentrasi di 2019–2020).
- Penambahan sumber berita 2019–2025 diperlukan untuk meningkatkan kekuatan uji statistik.

### Prioritas 4 — Penggunaan VADER sebagai Leksikon Utama
- VADER menunjukkan signifikansi yang lebih konsisten (p=0,007 pada analisis dampak).
- Loughran-McDonald hanya mengenai ~23% artikel sehingga sebagian sinyal hilang.

---

## 7. Ringkasan

```mermaid
flowchart TD
    Q1["Berita punya dampak berbeda?"] --> A1["Ya. Topik sama bisa berlawanan arah."]
    Q2["Sistem menggabung topik?"] --> A2["Tidak. Topik dipisah dan diuji terpisah."]
    Q3["Sistem menggabung sentimen?"] --> A3["Ya, di level positif/negatif/netral.<br/>Ini yang bisa meniadakan sinyal."]
    Q4["Kenapa model kacau?"] --> A4["Fitur sentimen di test hampir 0<br/>+ topik umum ikut masuk."]
    Q5["Apakah sentimen berguna?"] --> A5["Belum terbukti signifikan.<br/>Tapi berita komoditas kuat p=0,0005."]
    Q6["Apa selanjutnya?"] --> A6["Fokus berita emas,<br/>tambah data test, pakai VADER."]
```

| Hal | Penjelasan |
|---|---|
| Berita punya dampak berbeda | Ya. Bahkan topik sama bisa berlawanan arah. |
| Sistem menggabung topik? | Tidak. Topik dipisah dan diuji terpisah. |
| Sistem menggabung sentimen? | Ya, di level "positif/negatif/netral" — ini yang bisa meniadakan sinyal. |
| Kenapa model kacau? | Fitur sentimen di test hampir 0 (split chronological) + topik umum ikut masuk. |
| Apakah sentimen berguna? | Belum terbukti signifikan. Tapi berita komoditas punya sinyal kuat (p=0,0005). |
| Apa selanjutnya? | Fokus ke berita emas, tambah data test, pakai VADER. |

---

## 8. Glosarium

- **Return 4 jam**: persen perubahan harga emas 4 jam setelah berita terbit.
- **CI95**: interval kepercayaan 95%. Bila CI tidak mencakup 0, hasil signifikan.
- **p-value**: peluang hasil muncul kebetulan. p < 0,05 = signifikan.
- **Bootstrap**: teknik resampling untuk menguji signifikansi tanpa asumsi
  distribusi normal.
- **Anti look-ahead**: aturan bahwa fitur hanya boleh memakai informasi yang
  sudah ada saat itu (tidak boleh membocorkan masa depan).
- **Baseline**: model pembanding tanpa fitur sentimen.
- **Paired bootstrap**: uji apakah model penuh mengungguli baseline pada baris
  yang sama.
