// btc-race-24h-20261201-1800 — dip-buy mean reversion, two entry classes.
//
// Idea: cbBTC 1-minute closes mean-revert after sharp intraday dips, but a
// shallow dip in a falling market is a trap and a deep dip is usually a real
// washout. So there are two ways in, with different budgets and different
// patience, and one shared way out:
//
//   SHALLOW dip — RSI(14) crosses up through 35 while the close sits at
//     least 125 bps below the rolling 240-bar high. At most TWO such entries
//     per window, but the second one is earned: it only fires if the first
//     shallow trade closed at a profit. A losing shallow dip means the
//     market is falling, not bouncing, so the bot does not throw more cash
//     after it. A shallow entry gets only 240 bars: if it has not bounced
//     in four hours the thesis is dead and the bot steps aside.
//   DEEP dip — RSI(14) crosses up through 30 while the close sits at least
//     200 bps below the rolling 240-bar high. Up to TWO such entries, each
//     allowed 360 bars, because a 2% washout is the setup the strategy is
//     built for.
//   Either way the bot buys with its full cash balance, long only, one open
//   position, and exits on take-profit (+300 bps), stop-loss (150 bps for a
//   shallow entry, 100 bps for a deep one), mean reversion (close back above
//   the 240-bar SMA and at least 75 bps above cost), a time stop, or a
//   forced flat at bar 1380. At most 3 entries in total, at least 120 bars
//   between a sell fill and the next entry, no entry in the last 120 bars.
//
// Why two classes: on the 0200 dev window the v3 single-threshold bot
// (200 bps only) made +$12.95 but fired nothing at all on this window —
// this window never dips 200 bps below its 240-bar high — so it would fail
// the dev gate with $0. A single shallow threshold (125 bps) passes this
// window at +$20.26 but lost -$22.26 on the falling 0200 window. Capping
// the shallow class and only re-entering it after a winning shallow trade
// keeps this window's full gain while cutting the falling-window loss to a
// small profit. Checked with the exact-engine simulator on three dev
// windows (1800 / 0200 / 1130-0200):
//   +$20.26 / +$8.78 / -$3.60 (mean +$8.48); buy-and-hold on this window
//   nets +$22.75, so the bot deliberately trades less than holding — it
//   only trades dips, and sits in cash the rest of the time.
// Revision (v2, after grade-local v1: +$12.71, 2 trades, maxDD 44 bps):
//   v1 capped shallow entries at one, which left this window's second dip
//   (bar 1202, +$7.55 in the simulator) untraded. The winner-only second
//   shallow entry recovers it without changing the 0200 or 1130 windows at
//   all — on both, the first shallow trade lost, so the second never fires.
//
// Determinism: no clock, no environment, no randomness. Every decision is a
// pure function of the bars the harness has sent (hello, batch, orders, bar).

import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 150;
const MIN_NOTIONAL = 1000000n; // 1 USDC, in quote units (6 decimals)

// --- parameters (tuned on the dev windows above; re-grade before changing) ---
const P = {
  lookback: 240, // rolling-high and SMA window, bars
  rsiBars: 14,
  shallowRsi: 35, // shallow entry: RSI(14) cross-up level
  shallowDrop: 125, // shallow entry: bps below the rolling high
  shallowCap: 2, // at most this many shallow entries; the 2nd needs a winning 1st
  shallowSl: 150, // shallow entry stop-loss, bps below cost
  shallowHold: 240, // shallow entry time stop, bars
  deepRsi: 30, // deep entry: RSI(14) cross-up level
  deepDrop: 200, // deep entry: bps below the rolling high
  deepCap: 2, // at most this many deep entries per window
  deepSl: 100, // deep entry stop-loss, bps below cost
  deepHold: 360, // deep entry time stop, bars
  tp: 300, // take-profit, bps above cost (either class)
  meanMin: 75, // mean-reversion exit needs >= 75 bps above cost
  flatBy: 1380, // forced flat at this bar
  noEntryLast: 120, // no entry in the last 120 bars
  maxEntries: 3, // total entries per window, either class
  minGap: 120, // bars between a sell fill and the next entry
};

type EntryClass = 'shallow' | 'deep';

// --- indicator state (closes are plain numbers, price_scale 5) ---
const closes: number[] = [];
let smaSum = 0;
let prevClose: number | null = null;
const seedChanges: number[] = [];
let avgGain: number | null = null;
let avgLoss: number | null = null;
let prevRsi: number | null = null;

// --- trade state ---
let barIndex = -1; // scored-window bar counter (0-based); warm-up batches do not count
let entriesFilled = 0;
let shallowFilled = 0;
let deepFilled = 0;
let entryBar = -1; // bar on which the current position's buy was decided
let entryKind: EntryClass | null = null;
let entryCost = 0n; // notional the current position's buy spent (fill's notional)
let lastShallowWin = false; // the last closed shallow trade ended in profit
let lastSellBar = -1e9;
let pendingBuyBar = -1; // bar on which the outstanding buy was decided
let pendingBuyKind: EntryClass | null = null;

function sma240(): number | null {
  return closes.length < P.lookback ? null : smaSum / P.lookback;
}

function rsiNow(): number | null {
  if (avgGain === null || avgLoss === null) return null;
  const total = avgGain + avgLoss;
  return total === 0 ? 50 : (100 * avgGain) / total;
}

function high240(): number | null {
  if (closes.length === 0) return null;
  let hi = -Infinity;
  const from = Math.max(0, closes.length - P.lookback);
  for (let i = from; i < closes.length; i++) {
    const v = closes[i];
    if (v !== undefined && v > hi) hi = v;
  }
  return hi;
}

function pushClose(c: number): void {
  closes.push(c);
  smaSum += c;
  if (closes.length > P.lookback) {
    const dropped = closes[closes.length - P.lookback - 1];
    if (dropped !== undefined) smaSum -= dropped;
  }
  if (prevClose !== null) {
    const change = c - prevClose;
    if (avgGain === null || avgLoss === null) {
      seedChanges.push(change);
      if (seedChanges.length === P.rsiBars) {
        let g = 0;
        let l = 0;
        for (const x of seedChanges) {
          if (x > 0) g += x;
          else l -= x;
        }
        avgGain = g / P.rsiBars;
        avgLoss = l / P.rsiBars;
      }
    } else {
      const up = change > 0 ? change : 0;
      const down = change < 0 ? -change : 0;
      avgGain = (avgGain * (P.rsiBars - 1) + up) / P.rsiBars;
      avgLoss = (avgLoss * (P.rsiBars - 1) + down) / P.rsiBars;
    }
  }
  prevClose = c;
}

// Exit when any of these holds. The stop-loss and the time stop depend on
// which class the current position entered as; the rest are shared.
function shouldExit(value: bigint, cost: bigint, close: bigint): boolean {
  const mean = sma240();
  const slBps = entryKind === 'shallow' ? P.shallowSl : P.deepSl;
  const holdBars = entryKind === 'shallow' ? P.shallowHold : P.deepHold;
  const tp = value * 10000n >= cost * BigInt(10000 + P.tp);
  const sl = value * 10000n <= cost * BigInt(10000 - slBps);
  const meanReverted =
    mean !== null &&
    close >= BigInt(Math.floor(mean)) &&
    value * 10000n >= cost * BigInt(10000 + P.meanMin);
  const timeStop = entryBar >= 0 && barIndex - entryBar >= holdBars;
  const forceFlat = barIndex >= P.flatBy;
  return tp || sl || meanReverted || timeStop || forceFlat;
}

// Which entry class, if any, fires on this bar? The deep signal is checked
// first: a cross up through 30 is also a cross up through 35, and a 200 bps
// dip is also a 125 bps dip, so without the order the deep setup would be
// misclassified as shallow and spend the shallow budget. `prev` is the
// previous bar's RSI and `cur` this bar's; both are passed in because the
// caller updates the stored RSI before deciding.
function entrySignal(close: bigint, prev: number | null, cur: number | null): EntryClass | null {
  if (cur === null || prev === null) return null;
  const hi = high240();
  if (hi === null) return null;
  const dipBps = ((BigInt(Math.floor(hi)) - close) * 10000n) / BigInt(Math.floor(hi));
  const crossedDeep = prev < P.deepRsi && cur >= P.deepRsi;
  const crossedShallow = prev < P.shallowRsi && cur >= P.shallowRsi;
  if (crossedDeep && dipBps >= BigInt(P.deepDrop) && deepFilled < P.deepCap) return 'deep';
  // A second shallow entry is earned, not automatic: it only fires when
  // the first shallow trade closed at a profit.
  const shallowAllowed =
    shallowFilled < P.shallowCap && (shallowFilled === 0 || lastShallowWin);
  if (crossedShallow && dipBps >= BigInt(P.shallowDrop) && shallowAllowed) {
    return 'shallow';
  }
  return null;
}

await runBars({
  onBatch(state, batch) {
    // 1. Fold in the fills of the orders decided on the previous batch.
    //    A rejected buy clears the pending decision so it can never be
    //    attributed to a later fill; a sell fill restarts the entry gap.
    let sawSellFill = false;
    for (const f of batch.fills) {
      if (f.status === 'rejected' && f.side === 'buy' && f.client_id === `b${pendingBuyBar}`) {
        pendingBuyBar = -1;
        pendingBuyKind = null;
      }
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        if (f.side === 'buy') {
          entriesFilled++;
          if (pendingBuyKind === 'shallow') shallowFilled++;
          if (pendingBuyKind === 'deep') deepFilled++;
          entryBar = pendingBuyBar;
          entryKind = pendingBuyKind;
          entryCost = BigInt(f.notional_quote_units);
          pendingBuyBar = -1;
          pendingBuyKind = null;
        } else {
          // A sell fill's notional is its net proceeds (fee already taken
          // out by the replay), so it compares directly with the buy's cost.
          if (entryKind === 'shallow') {
            lastShallowWin = BigInt(f.notional_quote_units) > entryCost;
          }
          sawSellFill = true;
        }
      }
    }

    // 2. This batch's bar. CBBTC is absent from the batch when the recorder
    //    took no sample that minute: no new close to learn from, no bar to
    //    trade on, so skip the decision (the bar counter does not advance).
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) {
      if (sawSellFill && !state.positions.has(SYMBOL)) lastSellBar = barIndex;
      return [];
    }
    if (!state.warmingUp) barIndex++;
    pushClose(Number(bar.c));

    const close = BigInt(bar.c);
    const pos = state.positions.get(SYMBOL);
    const held = pos !== undefined && pos.qty > 0n;
    if (sawSellFill && !held) lastSellBar = barIndex;

    const curRsi = rsiNow();
    const prevRsiBefore = prevRsi;
    prevRsi = curRsi;

    if (state.warmingUp) return [];

    // 3. Exit logic while holding.
    if (held) {
      const qty = pos.qty;
      const cost = pos.cost;
      const value = state.value(SYMBOL, qty, close);
      if (shouldExit(value, cost, close)) {
        return [
          {
            side: 'sell',
            symbol: SYMBOL,
            qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: `s${barIndex}`,
          } satisfies SellInput,
        ];
      }
      return [];
    }

    // 4. Entry guards, then the dip-buy signal.
    if (entriesFilled >= P.maxEntries) return [];
    if (barIndex >= 1440 - P.noEntryLast) return [];
    if (barIndex - lastSellBar < P.minGap) return [];
    const kind = entrySignal(close, prevRsiBefore, curRsi);
    if (kind === null) return [];
    if (state.cash < MIN_NOTIONAL) return [];
    pendingBuyBar = barIndex;
    pendingBuyKind = kind;
    return [
      {
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: state.cash,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: `b${barIndex}`,
      } satisfies BuyInput,
    ];
  },
});
