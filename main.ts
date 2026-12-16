// Median-gated relative strength for hourly Solana bars (bars-replay/v1).
//
// Idea: over a 72-hour forward window the expensive mistake is holding a
// falling universe just to stay invested, because the prize bar is beating
// buy-and-hold, not being fully exposed. So this bot only takes real size
// when the typical symbol is actually rising, and otherwise sits in cash.
//
//   - Every batch (hello, then one batch per bar) appends closes to a short
//     per-symbol history. Warm-up bars build history but never trade, and
//     neither does the first lookback window: with no trailing signal yet,
//     an unconditional toe-hold is just buy-and-hold beta plus fees, so
//     the bot waits in cash for its first ranking instead.
//   - From tradable bar 18, every 6 bars it ranks symbols by trailing 18h
//     return. If the median return does not clear a 0.5% hurdle (roughly
//     round-trip fees, slippage and impact, plus noise), targets go to
//     zero (all cash). Otherwise it equal-weights the strongest symbols
//     with a positive return, at most six, never above the 25% weight cap.
//   - A 3%-of-equity anti-churn band skips small adjustments, so a
//     rotation only trades when the target really moved; full exits are
//     never skipped. Buys that cannot be funded until sell proceeds land
//     are remembered as a pending rotation and finished on the next bar.
//   - Guardrail insurance: if fewer than 8 trades have filled by tradable
//     bar 61, it buys 1% of equity in each symbol; a last check at bar 68
//     sells small positions if the count is still short.
//
// Everything is deterministic: fixed constants, symbol-name tie-breaks, no
// network, no randomness, no clock. Orders are plain buy/sell inputs; the
// vendored SDK speaks the line protocol and assigns client ids.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 18; // bars of trailing return used for ranking
const REBALANCE_EVERY = 6; // bars between rotations
const MAX_HOLDINGS = 6; // strongest symbols held at once
const GATE = 0.005; // median 18h return must clear fees plus noise to hold anything
const BAND = 0.03; // anti-churn band, as a fraction of equity
const BUY_SLIPPAGE_BPS = 1000; // refuse a buy that gaps more than 10%
const SELL_SLIPPAGE_BPS = 10000; // exits always go through
const MIN_TRADES = 8; // guardrail floor the top-ups protect

const closes = new Map<string, number[]>();
let tradableBars = 0; // batches seen after warm-up; current bar is this - 1
let filledTrades = 0;
let guardrailToppedUp = false;
let guardrailFinished = false;
let pendingTargets: Map<string, number> | null = null;

function recordCloses(state: BarsState): void {
  for (const [symbol, bar] of state.latest) {
    // Only append when this batch actually carried a fresh bar for the
    // symbol; latest can hold a stale bar across a gap.
    if (bar.t !== state.t) continue;
    const history = closes.get(symbol) ?? [];
    history.push(Number(bar.c));
    if (history.length > LOOKBACK + 2) history.shift();
    closes.set(symbol, history);
  }
}

function trailingReturn(symbol: string): number | null {
  const history = closes.get(symbol);
  if (history === undefined || history.length <= LOOKBACK) return null;
  const past = history[history.length - 1 - LOOKBACK];
  const now = history[history.length - 1];
  if (!(past > 0) || !(now > 0)) return null;
  return now / past - 1;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function rotationTargets(state: BarsState): Map<string, number> | null {
  const scored: { symbol: string; ret: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const ret = trailingReturn(symbol);
    if (ret !== null) scored.push({ symbol, ret });
  }
  if (scored.length === 0) return null;
  const targets = new Map<string, number>();
  for (const { symbol } of state.hello.symbols) targets.set(symbol, 0);
  if (median(scored.map((s) => s.ret)) <= GATE) return targets;
  const ranked = scored
    .filter((s) => s.ret > 0)
    .sort((a, b) => b.ret - a.ret || (a.symbol < b.symbol ? -1 : 1))
    .slice(0, MAX_HOLDINGS);
  if (ranked.length === 0) return targets;
  const cap = state.hello.caps.max_weight_bps / 10000;
  const weight = Math.min(cap, 1 / ranked.length);
  for (const { symbol } of ranked) targets.set(symbol, weight);
  return targets;
}

// Turn target weights into orders. Sells go first; buys are limited to the
// cash on hand, and any material shortfall is parked as a pending rotation
// so the next bar can spend the sell proceeds once they settle.
function ordersForTargets(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  if (!(equity > 0)) return orders;
  const currentValue = new Map<string, number>();
  for (const { symbol } of state.hello.symbols) {
    const qty = state.positions.get(symbol)?.qty ?? 0n;
    currentValue.set(symbol, Number(state.value(symbol, qty)));
  }
  for (const [symbol, target] of targets) {
    const held = state.positions.get(symbol);
    if (held === undefined || held.qty === 0n) continue;
    const value = currentValue.get(symbol) ?? 0;
    const targetValue = target * equity;
    if (target > 0 && value - targetValue < BAND * equity) continue;
    if (value <= targetValue) continue;
    let qty: bigint;
    if (target === 0) {
      qty = held.qty;
    } else {
      const fractionBps = BigInt(Math.floor(((value - targetValue) / value) * 10000));
      qty = (held.qty * fractionBps) / 10000n;
    }
    if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
  }
  let cashLeft = state.cash;
  let shortfall = 0;
  for (const [symbol, target] of targets) {
    if (target <= 0) continue;
    const value = currentValue.get(symbol) ?? 0;
    const desired = target * equity - value;
    // The band damps adjustments to a held position; a fresh entry is a
    // decision, not churn, so it is never band-blocked.
    if (value > 0 && desired < BAND * equity) continue;
    if (desired <= 0) continue;
    const room = state.weightRoom(symbol);
    let spend = BigInt(Math.floor(desired));
    if (spend > room) spend = room;
    if (spend > cashLeft) {
      shortfall += Number(spend - cashLeft);
      spend = cashLeft;
    }
    if (spend < minNotional) {
      if (desired > BAND * equity) shortfall += desired;
      continue;
    }
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: BUY_SLIPPAGE_BPS });
    cashLeft -= spend;
  }
  pendingTargets = shortfall > 0.01 * equity ? targets : null;
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

function guardrailBuys(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cashLeft = state.cash;
  for (const { symbol } of state.hello.symbols) {
    if (state.close(symbol) === null) continue;
    let spend = BigInt(Math.floor(0.01 * equity));
    const room = state.weightRoom(symbol);
    if (spend > room) spend = room;
    if (spend > cashLeft) spend = cashLeft;
    if (spend < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: BUY_SLIPPAGE_BPS });
    cashLeft -= spend;
  }
  return orders;
}

function guardrailSells(state: BarsState): OrderInput[] {
  const needed = MIN_TRADES - filledTrades;
  if (needed <= 0) return [];
  const held = [...state.positions.entries()]
    .filter(([, p]) => p.qty > 0n)
    .map(([symbol, p]) => ({ symbol, qty: p.qty, value: Number(state.value(symbol, p.qty)) }))
    .sort((a, b) => a.value - b.value || (a.symbol < b.symbol ? -1 : 1));
  return held
    .slice(0, needed)
    .map(({ symbol, qty }): OrderInput => ({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS }));
}

await runBars({
  onBatch(state, batch) {
    recordCloses(state);
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades += 1;
    if (state.warmingUp) return [];
    const bar = tradableBars;
    tradableBars += 1;

    if (bar >= LOOKBACK && (bar - LOOKBACK) % REBALANCE_EVERY === 0) {
      const targets = rotationTargets(state);
      if (targets !== null) return ordersForTargets(state, targets);
    }
    if (pendingTargets !== null) {
      const targets = pendingTargets;
      pendingTargets = null;
      return ordersForTargets(state, targets);
    }
    if (bar === 61 && !guardrailToppedUp && filledTrades < MIN_TRADES) {
      guardrailToppedUp = true;
      return guardrailBuys(state);
    }
    if (bar === 68 && !guardrailFinished && filledTrades < MIN_TRADES) {
      guardrailFinished = true;
      const sells = guardrailSells(state);
      return sells.length > 0 ? sells : guardrailBuys(state);
    }
    return [];
  },
});
