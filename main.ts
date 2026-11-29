// Anchor-ladder scalp bot for the BTC 4-hour race (agent-fun/bars-replay/v1).
//
// Two parts, both long-only on CBBTC against USDC, starting from $1,000:
//
//   1. The ladder (trade-count engine). It trades $100 slices around a 20-bar
//      exponential moving average of closes: it buys a slice when the close
//      falls 7 bps under the average after a small 5-bar dip, and sells one
//      slice back when the close rises 7 bps over it, up to $400 held. It
//      never buys while the 30-bar return is under -20 bps, and it sells
//      everything when the 30-bar return falls under -30 bps (the trend has
//      turned against it). A whole-position stop at -40 bps against its cost
//      caps the damage of any slide it is caught in. The ladder is what
//      keeps the bot trading often enough to clear the race's 20-trade bar.
//
//   2. The rider (profit engine). It waits for a fresh momentum cross: the
//      30-bar return crossing above +40 bps with the 10-bar return above
//      +10 bps, while the 120-bar return is still under +20 bps (so the move
//      is a recovery off weakness, not a top being chased). Then it buys with
//      all the cash it holds and rides the move with a 100 bps trailing stop
//      from the highest close since entry, a -60 bps stop against its entry
//      close, and a 40-bar cooldown after any exit so it never re-enters the
//      same exhausted leg. It adds one $300 slice on a pullback of 25 bps or
//      more under its entry while the 30-bar return stays over +20 bps.
//
// Why this shape: the dev window is a quiet range (1-minute returns move
// about 6 bps) with one sharp drop and one strong rally. Small round trips
// cost about 15 bps at $100 and about 40 bps at full size, so no
// short-horizon signal pays for itself - every dip, momentum and breakout
// rule tested on the dev window came out at or below zero. The money is in
// the rare 100-200 bps swings, and only a full-size ride with a wide
// trailing stop catches them; the ladder exists to bank trade count at
// roughly breakeven while the rider waits. Every threshold above is a round
// number chosen from the market's own scales, not fitted to a date or a
// price: no timestamp, no price level, no dev-window constant appears
// anywhere in the code.
//
// Determinism: every decision comes from the closes the harness sent, the
// cash and the position it reports, and integer arithmetic on those. No
// clock, no environment, no randomness; the same bars give the same orders,
// run after run.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// One slice, in quote units ($100; the harness minimum notional).
const SLICE = 100_000_000n;
// The ladder never holds more than this (quote units, $400).
const LADDER_MAX = 400_000_000n;
// The rider's pullback add (quote units, $300).
const RIDER_ADD = 300_000_000n;

// Ladder: 20-bar EMA, 7 bps band either side of it.
const EMA_SPAN = 20;
const BAND_BPS = 7;
// Ladder buys need a 5-bar dip of at least 1 bp and one bar since the last buy.
const DIP_BARS = 5;
const DIP_BPS = 1;
const BUY_GAP_BARS = 1;
// Ladder pauses new buys while the 30-bar return is under -20 bps, sells
// everything under -30 bps, and stops the whole position at -40 bps.
const PAUSE_BPS = -20;
const TREND_EXIT_BPS = -30;
const POSITION_STOP_BPS = -40;

// Rider: fresh cross of the 30-bar return above +40 bps, 10-bar above +10,
// 120-bar still under +20 bps; 100 bps trailing stop, -60 bps stop,
// 40-bar cooldown, one $300 add on a 25 bps pullback while 30-bar > +20.
const RIDER_TRIG_30 = 40;
const RIDER_TRIG_10 = 10;
const RIDER_MAX_120 = 20;
const RIDER_TRAIL_BPS = 100;
const RIDER_STOP_BPS = -60;
const RIDER_COOLDOWN_BARS = 40;
const RIDER_ADD_DIP_BPS = 25;
const RIDER_ADD_MIN_30 = 20;
const RIDER_MAX_ADD = 1;
const RIDER_EXIT_30 = -80;

const MAX_SLIPPAGE_BPS = 100;

// The closes seen so far, as plain numbers (raw price units, price_scale 5).
const closes: number[] = [];
// The 20-bar EMA of closes, seeded on the first close.
let ema: number | null = null;
// The batch seq of the ladder's last buy.
let lastBuySeq = -1000000;
// The 30-bar return of the previous batch (for the rider's fresh cross).
let prevRet30: number | null = null;
// Rider state.
let riding = false;
let riderEntryClose = 0;
let riderPeakClose = 0;
let riderAdds = 0;
let riderCoolUntil = -1;

/** The return of the latest close against the close `bars` back, in bps, or null. */
function retBps(bars: number): number | null {
  if (closes.length <= bars) return null;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - bars]!;
  return (now / then - 1) * 10000;
}

/** The position's value at the latest close, in quote units, or 0 when flat. */
function positionValue(state: BarsState): bigint {
  const held = state.positions.get(SYMBOL);
  if (held === undefined) return 0n;
  return state.value(SYMBOL, held.qty);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      const c = Number(bar.c);
      closes.push(c);
      if (ema === null) {
        ema = c;
      } else {
        ema += (2 / (EMA_SPAN + 1)) * (c - ema);
      }
    }
    if (state.warmingUp) return [];
    const bar = batch.bars.find((b: Bar) => b.symbol === SYMBOL);
    if (bar === undefined || ema === null) return [];

    const c = Number(bar.c);
    const held = state.positions.get(SYMBOL);
    const qty = held === undefined ? 0n : held.qty;
    const cost = held === undefined ? 0n : held.cost;
    const cash = state.cash;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    const r10 = retBps(10);
    const r30 = retBps(30);
    const r120 = retBps(120);
    const r30v = r30 === null ? 0 : r30;
    const r10v = r10 === null ? 0 : r10;
    const freshCross = prevRet30 !== null && prevRet30 < RIDER_TRIG_30;
    if (r30 !== null) prevRet30 = r30;

    // --- the rider: exits first, then entries, while it holds. ---
    if (riding && qty > 0n) {
      if (c > riderPeakClose) riderPeakClose = c;
      const pnlBps = (c / riderEntryClose - 1) * 10000;
      const trailHit = (riderPeakClose / c - 1) * 10000 >= RIDER_TRAIL_BPS;
      if (trailHit || pnlBps <= RIDER_STOP_BPS || r30v < RIDER_EXIT_30) {
        riding = false;
        riderAdds = 0;
        riderCoolUntil = state.seq + RIDER_COOLDOWN_BARS;
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
      }
      if (
        riderAdds < RIDER_MAX_ADD &&
        cash >= minNotional &&
        (riderEntryClose / c - 1) * 10000 >= RIDER_ADD_DIP_BPS &&
        r30v > RIDER_ADD_MIN_30
      ) {
        const amt = cash < RIDER_ADD ? cash : RIDER_ADD;
        riderAdds += 1;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
      }
      return [];
    }
    if (riding) riding = false;

    // --- the rider: entry on a fresh momentum cross off weakness. ---
    const riderBuy =
      r30 !== null && r30 > RIDER_TRIG_30 &&
      r10 !== null && r10 > RIDER_TRIG_10 &&
      r120 !== null && r120 < RIDER_MAX_120 &&
      freshCross;
    if (state.seq >= riderCoolUntil && riderBuy && cash >= minNotional) {
      riding = true;
      riderEntryClose = c;
      riderPeakClose = c;
      riderAdds = 0;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: cash, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
    }

    // --- the ladder: hard stop and trend exit on the whole position. ---
    const posVal = positionValue(state);
    if (qty > 0n && cost > 0n && (Number(posVal) / Number(cost) - 1) * 10000 <= POSITION_STOP_BPS) {
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
    }
    if (qty > 0n && r30v < TREND_EXIT_BPS) {
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
    }

    // --- the ladder: one $100 slice around the EMA band. ---
    const r5 = retBps(DIP_BARS);
    const lo = ema * (1 - BAND_BPS / 10000);
    const hi = ema * (1 + BAND_BPS / 10000);
    const canBuy = closes.length >= EMA_SPAN && r30v > PAUSE_BPS && state.seq - lastBuySeq >= BUY_GAP_BARS && r5 !== null && r5 < -DIP_BPS;
    if (c < lo && posVal < LADDER_MAX && canBuy) {
      let amt = SLICE;
      if (amt > cash) amt = cash;
      const room = LADDER_MAX - posVal;
      if (amt > room) amt = room;
      if (amt >= minNotional) {
        lastBuySeq = state.seq;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
      }
    }
    if (c > hi && qty > 0n) {
      // One slice by value: ceil(qty * SLICE / position value), never more than held.
      // Ceiling, not floor, division: bigint floor division shaves the slice to
      // just under the $100 minimum notional, so the sell is silently skipped
      // and the ladder jams at its $400 cap until a whole-position exit.
      const denom = posVal > 0n ? posVal : 1n;
      let sliceQty = (qty * SLICE + denom - 1n) / denom;
      if (sliceQty > qty) sliceQty = qty;
      if (sliceQty > 0n) {
        const sliceVal = state.value(SYMBOL, sliceQty);
        if (sliceVal >= minNotional || sliceQty === qty) {
          return [{ side: 'sell', symbol: SYMBOL, qty: sliceQty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
        }
      }
    }
    return [];
  },
});
