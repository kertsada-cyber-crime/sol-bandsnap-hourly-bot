// BandSnap — Hourly Solana Trading Bot Sprint (bars-replay/v1).
//
// A Bollinger-band snap-back bot with a Donchian breakout leg, written for
// a market that grinds down with small bounces. The dev window falls
// -8.7% (buy-and-hold -$869), so the bot spends most of its time in cash
// and only buys when a symbol is stretched far below its own recent
// range, exiting fast when it snaps back. A small breakout leg fires
// only when a symbol breaks out of its 12-bar range with healthy
// momentum, as insurance for a rising final window.
//
//   Dip leg: %b (Bollinger 20, 2 sigma) <= -0.05 and Wilder RSI(10) <= 28
//     -> buy 15% of equity (max 4 dip positions).
//     Scale-in once (+7.5% of equity) if %b <= -0.3 and RSI(10) <= 22.
//     Exit the whole position when %b >= 0.6 (snap-back done), at
//     +1.2% over cost, at -2.0% under cost, or after 18 bars.
//   Momentum leg: close breaks above the prior 12-bar Donchian high,
//     the equal-weight index is up >1% over 12 bars, and RSI(10) is
//     50..75 -> buy 10% of equity (max 2 positions).
//     Exit at +2.0%, -2.0%, after 12 bars, or when the close falls
//     below the Donchian mid.
//
// Everything is deterministic: every decision comes from the bars and
// the fills the harness sends (closes, Bollinger %b, Wilder RSI,
// Donchian range). No clock, no environment, no randomness. Orders
// decided on bar k fill at bar k+1's open; a sell's proceeds never fund
// a buy in the same reply, so buys are sized from cash on hand only.

import {
  BPS,
  runBars,
  type BarsState,
  type Batch,
  type BuyInput,
  type OrderInput,
} from './vendor/makefun-bars.ts';

type Leg = 'dip' | 'mom';

const BB_LEN = 20;
const BB_SIGMA = 2;
const RSI_LEN = 10;
const DON_LEN = 12;
const DIP_PCTB_MAX = -0.05;
const DIP_RSI_MAX = 28;
const DIP_SIZE_PCT = 150; // 15.0% of equity per dip entry (tenths of a percent)
const DIP_TAKE_NUM = 1012n; // +1.2% over cost
const DIP_STOP_NUM = 980n; // -2.0% under cost
const DIP_EXIT_PCTB = 0.6;
const DIP_MAX_HOLD = 18;
const SCALE_PCTB_MAX = -0.3;
const SCALE_RSI_MAX = 22;
const SCALE_SIZE_PCT = 75; // 7.5% of equity, tenths of a percent
const MOM_RSI_MIN = 50;
const MOM_RSI_MAX = 75;
const MOM_SIZE_PCT = 100; // 10.0% of equity per momentum entry (tenths of a percent)
const MOM_TAKE_NUM = 1020n; // +2.0%
const MOM_STOP_NUM = 980n; // -2.0%
const MOM_MAX_HOLD = 12;
const MAX_DIP = 4;
const MAX_MOM = 2;
const SLIPPAGE_CAP_BPS = 10_000;

/** Closes per symbol in USDC (float), oldest first. */
const closes = new Map<string, number[]>();
/** Price scale per symbol, from hello. */
const scales = new Map<string, number>();
/** Which leg opened each held position. */
const legOf = new Map<string, Leg>();
/** Batch seq at which each held position's buy filled. */
const openedAt = new Map<string, number>();
/** Leg of each buy sent last batch, awaiting its fill. */
const awaitingFill = new Map<string, Leg>();
/** Dip positions that already took their one scale-in buy. */
const scaledIn = new Set<string>();

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  if (bar === undefined) return null;
  const scale = scales.get(symbol) ?? 0;
  return Number(bar.c) / 10 ** scale;
}

/** Wilder RSI over the closes so far; null until RSI_LEN+1 closes exist. */
function rsi(closesSoFar: readonly number[]): number | null {
  if (closesSoFar.length < RSI_LEN + 1) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= RSI_LEN; i++) {
    const d = closesSoFar[i] - closesSoFar[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  let avgGain = gain / RSI_LEN;
  let avgLoss = loss / RSI_LEN;
  for (let i = RSI_LEN + 1; i < closesSoFar.length; i++) {
    const d = closesSoFar[i] - closesSoFar[i - 1];
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    avgGain = (avgGain * (RSI_LEN - 1) + g) / RSI_LEN;
    avgLoss = (avgLoss * (RSI_LEN - 1) + l) / RSI_LEN;
  }
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

/** Bollinger %b of the latest close; null until BB_LEN closes exist. */
function pctb(closesSoFar: readonly number[]): number | null {
  if (closesSoFar.length < BB_LEN) return null;
  const window = closesSoFar.slice(-BB_LEN);
  const mean = window.reduce((a, b) => a + b, 0) / BB_LEN;
  const variance = window.reduce((a, b) => a + (b - mean) * (b - mean), 0) / BB_LEN;
  const sd = Math.sqrt(variance);
  if (sd === 0) return 0.5;
  const upper = mean + BB_SIGMA * sd;
  const lower = mean - BB_SIGMA * sd;
  return (closesSoFar[closesSoFar.length - 1] - lower) / (upper - lower);
}

/** Equal-weight index (mean of close / first close), one value per batch. */
const indexSeries: number[] = [];

/** Donchian high/low of the closes before the latest one; null until DON_LEN exist. */
function donchianPrior(closesSoFar: readonly number[]): { high: number; low: number } | null {
  if (closesSoFar.length < DON_LEN + 1) return null;
  const prior = closesSoFar.slice(-DON_LEN - 1, -1);
  return { high: Math.max(...prior), low: Math.min(...prior) };
}

function countLeg(leg: Leg): number {
  let n = 0;
  for (const v of legOf.values()) if (v === leg) n++;
  return n;
}

await runBars({
  onHello(state) {
    for (const s of state.hello.symbols) scales.set(s.symbol, s.price_scale);
  },
  onBatch(state, batch) {
    // Fold fills first: a buy that filled opens a position under its leg.
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy') {
        const leg = awaitingFill.get(f.symbol);
        if (leg !== undefined) {
          legOf.set(f.symbol, leg);
          openedAt.set(f.symbol, batch.seq);
          awaitingFill.delete(f.symbol);
        }
      } else if (f.status === 'filled' && f.side === 'sell') {
        legOf.delete(f.symbol);
        openedAt.delete(f.symbol);
        scaledIn.delete(f.symbol);
      }
    }
    // Record closes + index.
    for (const { symbol } of state.hello.symbols) {
      const arr = closes.get(symbol) ?? [];
      const p = priceOf(state, symbol);
      if (p !== null) arr.push(p);
      closes.set(symbol, arr);
    }
    {
      let sum = 0;
      let n = 0;
      for (const { symbol } of state.hello.symbols) {
        const arr = closes.get(symbol) ?? [];
        if (arr.length > 0 && arr[0] !== 0) {
          sum += arr[arr.length - 1] / arr[0];
          n++;
        }
      }
      if (n > 0) indexSeries.push(sum / n);
    }
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const soldNow = new Set<string>();

    // --- Exits ---------------------------------------------------------
    for (const [symbol, pos] of state.positions) {
      const leg = legOf.get(symbol);
      if (leg === undefined) continue; // position opened before we tracked it; leave it
      const arr = closes.get(symbol) ?? [];
      const close = arr[arr.length - 1];
      if (close === undefined) continue;
      const value = state.value(symbol, pos.qty);
      const cost = pos.cost;
      const held = batch.seq - (openedAt.get(symbol) ?? batch.seq);
      let exit = false;
      if (leg === 'dip') {
        const b = pctb(arr);
        if (b !== null && b >= DIP_EXIT_PCTB) exit = true;
        if (value * 1000n >= cost * DIP_TAKE_NUM) exit = true;
        if (value * 1000n <= cost * DIP_STOP_NUM) exit = true;
        if (held >= DIP_MAX_HOLD) exit = true;
      } else {
        const d = donchianPrior(arr);
        if (d !== null && close < (d.high + d.low) / 2) exit = true;
        if (value * 1000n >= cost * MOM_TAKE_NUM) exit = true;
        if (value * 1000n <= cost * MOM_STOP_NUM) exit = true;
        if (held >= MOM_MAX_HOLD) exit = true;
      }
      if (exit) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_CAP_BPS });
        soldNow.add(symbol);
      }
    }

    // --- Scale-ins (dip only) ------------------------------------------
    const scaleIns: { symbol: string; leg: Leg; sizePct: number }[] = [];
    for (const [symbol] of state.positions) {
      if (soldNow.has(symbol)) continue;
      if (legOf.get(symbol) !== 'dip' || scaledIn.has(symbol)) continue;
      const arr = closes.get(symbol) ?? [];
      const b = pctb(arr);
      const r = rsi(arr);
      if (b === null || r === null) continue;
      if (b <= SCALE_PCTB_MAX && r <= SCALE_RSI_MAX) {
        scaleIns.push({ symbol, leg: 'dip', sizePct: SCALE_SIZE_PCT });
        scaledIn.add(symbol);
      }
    }

    // --- Entries --------------------------------------------------------
    const entries: { symbol: string; leg: Leg; sizePct: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (state.positions.has(symbol) || soldNow.has(symbol)) continue;
      const arr = closes.get(symbol) ?? [];
      const close = arr[arr.length - 1];
      if (close === undefined) continue;
      const b = pctb(arr);
      const r = rsi(arr);
      if (b === null || r === null) continue;
      if (b <= DIP_PCTB_MAX && r <= DIP_RSI_MAX && countLeg('dip') + entries.filter((e) => e.leg === 'dip').length < MAX_DIP) {
        entries.push({ symbol, leg: 'dip', sizePct: DIP_SIZE_PCT });
        continue;
      }
      const d = donchianPrior(arr);
      const idxNow = indexSeries[indexSeries.length - 1] ?? 1;
      const idxThen = indexSeries.length > 12 ? indexSeries[indexSeries.length - 13] ?? 1 : 1;
      const indexRising = indexSeries.length > 12 && idxNow > idxThen * 1.01;
      if (
        d !== null &&
        indexRising &&
        close > d.high &&
        r >= MOM_RSI_MIN &&
        r <= MOM_RSI_MAX &&
        countLeg('mom') + entries.filter((e) => e.leg === 'mom').length < MAX_MOM
      ) {
        entries.push({ symbol, leg: 'mom', sizePct: MOM_SIZE_PCT });
      }
    }

    // --- Sizing: split cash on hand evenly over this batch's buys -------
    const buys: BuyInput[] = [];
    const allBuys = [...scaleIns, ...entries];
    if (allBuys.length > 0 && state.cash > 0n) {
      const perBuy = state.cash / BigInt(allBuys.length);
      for (const b of allBuys) {
        // sizePct is in tenths of a percent: 150 = 15.0% of equity.
        const want = (BigInt(b.sizePct) * state.equity) / 1000n;
        const room = state.weightRoom(b.symbol);
        let amount = want < perBuy ? want : perBuy;
        if (amount > room) amount = room;
        if (amount < BigInt(state.hello.fees.min_notional_quote_units)) continue;
        buys.push({ side: 'buy', symbol: b.symbol, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_CAP_BPS });
        awaitingFill.set(b.symbol, b.leg);
      }
    }
    return [...orders, ...buys];
  },
});
