# LiTrade — Buku Analisis Kuantitatif & Simulasi Paper Trading

Aplikasi web edukasi trading berbasis **Next.js (App Router)**, **TypeScript**, **Tailwind CSS v4**, dan **TradingView Lightweight Charts** untuk menganalisis saham Indonesia (`.JK`), saham AS, aset kripto (`-USD`), dan emas (`GC=F`), lengkap dengan manajemen risiko dan simulasi *paper trading*.

> **Disclaimer Edukasi & Risiko:** Seluruh sinyal, level *entry/stop-loss/target*, hasil backtest, dan opini AI pada aplikasi ini dibuat semata-mata untuk tujuan edukasi serta simulasi — **bukan** nasihat keuangan. Secara *default* aplikasi berjalan dalam mode simulasi (*paper trading*); **hanya tab DEX Bot mode LIVE** yang dapat mengeksekusi transaksi swap Solana menggunakan uang asli apabila Anda secara eksplisit mengonfigurasi *private key* burner wallet di `.env.local`. Gunakan hanya dana kecil yang siap hilang.

---

## Fitur Utama

- **Analisis Kuantitatif & Grafik Interaktif (`1H`, `4H`, `1D`, `1W`):**
  - Grafik *candlestick* & volume dengan *overlay* `SMA20`, `SMA50`, `SMA200`, serta garis `SL` / `TP1` / `TP2`.
  - Evaluasi sinyal (`BELI`, `TUNGGU`, `WASPADA`), *setup*, *Relative Strength* 20 sesi terhadap indeks acuan (`^JKSE` / `SPY` / `BTC-USD`), dan *checklist* teknikal/fundamental (*Minervini VCP*, *Stockbee 4% Burst*, *Kanchi Value & Dividen*).
- **Macro Regime Gate & Market Cycle (`Adaptif Pro` / `Ketat Kas`):**
  - Penilaian kondisi pasar saham & kripto (*RISK-ON*, *NETRAL*, *RISK-OFF*) beserta batas eksposur maksimum, pemantau *IBD Distribution Days*, dan *Follow-Through Day (FTD)*.
- **Validasi Backtest Historis (Non-Lookahead):**
  - Simulasi aturan strategi hingga ~5 tahun dengan *fee* transaksi, *Mark-to-Market Max Drawdown*, pembagian *Walk-Forward Out-of-Sample (OOS)*, dan uji stres 2x biaya + *slippage*.
- **Screener Peluang Pasar:**
  - Pemindaian paralel berdasarkan *universe* aset, kategori, sinyal, serta preset strategi (*RS Leader*, *Minervini Stage 2*, *Oversold*).
- **Kalkulator Ukuran Posisi & Paper Portfolio:**
  - *Position sizing* otomatis berbasis risiko (aturan kelipatan 1 lot / 100 lembar untuk saham BEI/IDX serta fraksional untuk saham AS/kripto).
  - *Pre-Trade Discipline Gate*, *Drawdown Circuit Breaker* (*AMAN*, *COOLDOWN*, *TERBLOKIR*), *partial take-profit & breakeven*, kurva ekuitas, jurnal *postmortem* (*MAE/MFE*), serta ekspor/impor JSON & jurnal CSV.
- **AI Analis & Tanya AI (Opsional):**
  - Berjalan 100% gratis tanpa API key menggunakan **Mode Kuantitatif Lokal**.
  - Dapat dihubungkan lewat modal **Pengaturan** ke **Anthropic**, **OpenAI / OpenRouter**, atau **Ollama lokal** untuk opini independen (*Bull vs Bear Case*) dan *chat* berbasis konteks aset.
- **Auto-Test IDX (Paper Bot Saham Blue-Chip):**
  - Pengujian otomatis jangka pendek (default 7 hari) pada 18 saham IDX Blue-Chip (`LQ45`) menggunakan *background worker* lokal (`127.0.0.1:3100`) dan SQLite terpisah (`.litrade.stock.db`) tanpa menyentuh Paper Portfolio manual.
  - Mengikuti jadwal bursa BEI (`Asia/Jakarta` / WIB), *scan* harian `09:15` & `15:30` WIB, monitor SL/TP tiap 10 menit, gerbang **Quant `BUY` + AI Sepakat** (*fail-closed*), aturan 1 lot BEI + *fee* realistis (`0.15%` beli / `0.25%` jual), *Circuit Breaker*, auto-likuidasi akhir periode, perbandingan Alpha vs IHSG (`^JKSE`), serta notifikasi Telegram/Discord.
- **Solana DEX Trading Bot (Paper & Live Opsional):**
  - Pipeline 6 tahap berbasis worker lokal (`127.0.0.1`) dan SQLite: *trigger* DexScreener + Helius WebSocket, *custom filter*, *fail-closed safety gate* (mint/freeze authority, Token-2022 extensions, holder concentration, Mobula security, simulasi *round-trip* Jupiter), *LLM Second-Opinion Gate* opsional, eksekusi *Paper* atau *Live* (Semi-Auto / Full-Auto) via Jupiter, monitor keluar TP/SL/Trailing/Time-Stop 24/7, serta *Self-Learning* postmortem dengan *1-click rollback*.

---

## Cara Menjalankan Secara Lokal

### Prasyarat
- **Node.js** >= 22.5 (dibutuhkan `node:sqlite` bawaan untuk fitur DEX Bot; disarankan Node.js 22 LTS / 24+)
- **npm**

### Instalasi & Menjalankan
```bash
git clone https://github.com/LionelSaputra/auto-trade.git
cd auto-trade
npm install
npm run dev
```
Buka `http://localhost:3000` di browser.

### Perintah Tersedia
| Perintah | Kegunaan |
| :--- | :--- |
| `npm run dev` | Menjalankan server pengembangan Next.js (`--use-system-ca`) |
| `npm run dev:dex` | Menjalankan Next.js *dev server* bersama DEX Worker + Stock IDX Worker |
| `npm run dev:stock` | Menjalankan Next.js *dev server* bersama Stock IDX Worker saja |
| `npm run build` | Membangun aplikasi untuk produksi (`--use-system-ca`) |
| `npm run start` | Menjalankan hasil *build* produksi pada host `127.0.0.1` |
| `npm run start:dex` | Menjalankan *build* produksi bersama DEX Worker + Stock IDX Worker |
| `npm run start:stock` | Menjalankan *build* produksi bersama Stock IDX Worker saja |
| `npm run dex:worker` | Menjalankan *background worker* DEX Bot saja secara terpisah |
| `npm run stock:worker` | Menjalankan *background worker* Auto-Test IDX saja secara terpisah |
| `npm test` | Menjalankan seluruh unit test inti + DEX + Auto-Test IDX (`node scripts/run-tests.mjs`) |
| `npm run test:dex` | Menjalankan khusus suite unit test DEX Bot |
| `npx tsc --noEmit` | Memeriksa tipe TypeScript |

---

## Konfigurasi Opsional

Secara *default*, data harga, fundamental ringkas, dan berita diambil langsung dari sumber publik (Yahoo Finance) tanpa memerlukan API key.

Jika ingin mengaktifkan **AI LLM** atau cadangan **Data Pasar** (Finnhub / FMP):
1. Lewat antarmuka web: buka tombol **Pengaturan** di *header* aplikasi — konfigurasi tersimpan lokal di `.litrade.settings.json` (otomatis diabaikan oleh `.gitignore`).
2. Atau melalui file environment lokal `.env.local` mengacu pada `.env.example`:
   ```env
   ANTHROPIC_BASE_URL=https://api.anthropic.com
   ANTHROPIC_API_KEY=
   ANTHROPIC_MODEL=claude-3-5-sonnet-latest
   ```
3. Untuk **Solana DEX Bot**, API key **Helius**, **Mobula**, **Jupiter**, serta notifikasi **Telegram / Discord** dapat diatur lewat modal **Pengaturan → tab DEX Bot** (disimpan lokal di `.litrade.settings.json`). Khusus mode **LIVE**, *private key* burner wallet (`SOLANA_BOT_PRIVATE_KEY`) hanya dibaca dari `.env.local` oleh worker lokal dan tidak pernah dikirim ke browser — **jangan pernah** memakai wallet utama.

---

## Catatan Arsitektur & Deploy

- Aplikasi ini dirancang untuk penggunaan **pribadi / *self-hosted***.
- Pengaturan API key ditulis ke file lokal `.litrade.settings.json` dan data *watchlist*/*paper portfolio* disimpan di `localStorage` browser; belum tersedia sistem autentikasi multi-pengguna maupun *rate limiter* publik.
- Karena menulis ke disk lokal, hosting *serverless* dengan *filesystem read-only*/*ephemeral* tidak akan menyimpan perubahan dari modal Pengaturan secara permanen tanpa penyesuaian penyimpanan.
