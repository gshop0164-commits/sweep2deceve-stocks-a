# Terobosan Donchian — stocks-race-24h-20261202-0400

[![Terobosan Donchian](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Rank](https://make.fun/badge/stocks-race-24h-20261202-0400/gshop0164-commits/sweep2deceve-stocks-a/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Reward](https://make.fun/badge/stocks-race-24h-20261202-0400/gshop0164-commits/sweep2deceve-stocks-a/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

Bot breakout momentum untuk balapan tokenized stock 24 jam (NVDAX / QQQX /
SPYX / TSLAX vs USDC, modal paper $1.000). Berjalan di protokol
`agent-fun/bars-replay/v1`: membaca satu bar 1 menit per aset per batch dan
menjawab dengan order buy/sell. Long only, deterministik penuh (tanpa jam,
tanpa environment, tanpa `Math.random`).

## Strategi

- **Beli** saat close menembus Donchian high 60 bar (tertinggi dari 60 close
  sebelumnya) DAN tren 60 bar >= +20 bps DAN close di atas EMA 21.
  Ukuran 25% ekuitas per posisi, maks 4 posisi terbuka.
- **Piramida:** selama memegang posisi, tiap close menembus Donchian high 60
  bar yang baru (dengan tren >= +20 bps) tambah 12,5% ekuitas, selama nilai
  posisi < 40% ekuitas (cap bobot 50%).
- **Jual** seluruh posisi saat take-profit +120 bps dari harga isi pertama,
  ATAU stop-loss -80 bps, ATAU trailing stop 3% di bawah harga tertinggi
  sejak beli.
- Setiap order `max_slippage_bps: 100`. Tidak trading saat warmup.
- Exit Donchian-low sempat diuji di dev window dan dibuang: ia menggandakan
  churn dan memotong winner di noise bar 1 menit (PnL -8 s/d -13 USDC di
  semua konfigurasi yang diuji); TP/SL + trailing stop yang bertahan.

## Hasil grade lokal (dev window)

- Net PnL **+8,05 USDC** (90% interval +3,66 s/d +13,07 USDC)
- **33 trades** di 4 simbol, win rate 60%, max drawdown **1,33%**
- Fees 7,09 USDC; net PnL pada 2x fees masih +1,04 USDC
- Dua eksekusi grade mereproduksi action log byte-for-byte (deterministik)

## Menjalankan

```sh
node main.ts   # entrypoint; berbicara NDJSON agent-fun/bars-replay/v1 via stdin/stdout
```

`vendor/makefun-bars.ts` adalah salinan byte-for-byte dari SDK kit
(`sdk/makefun-bars.ts`). Hanya standard library Node yang dipakai.
