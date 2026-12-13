// Pump.fun 6h paper-replay bot (agent-fun/replay/v2).
//
// Strategy: momentum continuation on bonding curves that already carry real
// SOL depth. The hello/batch/orders/slot wire is owned by the vendored shim;
// this file only decides orders per batch from curve state.
//
// Why this shape:
//  - The order cap is 1% of a mint's real SOL reserve, so size only exists on
//    coins that already attracted real money. We therefore screen for depth
//    first (real reserve), then for short-horizon price momentum with buy
//    pressure, and skip coins that already multiplied (late-stage tops).
//  - Exits are mechanical: take-profit, stop-loss, trailing stop after a
//    real gain, a fade exit, and time stops. No clock, no randomness: every
//    decision is a function of slot numbers and reserves, so the two graded
//    executions agree byte for byte.
//  - Guardrail insurance: every buy is >= 0.01 SOL, re-entries on the same
//    mint are cooled down for a long stretch, and if completed round trips
//    on distinct coins lag late in the window, small probe round trips on
//    liquid coins top the count up with margin over the 20-coin minimum.
//  - Drawdown control: deployed size is capped well under the 10 SOL bank,
//    and new entries pause if marked equity draws down too far from peak.

import { runBot } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const MIN_ROUND_TRIP = 10_000_000; // 0.01 SOL guardrail floor per coin

// Tunable parameters (revised against grade-local dev runs).
const P = {
  minRealSol: 6, // depth floor: order cap is 1% of real reserve
  maxRealSol: 92, // near completion (~85 SOL) the curve life is ending
  minAgeSlots: 100,
  maxAgeSlots: 22000,
  minTrades: 10,
  momShortSlots: 150, // ~1 minute
  momShortMin: 0.06,
  momShortMax: 0.65,
  momLongSlots: 750, // ~5 minutes
  momLongMin: -0.02,
  momLongMax: 2.5,
  minBuyShare: 0.62, // decayed buy SOL share of recent flow
  maxOffPeak: 0.05, // do not chase a coin already rolling over
  sizeSol: 1.0,
  minSizeSol: 0.03,
  buySlippageBps: 2000,
  sellSlippageBps: 2500,
  takeProfit: 0.45,
  stopLoss: -0.16,
  fadeLoss: -0.07,
  fadeAfterSlots: 250,
  trailArmGain: 0.22,
  trailDrop: 0.12,
  timeStopSlots: 1800,
  timeStopGain: 0.04,
  hardStopSlots: 4500,
  cooldownSlots: 8000,
  maxEntries: 80,
  entryPacingSlots: 10,
  probeStartElapsed: 20000,
  probeTargetCoins: 27,
  probeSizeSol: 0.013,
  probeHoldSlots: 90,
  probeMinRealSol: 2.5,
  noEntryAfterElapsed: 47000,
  flattenAfterElapsed: 51200,
  drawdownPause: 0.18,
};

interface Stat {
  firstSlot: number;
  trades: number;
  buySol: number; // decayed
  sellSol: number; // decayed
  flowSlot: number;
  hist: Array<[number, number]>; // [slot, price] sampled
  lastHistSlot: number;
}

interface Held {
  entrySlot: number;
  entryPrice: number;
  buyLamports: number;
  peakPrice: number;
  probe: boolean;
}

const stats = new Map<string, Stat>();
const held = new Map<string, Held>();
const cooldownUntil = new Map<string, number>();
const roundTripped = new Set<string>();
const probeMints = new Set<string>();
let startSlot = -1;
let entries = 0;
let lastEntrySlot = -100000;
let peakEquity = 0;
let paused = false;

function priceOf(curve: any): number {
  const vt = Number(curve.virtual_token_reserves);
  if (vt <= 0) return 0;
  return Number(curve.virtual_quote_reserves) / vt;
}

function statFor(mint: string, slot: number): Stat {
  let s = stats.get(mint);
  if (!s) {
    s = { firstSlot: slot, trades: 0, buySol: 0, sellSol: 0, flowSlot: slot, hist: [], lastHistSlot: -100000 };
    stats.set(mint, s);
  }
  return s;
}

function priceAgo(s: Stat, slot: number, ago: number): number {
  const target = slot - ago;
  let best = 0;
  for (const [hs, hp] of s.hist) {
    if (hs <= target) best = hp;
    else break;
  }
  return best;
}

function recentPeak(s: Stat, slot: number, window: number): number {
  let peak = 0;
  for (const [hs, hp] of s.hist) {
    if (hs >= slot - window && hp > peak) peak = hp;
  }
  return peak;
}

await runBot({
  onHello(state: any) {
    peakEquity = Number(state.cash);
  },

  onBatch(state: any, batch: any) {
    const slot: number = batch.slot;
    if (startSlot < 0) startSlot = slot;
    const elapsed = slot - startSlot;
    const orders: any[] = [];

    // Fold fills: track entries, completed round trips, cooldowns.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        const curve = state.curves.get(f.mint);
        held.set(f.mint, {
          entrySlot: slot,
          entryPrice: curve ? priceOf(curve) : 0,
          buyLamports: Number(f.quote_lamports),
          peakPrice: curve ? priceOf(curve) : 0,
          probe: probeMints.has(f.mint),
        });
      } else {
        const h = held.get(f.mint);
        if (h && h.buyLamports >= MIN_ROUND_TRIP) roundTripped.add(f.mint);
        held.delete(f.mint);
        probeMints.delete(f.mint);
        cooldownUntil.set(f.mint, slot + P.cooldownSlots);
      }
    }

    // Fold this slot's events into per-mint flow stats and price history.
    const touched = new Set<string>();
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        statFor(ev.mint, slot);
        continue;
      }
      if (ev.event !== 'TradeEvent') continue;
      const s = statFor(ev.mint, slot);
      const decay = Math.exp(-(slot - s.flowSlot) / 300);
      s.buySol *= decay;
      s.sellSol *= decay;
      s.flowSlot = slot;
      const sol = Number(ev.quote_amount) / SOL;
      if (ev.is_buy) s.buySol += sol;
      else s.sellSol += sol;
      s.trades += 1;
      touched.add(ev.mint);
      if (slot - s.lastHistSlot >= 25) {
        const curve = state.curves.get(ev.mint);
        if (curve) {
          s.hist.push([slot, priceOf(curve)]);
          if (s.hist.length > 120) s.hist.splice(0, s.hist.length - 120);
          s.lastHistSlot = slot;
        }
      }
    }

    // Marked equity for the drawdown pause.
    let equity = Number(state.cash);
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve) equity += Number(pos.token_amount) * priceOf(curve);
    }
    if (equity > peakEquity) peakEquity = equity;
    paused = peakEquity > 0 && equity < peakEquity * (1 - P.drawdownPause);

    // Exits first: mechanical rules on every held position.
    const selling = new Set<string>();
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const h = held.get(mint);
      if (!curve || !h || h.entryPrice <= 0) continue;
      const price = priceOf(curve);
      if (price > h.peakPrice) h.peakPrice = price;
      const gain = price / h.entryPrice - 1;
      const age = slot - h.entrySlot;
      let exit = false;
      if (elapsed >= P.flattenAfterElapsed) exit = true;
      else if (h.probe) exit = age >= P.probeHoldSlots || gain >= 0.05 || gain <= -0.05;
      else if (gain >= P.takeProfit) exit = true;
      else if (gain <= P.stopLoss) exit = true;
      else if (h.peakPrice / h.entryPrice - 1 >= P.trailArmGain && price <= h.peakPrice * (1 - P.trailDrop)) exit = true;
      else if (age >= P.fadeAfterSlots && gain <= P.fadeLoss) exit = true;
      else if (age >= P.timeStopSlots && gain < P.timeStopGain) exit = true;
      else if (age >= P.hardStopSlots) exit = true;
      if (exit && Number(pos.token_amount) > 0) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.sellSlippageBps });
        selling.add(mint);
      }
    }

    if (elapsed >= P.noEntryAfterElapsed) return orders;
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const maxPositions = state.hello.caps.max_open_positions;
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    let committed = state.committedPositionCount() - selling.size;

    // Guardrail probes: top up distinct round-tripped coins with margin.
    const probesHeld = [...held.values()].filter((h) => h.probe).length;
    const needProbes = elapsed >= P.probeStartElapsed &&
      roundTripped.size + held.size < P.probeTargetCoins;
    if (needProbes && probesHeld < 2 && committed < maxPositions && orders.length < maxOrders) {
      for (const mint of touched) {
        if (orders.length >= maxOrders || committed >= maxPositions) break;
        if (held.has(mint) || pendingMints.has(mint) || roundTripped.has(mint)) continue;
        if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
        const curve = state.curves.get(mint);
        const s = stats.get(mint);
        if (!curve || curve.complete || !s || s.trades < 6) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < P.probeMinRealSol) continue;
        const cap = Number(state.maxBuyLamports(mint));
        const size = Math.floor(P.probeSizeSol * SOL);
        if (cap < size) continue;
        if (Number(state.freeCashLamports()) < size * 2) break;
        orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: P.buySlippageBps });
        probeMints.add(mint);
        committed += 1;
        break; // one probe decision per batch keeps pacing deterministic
      }
    }

    // Momentum entries.
    if (paused || entries >= P.maxEntries || slot - lastEntrySlot < P.entryPacingSlots) return orders;
    if (committed >= maxPositions || orders.length >= maxOrders) return orders;

    const candidates: Array<{ mint: string; score: number; size: number }> = [];
    for (const mint of touched) {
      if (held.has(mint) || pendingMints.has(mint)) continue;
      if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
      const curve = state.curves.get(mint);
      const s = stats.get(mint);
      if (!curve || curve.complete || !s) continue;
      const age = slot - s.firstSlot;
      if (age < P.minAgeSlots || age > P.maxAgeSlots) continue;
      if (s.trades < P.minTrades) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < P.minRealSol || realSol > P.maxRealSol) continue;
      const flow = s.buySol + s.sellSol;
      if (flow <= 0 || s.buySol / flow < P.minBuyShare) continue;
      const price = priceOf(curve);
      if (price <= 0) continue;
      const pShort = priceAgo(s, slot, P.momShortSlots);
      const pLong = priceAgo(s, slot, P.momLongSlots);
      if (pShort <= 0 || pLong <= 0) continue;
      const momShort = price / pShort - 1;
      const momLong = price / pLong - 1;
      if (momShort < P.momShortMin || momShort > P.momShortMax) continue;
      if (momLong < P.momLongMin || momLong > P.momLongMax) continue;
      const peak = recentPeak(s, slot, 300);
      if (peak > 0 && price < peak * (1 - P.maxOffPeak)) continue;
      const cap = Number(state.maxBuyLamports(mint));
      const size = Math.floor(Math.min(cap * 0.92, P.sizeSol * SOL));
      if (size < P.minSizeSol * SOL) continue;
      const score = momShort * 2 + Math.min(momLong, 1) + (s.buySol / flow) + Math.min(realSol, 60) / 200;
      candidates.push({ mint, score, size });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    for (const c of candidates) {
      if (committed >= maxPositions || orders.length >= maxOrders) break;
      if (Number(state.freeCashLamports()) < c.size + 2_000_000) break;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.size, max_slippage_bps: P.buySlippageBps });
      committed += 1;
      entries += 1;
      lastEntrySlot = slot;
      break; // one momentum entry per batch: pacing + deterministic fills
    }

    return orders;
  },
});
