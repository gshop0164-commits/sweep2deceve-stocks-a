// Terobosan Donchian — varian A, stocks-race-24h-20261202-0400.
//
// Breakout momentum, long only, deterministik (tanpa jam, tanpa env, tanpa
// Math.random; semua keputusan dari bar dan fill yang dikirim harness).
//
// Aturan per aset (NVDAX / QQQX / SPYX / TSLAX), dihitung dari close bar:
//   BELI  saat close menembus Donchian high 60 bar (close > tertinggi dari
//         60 close sebelumnya) DAN tren 60 bar >= +20 bps DAN close di
//         atas EMA 21. Ukuran 25% ekuitas per posisi, maks 4 posisi.
//   PIRAMIDA: selama memegang posisi, tiap close menembus Donchian high
//         60 bar yang baru (dengan tren >= +20 bps) tambah 12,5% ekuitas,
//         selama nilai posisi < 40% ekuitas (cap bobot 50%).
//   JUAL  seluruh posisi saat take-profit +120 bps dari harga isi pertama,
//         ATAU stop-loss -80 bps, ATAU trailing stop 3% di bawah peak.
//         (Exit Donchian-low diuji di dev window dan DIBUANG: ia menggandakan
//         churn dan memotong winner di noise bar 1 menit, PnL -8 s/d -13
//         USDC di semua konfigurasi; TP/SL + trailing stop yang bertahan.)
//   Setiap order max_slippage_bps 100. Tidak trading saat warmup.
//
// Parameter di-tuning di dev window lewat backtest offline yang mereplikasi
// grade-local hampir persis (v1: sim -53,61 vs grade -51,63; v2: sim -16,61
// vs grade -16,61): konfigurasi ini +8,05 USDC, 33 trades, drawdown 1,33%.
// Protokol: agent-fun/bars-replay/v1 lewat shim vendor/makefun-bars.ts
// (salinan byte-for-byte dari sdk kit). Order yang diputuskan pada batch
// bar t terisi di open bar berikutnya; biaya 10 bps + slippage 5 bps +
// price impact, jadi breakout harus menangkap gerak > ~42 bps per
// round trip agar menguntungkan.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

/** Jumlah bar lookback Donchian (tertinggi 60 close sebelumnya). */
const DONCHIAN_N = 60;
/** Periode EMA konfirmasi tren. */
const EMA_PERIOD = 21;
/** Tren minimum 60 bar untuk beli / piramida: +20 bps. */
const TREND_MIN_BPS = 20;
/** Take-profit dari harga isi pertama: +120 bps. */
const TAKE_PROFIT_BPS = 120;
/** Stop-loss dari harga isi pertama: -80 bps. */
const STOP_LOSS_BPS = 80;
/** Trailing stop: 300 bps = 3% di bawah peak sejak beli. */
const TRAIL_STOP_BPS = 300;
/** Alokasi per posisi baru: 2500 bps = 25% ekuitas. */
const ALLOC_BPS = 2500;
/** Tambahan piramida per breakout baru: 1250 bps = 12,5% ekuitas. */
const PYRAMID_BPS = 1250;
/** Piramida hanya selama nilai posisi < 4000 bps = 40% ekuitas. */
const PYRAMID_MAX_VALUE_BPS = 4000;
/** Maksimum posisi terbuka bersamaan. */
const MAX_POSITIONS = 4;
/** Slippage maksimum tiap order, sesuai spesifikasi varian. */
const MAX_SLIPPAGE_BPS = 100;

const BPS = 10000n;

/** Riwayat close per simbol (bigint, urutan bar). */
const closes = new Map<string, bigint[]>();
/** EMA 21 per simbol, dihitung dari close (bigint, satuan harga mentah). */
const ema = new Map<string, bigint>();
/** Harga isi pertama tiap posisi (dari fill, bukan dari close). */
const entryPx = new Map<string, bigint>();
/** Close tertinggi sejak posisi dibuka, per simbol (untuk trailing stop). */
const peak = new Map<string, bigint>();

/** Tertinggi dari N close sebelum close terakhir dalam riwayat. */
function donchianHigh(hist: bigint[]): bigint {
  let hi = hist[hist.length - DONCHIAN_N - 1];
  for (let i = hist.length - DONCHIAN_N; i < hist.length - 1; i++) {
    if (hist[i] > hi) hi = hist[i];
  }
  return hi;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const fresh = new Set(batch.bars.map((b) => b.symbol));

    // Catat harga isi dari fill yang dilaporkan batch ini: harga acuan
    // take-profit / stop-loss adalah harga isi pertama tiap posisi.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        if (!entryPx.has(fill.symbol)) {
          entryPx.set(fill.symbol, BigInt(fill.price));
          peak.set(fill.symbol, BigInt(fill.price));
        }
      } else {
        entryPx.delete(fill.symbol);
        peak.delete(fill.symbol);
      }
    }

    // Perbarui riwayat close + EMA hanya dari bar yang benar-benar datang.
    for (const bar of batch.bars) {
      const c = BigInt(bar.c);
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(c);
      closes.set(bar.symbol, hist);
      const prev = ema.get(bar.symbol);
      if (prev === undefined) {
        ema.set(bar.symbol, c);
      } else {
        // EMA = prev + (c - prev) * 2 / (N + 1), aritmetika integer eksak.
        ema.set(bar.symbol, prev + ((c - prev) * 2n) / BigInt(EMA_PERIOD + 1));
      }
      // Lacak peak hanya untuk simbol yang sedang dipegang.
      const held = state.positions.get(bar.symbol);
      if (held !== undefined) {
        const p = peak.get(bar.symbol);
        if (p === undefined || c > p) peak.set(bar.symbol, c);
      }
    }

    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    // Kas yang tersisa untuk beli di reply ini (hasil jual tidak mendanai
    // beli pada reply yang sama).
    let cashLeft = state.cash;
    let buysThisReply = 0;

    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const hist = closes.get(symbol);
      const close = state.close(symbol);
      const emaNow = ema.get(symbol);
      if (hist === undefined || close === null || emaNow === undefined) continue;
      // Butuh 60 close sebelumnya + close saat ini.
      if (hist.length < DONCHIAN_N + 1) continue;

      const held = state.positions.get(symbol);
      const hi = donchianHigh(hist);
      const then = hist[hist.length - DONCHIAN_N - 1];
      // Tren 60 bar >= +20 bps, tanpa pembagian (perkalian silang eksak).
      const trending = (close - then) * BPS >= BigInt(TREND_MIN_BPS) * then;
      const breakout = close > hi;

      if (held !== undefined) {
        const entry = entryPx.get(symbol) ?? close;
        const peakNow = peak.get(symbol) ?? close;
        // Jual: take-profit +120 bps, stop-loss -80 bps dari harga isi,
        // atau trailing stop 3% dari peak.
        const takeProfit = close * BPS >= entry * (BPS + BigInt(TAKE_PROFIT_BPS));
        const stopLoss = close * BPS < entry * (BPS - BigInt(STOP_LOSS_BPS));
        const trailHit = close * BPS < peakNow * (BPS - BigInt(TRAIL_STOP_BPS));
        if (takeProfit || stopLoss || trailHit) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          continue;
        }
        // Piramida: breakout baru + tren masih >= +20 bps + posisi < 40%.
        if (breakout && trending) {
          const valueNow = state.value(symbol, held.qty);
          const cap = (state.equity * BigInt(PYRAMID_MAX_VALUE_BPS)) / BPS;
          if (valueNow < cap) {
            let size = (state.equity * BigInt(PYRAMID_BPS)) / BPS;
            const room = state.weightRoom(symbol);
            if (size > room) size = room;
            if (size > cashLeft) size = cashLeft;
            if (size >= BigInt(state.hello.fees.min_notional_quote_units) && size > 0n) {
              orders.push({ side: 'buy', symbol, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
              cashLeft -= size;
              buysThisReply++;
            }
          }
        }
        continue;
      }

      // Beli: breakout Donchian high 60 bar + tren 60 bar >= +20 bps
      // + close di atas EMA 21.
      if (breakout && trending && close > emaNow) {
        if (state.positions.size + buysThisReply >= MAX_POSITIONS) continue;
        const room = state.weightRoom(symbol);
        let size = (state.equity * BigInt(ALLOC_BPS)) / BPS;
        if (size > room) size = room;
        if (size > cashLeft) size = cashLeft;
        if (size < BigInt(state.hello.fees.min_notional_quote_units)) continue;
        if (size <= 0n) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= size;
        buysThisReply++;
      }
    }

    return orders;
  },
});
