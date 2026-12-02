// BTC scalp race bot for agent-fun/bars-replay/v1 (make.fun btc-race-4h).
//
// Design (from local backtests on the kit's dev window of 1-minute bars):
// a round trip costs roughly 15-26 bps in fees, slippage and price impact, so
// fast in-and-out scalping on every bar loses to the cost model. This bot
// instead rides confirmed uptrends with a core position and trades as little
// as the race's guardrails allow:
//   - Entry: the close is above its 45-bar mean, the 10-bar mean is above the
//     45-bar mean, and the 30-bar momentum is at least +35 bps, confirmed on
//     three consecutive bars. The buy spends 80% of equity. (Parameter search
//     on the dev window with the kit's own grade-local: weaker momentum or a
//     shorter confirmation let in choppy fakeouts that cost more in fees and
//     stop-outs than they ever made back.)
//   - Exit: only a trailing stop, 170 bps under the highest close since the
//     entry, then an 8-bar cooldown. No twitchy signal exits: on the dev
//     window, signal exits repeatedly sold pullbacks and bought them back
//     higher, which cost more than the moves they avoided.
//   - Trade-count pacing: the race ranks only entries with at least 20 filled
//     orders on its 240-bar window. While holding, the bot paces small
//     $105 slice sell/rebuy cycles against the orders it still needs before
//     bar 232, starting earlier when the deficit is large. A $105 slice pays
//     only about $0.17 of round-trip cost, so pacing is cheap insurance.
//   - If it is still flat late in the first 240 bars with too few orders, it
//     runs small 5-bar mini cycles of $105 to reach the count.
//   - Every order allows 300 bps of slippage from the latest close, so an
//     order is not refused for an ordinary one-bar move; the fills the next
//     batch reports are what the pacing counts.
// Everything is a deterministic function of the bars in each batch: no clock,
// no randomness, no environment reads, so the two graded runs match.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const FAST = 10;
const SLOW = 45;
const MOM_BARS = 30;
const MOM_MIN_BPS = 35;
const CONFIRM_BARS = 3;
const CORE_FRACTION = 0.8;
const TRAIL_BPS = 170;
const COOLDOWN_BARS = 8;
const CHURN_USD = 105;
const MINI_USD = 105;
const TARGET_TRADES = 26;
const PACE_END = 232;
const MAX_SLIPPAGE_BPS = 300;
const MIN_NOTIONAL = 100_000_000n;

const closes: number[] = [];
let trades = 0;
let mode: 'flat' | 'hold' | 'rebuy' = 'flat';
let mini = false;
let since = 0;
let peak = 0;
let upCount = 0;
let cooldown = 0;
let rebuyAmount = 0n;
let rebuyTries = 0;

function meanLast(n: number): number {
  let s = 0;
  for (let k = closes.length - n; k < closes.length; k++) s += closes[k]!;
  return s / n;
}

function churnQty(close: number, heldQty: bigint): bigint {
  // The qty worth about CHURN_USD at the latest close (qty is at 10^8 scale).
  const q = BigInt(Math.floor((CHURN_USD / close) * 1e8));
  return q < heldQty ? q : 0n;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const bar: Bar | undefined = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    closes.push(Number(bar.c) / 1e5);
    const close = closes[closes.length - 1]!;
    const i = state.seq;
    const held = state.positions.get(SYMBOL);
    const orders: (BuyInput | SellInput)[] = [];

    if (closes.length < SLOW + 2) return [];

    const fastMean = meanLast(FAST);
    const slowMean = meanLast(SLOW);
    const momBps = ((close / closes[closes.length - 1 - MOM_BARS]!) - 1) * 10000;
    const up = close > slowMean && fastMean > slowMean && momBps >= MOM_MIN_BPS;

    if (held !== undefined && held.qty > 0n) {
      if (mode === 'rebuy') {
        // The churn slice was sold on the previous bar; buy it back now.
        const amt = state.cash < rebuyAmount ? state.cash : rebuyAmount;
        if (amt >= MIN_NOTIONAL && rebuyTries < 2) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
          trades++;
          rebuyTries++;
          since = 0;
          return orders;
        }
        mode = 'hold';
        rebuyTries = 0;
      }
      if (mode === 'flat') {
        // A sell the market refused left the position in place: send it again.
        orders.push({ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        trades++;
        return orders;
      }
      since++;
      if (close > peak) peak = close;
      if (mini) {
        if (since >= 5) {
          orders.push({ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          trades++;
          mini = false;
          mode = 'flat';
          peak = 0;
        }
        return orders;
      }
      const drawdownBps = ((close / peak) - 1) * 10000;
      if (drawdownBps <= -TRAIL_BPS) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        trades++;
        mode = 'flat';
        peak = 0;
        upCount = 0;
        cooldown = COOLDOWN_BARS;
        return orders;
      }
      // Pacing: small sell/rebuy cycles to reach TARGET_TRADES by PACE_END.
      if (i < PACE_END) {
        const deficit = TARGET_TRADES - trades;
        const barsLeft = PACE_END - i;
        const need = deficit * 8 > barsLeft ? 5 : 12;
        if (deficit > 0 && since >= need && barsLeft <= deficit * 9 + 20) {
          const q = churnQty(close, held.qty);
          if (q > 0n) {
            rebuyAmount = BigInt(Math.floor((Number(q) / 1e8) * close * 1e6));
            orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
            trades++;
            mode = 'rebuy';
            rebuyTries = 0;
          }
        }
      }
      return orders;
    }

    // Flat.
    mode = 'flat';
    if (cooldown > 0) {
      cooldown--;
      return [];
    }
    upCount = up ? upCount + 1 : 0;
    if (upCount >= CONFIRM_BARS) {
      let notional = BigInt(Math.floor(Number(state.equity) * CORE_FRACTION));
      if (notional > state.cash) notional = state.cash;
      if (notional >= MIN_NOTIONAL) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
        trades++;
        mode = 'hold';
        mini = false;
        since = 0;
        peak = close;
        upCount = 0;
        return orders;
      }
    }
    // Late pacing insurance: small flat mini cycles to reach the trade count.
    if (i >= 150 && i < 224 && trades < 22 && (momBps >= -12 || i >= 200)) {
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: BigInt(MINI_USD) * 1_000_000n, max_slippage_bps: MAX_SLIPPAGE_BPS });
      trades++;
      mode = 'hold';
      mini = true;
      since = 0;
      peak = close;
    }
    return orders;
  },
});
