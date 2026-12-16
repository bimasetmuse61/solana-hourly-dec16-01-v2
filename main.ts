// Kestrel Hourly Rotation v2 — concentrated, regime-aware momentum for 1h Solana bars.
//
// Buy-and-hold owns all seven symbols at full size throughout. This bot tries to beat it by
// holding cash in a falling tape, concentrating in the strongest symbols when the tape is
// flat, widening only when the median symbol is clearly rising, and cutting a position
// quickly once its own trend breaks. Long only, deterministic, no network, no paid APIs.
//
// Per symbol, from its own closes only:
//   score = ret(6h) + 0.5 * ret(18h) - 1.5 * stdev(last <=12 hourly returns)
//   EMA(4) vs EMA(12), seeded at the first close (no warm-up needed in a 72-bar window)
// Regime = median ret(6h) across the universe; it sets slot count (2/3/4) and stake
// scale (30%-100% of the slot size).
// Entry: unheld, >=3 closes, score over threshold, EMA(4) > EMA(12), ret(3h) > 0, >=6 bars
//   since last sale of that symbol, ranked by score. In a falling regime (median ret(6h)
//   <= -1%) only an exceptional score (>2%) may enter.
// Exit whole position: -3.5% vs cost, -4.5% from peak close since entry, EMA break with
//   ret(6h) < -0.5%, ret(6h) < -2%, or +12% gain with ret(3h) < 0.
// Guardrail (>=8 trades): thresholds relax late if fills are short, and from bar 40 a
//   small rotation trade (best unheld at 10% of equity, else sell weakest held) runs
//   every 4 bars until the count is safe.
// Sizing: 24/20/16/12% of equity by rank times regime factor, capped by harness weight
//   room and unspent cash; slippage cap 150 bps; skip buys with modelled impact >50 bps.

import { runBars, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SLIPPAGE_BPS = 150;
const SLOT_BPS = [2400, 2000, 1600, 1200];
const COOLDOWN = 6;

interface Track { closes: number[]; fast: number; slow: number; peak: number; soldAt: number }
const tracks = new Map<string, Track>();
let fills = 0;

function track(symbol: string, close: number): Track {
  let t = tracks.get(symbol);
  if (!t) { t = { closes: [], fast: close, slow: close, peak: close, soldAt: -1000 }; tracks.set(symbol, t); }
  return t;
}
function ret(t: Track, bars: number): number {
  const h = t.closes;
  if (h.length < 2) return 0;
  const from = h[Math.max(0, h.length - 1 - bars)];
  return from > 0 ? h[h.length - 1] / from - 1 : 0;
}
function score(t: Track): number {
  const h = t.closes;
  const rs: number[] = [];
  for (let i = Math.max(1, h.length - 12); i < h.length; i++) if (h[i - 1] > 0) rs.push(h[i] / h[i - 1] - 1);
  let vol = 0.01;
  if (rs.length > 2) {
    const mean = rs.reduce((a, x) => a + x, 0) / rs.length;
    vol = Math.sqrt(rs.reduce((a, x) => a + (x - mean) * (x - mean), 0) / rs.length);
  }
  return ret(t, 6) + 0.5 * ret(t, 18) - 1.5 * vol;
}
function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}
const byScoreDesc = (scores: Map<string, number>) => (a: string, b: string) =>
  scores.get(b)! - scores.get(a)! || (a < b ? -1 : 1);

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled') fills++;
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      const close = Number(bar.c);
      if (!Number.isFinite(close) || close <= 0) continue;
      const t = track(bar.symbol, close);
      if (t.closes.length > 0) {
        t.fast += (2 / 5) * (close - t.fast);
        t.slow += (2 / 13) * (close - t.slow);
      }
      t.closes.push(close);
      if (state.positions.has(bar.symbol) && close > t.peak) t.peak = close;
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];

    const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => tracks.has(s));
    const scores = new Map(symbols.map((s) => [s, score(tracks.get(s)!)]));
    const regime = median(symbols.map((s) => ret(tracks.get(s)!, 6)));
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // Exits first.
    const sells: SellInput[] = [];
    const selling = new Set<string>();
    for (const sym of symbols) {
      const held = state.positions.get(sym);
      if (!held || !fresh.has(sym)) continue;
      const t = tracks.get(sym)!;
      const close = t.closes[t.closes.length - 1];
      const value = state.value(sym, held.qty);
      const exit =
        value * 1000n < held.cost * 965n ||
        close < t.peak * 0.955 ||
        (t.fast < t.slow && ret(t, 6) < -0.005) ||
        ret(t, 6) < -0.02 ||
        (value * 100n > held.cost * 112n && ret(t, 3) < 0);
      if (exit) {
        sells.push({ side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: SLIPPAGE_BPS });
        selling.add(sym);
        t.soldAt = state.seq;
        t.peak = close;
      }
    }
    const orders: OrderInput[] = sells.slice(0, state.hello.caps.max_orders_per_bar);

    // Entries.
    const slots = regime > 0.015 ? 4 : regime > 0.003 ? 3 : 2;
    const expo = regime > 0.01 ? 1.0 : regime > 0 ? 0.85 : regime > -0.01 ? 0.55 : 0.3;
    let threshold = 0.008;
    if (state.seq >= 30 && fills < 4) threshold = 0.0;
    if (state.seq >= 48 && fills < 8) threshold = -0.01;

    const candidates = symbols.filter((sym) => {
      const t = tracks.get(sym)!;
      return !state.positions.has(sym) && !selling.has(sym) && fresh.has(sym)
        && t.closes.length >= 3 && scores.get(sym)! > threshold
        && t.fast > t.slow && ret(t, 3) > 0
        && state.seq - t.soldAt >= COOLDOWN
        && (regime > -0.01 || scores.get(sym)! > 0.02);
    }).sort(byScoreDesc(scores));

    let room = slots - state.positions.size + selling.size;
    let cashLeft = state.cash;
    let rank = 0;
    for (const sym of candidates) {
      if (room <= 0 || orders.length >= state.hello.caps.max_orders_per_bar) break;
      const slotBps = BigInt(Math.round(SLOT_BPS[Math.min(rank, SLOT_BPS.length - 1)] * expo));
      rank++;
      let amount = (state.equity * slotBps) / 10000n;
      const weightRoom = state.weightRoom(sym);
      if (amount > weightRoom) amount = weightRoom;
      const cashCap = (cashLeft * 98n) / 100n;
      if (amount > cashCap) amount = cashCap;
      if (amount < minNotional) continue;
      const impact = state.impactBps(sym, amount);
      if (impact !== null && impact > 50n) continue;
      const buy: BuyInput = { side: 'buy', symbol: sym, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_BPS };
      orders.push(buy);
      cashLeft -= amount;
      room--;
      const t = tracks.get(sym)!;
      t.peak = t.closes[t.closes.length - 1];
    }

    // Minimum-trades guardrail rotation.
    if (orders.length === 0 && state.seq >= 40 && state.seq % 4 === 0 && fills < 8 && symbols.length > 0) {
      const unheld = symbols.filter((s) => !state.positions.has(s) && fresh.has(s)).sort(byScoreDesc(scores));
      if (unheld.length > 0) {
        let amount = state.equity / 10n;
        const weightRoom = state.weightRoom(unheld[0]);
        if (amount > weightRoom) amount = weightRoom;
        const cashCap = (state.cash * 90n) / 100n;
        if (amount > cashCap) amount = cashCap;
        if (amount >= minNotional) {
          orders.push({ side: 'buy', symbol: unheld[0], notional_quote_units: amount, max_slippage_bps: SLIPPAGE_BPS });
          const t = tracks.get(unheld[0])!;
          t.peak = t.closes[t.closes.length - 1];
        }
      } else {
        const heldSyms = symbols.filter((s) => state.positions.has(s))
          .sort((a, b) => scores.get(a)! - scores.get(b)! || (a < b ? -1 : 1));
        if (heldSyms.length > 0) {
          const sym = heldSyms[0];
          orders.push({ side: 'sell', symbol: sym, qty: state.positions.get(sym)!.qty, max_slippage_bps: SLIPPAGE_BPS });
          tracks.get(sym)!.soldAt = state.seq;
        }
      }
    }
    return orders;
  },
});
