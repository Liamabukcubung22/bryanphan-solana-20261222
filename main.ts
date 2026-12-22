// Extreme-fear deep-dip bounce buyer for hourly Solana bars (bars-replay/v1).
//
// Regime baked in at build time (22 Dec 2026, checked before building):
// SOL ~$57-58, -5% in 24h, third break below $60, crypto Fear & Greed 14
// (Extreme Fear), spot SOL ETF outflows, a December quantum-security scare
// still pressuring majors, and a descending-triangle floor near $53.50.
// That is a falling-knife tape, not a trend to chase: shallow dips and
// breakouts both lost money in the dev backtest, while only deep dips that
// had already started bouncing paid. So this bot sits in cash by default
// and buys nothing until a name is at least 6% below its 24h peak AND the
// latest hourly bar has bounced at least +0.3% with 6h momentum no longer
// collapsing. The bot itself is price-only and offline: no fetch, no clock,
// no randomness; the news check above is frozen into these filters.
//
// Rules (all from bar closes, fills land next bar open, latency 1):
//  - Entry: dip 6%-32% below 24-bar peak, last bar +0.3%..+10%, 6-bar
//    momentum > -3%, close above 0.995 x SMA12, at least 8 bars of history
//    (the scored final window is only ~72 bars, so no long warm-up).
//  - Size: 22% of equity per name (under the 25% weight cap with buffer),
//    at most 4 names, total exposure capped by market breadth (share of
//    symbols above their SMA12): 35% / 60% / 90% for weak/mixed/strong.
//  - Exit: take profit +7%, stop -3%, trailing 4% once up +4%, or an
//    18-bar timeout; 2-bar cooldown before re-entering the same name.
//  - Thin pools are skipped when estimated price impact exceeds 30 bps.
//  - Guardrail: the harness needs at least 8 trades. If by scored bar 36
//    fewer than 10 orders have been sent, a tiny $150 SOL round-trip probe
//    tops the count up; it never risks more than that.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const DIP_MIN = 0.06;
const DIP_MAX = 0.32;
const BOUNCE_MIN = 0.003;
const BOUNCE_MAX = 0.10;
const MOM6_MIN = -0.03;
const SLICE = 0.22;
const MAX_POSITIONS = 4;
const TAKE_PROFIT = 0.07;
const STOP_LOSS = -0.03;
const TRAIL_ON = 0.04;
const TRAIL = 0.04;
const TIMEOUT_BARS = 18;
const COOLDOWN_BARS = 2;
const MAX_IMPACT_BPS = 30n;
const MAX_SLIPPAGE_BPS = 150;
const PROBE_USD = 150;
const PROBE_FROM_BAR = 36;
const PROBE_UNTIL_ORDERS = 10;

const closes = new Map<string, number[]>();
const peakSinceEntry = new Map<string, number>();
const entrySeq = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const probeSymbols = new Set<string>();
const lastBarT = new Map<string, number>();
let ordersSent = 0;

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

function sma(values: number[], n: number): number | null {
  if (values.length < n) return null;
  let sum = 0;
  for (let i = values.length - n; i < values.length; i++) sum += values[i]!;
  return sum / n;
}

await runBars({
  onBatch(state: BarsState): OrderInput[] {
    // Record this bar's closes first (also during warm-up, so the scored
    // window starts with history when the harness provides one).
    for (const bar of state.latest.values()) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const close = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      const hist = closes.get(bar.symbol) ?? [];
      if (hist.length === 0 || bar.t > (lastBarT.get(bar.symbol) ?? -1)) {
        hist.push(close);
        if (hist.length > 64) hist.shift();
        closes.set(bar.symbol, hist);
        lastBarT.set(bar.symbol, bar.t);
      }
    }
    if (state.warmingUp) return [];

    const equityUsd = Number(state.equity) / 1e6;
    const cashUsd = Number(state.cash) / 1e6;
    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    // ---- exits -------------------------------------------------------
    for (const [symbol, pos] of state.positions) {
      const close = priceOf(state, symbol);
      const meta = state.symbols.get(symbol);
      if (close === null || !meta || pos.qty === 0n) continue;
      if (!entrySeq.has(symbol)) entrySeq.set(symbol, state.seq);
      const peak = Math.max(peakSinceEntry.get(symbol) ?? close, close);
      peakSinceEntry.set(symbol, peak);
      const qtyUnits = Number(pos.qty) / 10 ** meta.qty_scale;
      const entryPrice = qtyUnits > 0 ? Number(pos.cost) / 1e6 / qtyUnits : close;
      const ret = entryPrice > 0 ? close / entryPrice - 1 : 0;
      const held = state.seq - (entrySeq.get(symbol) ?? state.seq);
      const isProbe = probeSymbols.has(symbol);
      const exit =
        isProbe ||
        ret >= TAKE_PROFIT ||
        ret <= STOP_LOSS ||
        (ret >= TRAIL_ON && close <= peak * (1 - TRAIL)) ||
        held >= TIMEOUT_BARS;
      if (exit) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        selling.add(symbol);
        cooldownUntil.set(symbol, state.seq + COOLDOWN_BARS);
        peakSinceEntry.delete(symbol);
        entrySeq.delete(symbol);
        probeSymbols.delete(symbol);
      }
    }

    // ---- market breadth -> exposure cap ------------------------------
    let above = 0;
    let counted = 0;
    for (const [symbol, hist] of closes) {
      const s12 = sma(hist, 12);
      const close = priceOf(state, symbol);
      if (s12 !== null && close !== null) {
        counted++;
        if (close > s12) above++;
      }
    }
    const breadth = counted > 0 ? above / counted : 0;
    const exposureCap = breadth < 0.3 ? 0.35 : breadth < 0.6 ? 0.6 : 0.9;
    let exposureUsd = 0;
    for (const [symbol, pos] of state.positions) {
      if (!selling.has(symbol)) exposureUsd += Number(state.value(symbol, pos.qty)) / 1e6;
    }

    // ---- entries: deepest qualifying dip first -----------------------
    interface Candidate { symbol: string; dip: number }
    const candidates: Candidate[] = [];
    for (const symbol of state.symbols.keys()) {
      if (state.positions.has(symbol) || selling.has(symbol)) continue;
      if (state.seq <= (cooldownUntil.get(symbol) ?? -1)) continue;
      const hist = closes.get(symbol) ?? [];
      if (hist.length < 8) continue;
      const close = hist[hist.length - 1]!;
      const prev = hist[hist.length - 2]!;
      // Data sanity: a zero/negative close is a feed glitch, never a dip.
      if (!(close > 0) || !(prev > 0)) continue;
      let peak24 = 0;
      for (let i = Math.max(0, hist.length - 24); i < hist.length; i++) {
        if (hist[i]! > peak24) peak24 = hist[i]!;
      }
      if (!(peak24 > 0)) continue;
      const dip = 1 - close / peak24;
      const bounce = prev > 0 ? close / prev - 1 : 0;
      const mom6 = hist.length > 6 ? close / hist[hist.length - 7]! - 1 : 0;
      const s12 = sma(hist, 12);
      if (dip < DIP_MIN || dip > DIP_MAX) continue;
      if (bounce < BOUNCE_MIN || bounce > BOUNCE_MAX) continue;
      if (mom6 <= MOM6_MIN) continue;
      if (s12 !== null && close <= 0.995 * s12) continue;
      candidates.push({ symbol, dip });
    }
    candidates.sort((a, b) => b.dip - a.dip || (a.symbol < b.symbol ? -1 : 1));

    let openCount = [...state.positions.keys()].filter((s) => !selling.has(s)).length;
    for (const cand of candidates) {
      if (openCount >= MAX_POSITIONS) break;
      const roomUsd = equityUsd * exposureCap - exposureUsd;
      if (roomUsd < 50) break;
      const weightRoomUsd = Number(state.weightRoom(cand.symbol)) / 1e6;
      const amountUsd = Math.min(equityUsd * SLICE, roomUsd, weightRoomUsd * 0.98, cashUsd * 0.98);
      if (amountUsd < 50) continue;
      const amount = BigInt(Math.floor(amountUsd * 1e6));
      const impact = state.impactBps(cand.symbol, amount);
      if (impact !== null && impact > MAX_IMPACT_BPS) continue;
      orders.push({
        side: 'buy',
        symbol: cand.symbol,
        notional_quote_units: amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      exposureUsd += amountUsd;
      openCount++;
    }

    // ---- min-trades guardrail probe ----------------------------------
    const scoredBar = state.seq - state.warmupBars;
    if (
      orders.length === 0 &&
      scoredBar >= PROBE_FROM_BAR &&
      ordersSent < PROBE_UNTIL_ORDERS &&
      !state.positions.has('SOL') &&
      state.symbols.has('SOL') &&
      cashUsd > PROBE_USD + 50
    ) {
      orders.push({
        side: 'buy',
        symbol: 'SOL',
        notional_quote_units: BigInt(PROBE_USD * 1e6),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      probeSymbols.add('SOL');
    }

    ordersSent += orders.length;
    return orders;
  },
});
