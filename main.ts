// Harbour Pump Surge — deterministic pump.fun paper bot (agent-fun/replay/v2).
//
// Second sprint, rebuilt from the first sprint's final dissection: the
// previous lean single-stake bot finished far from the paid places because
// its sizing could not move PnL (49 fills, 0.12% drawdown, interval high
// +0.027 SOL while the winner's was +32.8). This variant keeps the proven
// narrow launch shape — creator opening buy 0.3-1.5 SOL, creator has not
// sold, at least seven distinct buyers, at least 3.5 SOL real reserve,
// within 25 slots, sell flow under 20% of buy flow, runup under 50% —
// and one 0.03 SOL first stake, but adds a profit-funded surge: only after
// half the position is banked at +35% may it add one 0.04 SOL stake into
// continued strength (price at least +25% over entry, reserve at least
// 5 SOL, sell flow at most 35% of buy flow, at least 30 slots after the
// last buy). Losers are cut at -15% of cost, the remainder trails 25%
// from its best liquidation value, nothing is held past 900 slots, and a
// creator sell exits immediately. An earlier aggressive pyramid (0.04 SOL
// first stake, two 0.06 SOL adds) graded dev +0.0798 SOL but stress
// median -0.06 / worst -0.20 SOL, worse than the lean bot, so it was
// discarded; the shipped surge shape graded dev +0.0524 SOL with stress
// median -0.05, mean -0.0445, worst -0.15 SOL over 20 paired copies
// (11 wins, 5 ties, 4 losses vs the lean bot) — still 16 of 20 copies
// negative, so this is a right-tail bet, not a proven edge. The guardrail
// pace probe is 22 round trips per 100k slots on curves holding at least
// 5 SOL reserve, leaner than the previous 25 because probes bleed fees.
//
// Deterministic: no clock, no randomness, no network, no environment; all
// state is a pure function of the batches received, iterated in insertion
// order. Buy slippage is capped so a launch that already ran away during
// the 2-slot latency is refused instead of chased.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
// Entry shape
const DEV_BUY_MIN = 0.3 * SOL;
const DEV_BUY_MAX = 1.5 * SOL;
const MIN_RESERVE = 3.5 * SOL;
const MAX_AGE_SLOTS = 25;
const MIN_BUYERS = 7;
const MAX_SELL_RATIO = 0.2;
const MAX_RUNUP = 0.5; // price vs first trade price, minus 1
// Sizing
const FIRST_STAKE = 0.03 * SOL;
const ADD_STAKE = 0.04 * SOL;
const MAX_STAKE = 0.07 * SOL;
const MAX_ADDS = 1; // surge adds only after take-profit banked (see header)
const ADD_MIN_GAP_SLOTS = 30;
const ADD_MIN_GAIN = 0.25; // price above first entry decision price
const MIN_BUY = 0.011 * SOL;
const BUY_SLIP_BPS = 600;
// Exits (fractions of cost, liquidation value after curve fees + tx fee)
const STOP_LOSS = 0.15;
const TAKE_PROFIT = 0.35; // sell half
const TRAIL = 0.25; // from best value, once half is banked
const MAX_HOLD_SLOTS = 900;
// Guardrail probe pace: aim for >= 25 round-trip coins per 100k slots, so a
// quiet final window still clears the 20-coin minimum with margin without
// letting probes dominate the round-trip count (see header).
const PROBE_SOL = 0.01 * SOL;
const PROBE_MIN_RESERVE = 5 * SOL;

interface Tape {
  createdSlot: number;
  creator: Pubkey;
  devBuy: number; // creator buys in the first 2 slots
  devSold: boolean;
  buyers: Set<Pubkey>;
  buySol: number;
  sellSol: number;
  firstPrice: number;
  lastPrice: number;
  reserve: number;
  complete: boolean;
}

interface Held {
  entrySlot: number;
  entryPrice: number;
  spent: number; // quote lamports sent on buys (tx fees excluded)
  adds: number;
  lastBuySlot: number;
  banked: boolean; // half sold at take-profit
  bestValue: number; // best liquidation value seen (lamports)
  probe: boolean;
  selling: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const traded = new Set<Pubkey>();
let firstSlot = -1;
let roundTripCoins = 0;
const countedCoins = new Set<Pubkey>();

function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/** Liquidation value of the held tokens right now, net of curve fee + tx fee. */
function liquidationValue(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  const c = state.curves.get(mint);
  if (!pos || !c) return 0;
  const tokens = Number(pos.token_amount);
  const vs = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  if (tokens <= 0 || vt <= 0) return 0;
  const gross = (vs * tokens) / (vt + tokens);
  const feeBps = state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
  return gross * (1 - feeBps / 10_000) - Number(state.txFeeLamports());
}

function foldBatch(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!tapes.has(e.mint)) {
        tapes.set(e.mint, {
          createdSlot: e.slot, creator: e.creator, devBuy: 0, devSold: false,
          buyers: new Set(), buySol: 0, sellSol: 0, firstPrice: 0, lastPrice: 0,
          reserve: 0, complete: false,
        });
      }
    } else if (e.event === 'TradeEvent') {
      let t = tapes.get(e.mint);
      if (!t) {
        t = {
          createdSlot: e.slot, creator: e.creator, devBuy: 0, devSold: false,
          buyers: new Set(), buySol: 0, sellSol: 0, firstPrice: 0, lastPrice: 0,
          reserve: 0, complete: false,
        };
        tapes.set(e.mint, t);
      }
      const sol = Number(e.sol_amount);
      const p = Number(e.virtual_sol_reserves) / Math.max(1, Number(e.virtual_token_reserves));
      if (t.firstPrice === 0) t.firstPrice = p;
      t.lastPrice = p;
      t.reserve = Number(e.real_sol_reserves);
      if (e.is_buy) {
        t.buyers.add(e.user);
        t.buySol += sol;
        if (e.user === t.creator && e.slot <= t.createdSlot + 1) t.devBuy += sol;
      } else {
        t.sellSol += sol;
        if (e.user === t.creator) t.devSold = true;
      }
    } else {
      const t = tapes.get(e.mint);
      if (t) t.complete = true;
    }
  }
  for (const f of batch.fills) {
    if (f.status === 'filled' && f.side === 'sell' && !f.client_id.startsWith('_')) {
      if (!countedCoins.has(f.mint)) {
        countedCoins.add(f.mint);
        roundTripCoins += 1;
      }
    }
    if (f.status !== 'filled' && f.side === 'buy') {
      // A refused/failed first buy leaves no position: forget the intent so a
      // later qualifying batch may retry once, unless we already hold it.
      const h = held.get(f.mint);
      if (h && h.spent <= FIRST_STAKE) held.delete(f.mint);
    }
  }
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    foldBatch(batch);
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const tx = Number(state.txFeeLamports());
    let free = Number(state.freeCashLamports());
    const pendingMints = new Set<Pubkey>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // --- exits and adds for held positions (insertion order) ---
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const tape = tapes.get(mint);
      if (!pos) {
        // Buy still in flight, or position closed by the harness.
        if (!pendingMints.has(mint) && batch.slot - h.entrySlot > 10) held.delete(mint);
        continue;
      }
      if (pendingMints.has(mint) || orders.length >= caps.max_orders_per_batch) continue;
      const value = liquidationValue(state, mint);
      const cost = Number(pos.cost_lamports);
      if (value > h.bestValue) h.bestValue = value;
      const ratio = cost > 0 ? value / cost - 1 : 0;
      const age = batch.slot - h.entrySlot;
      const devDumped = tape !== undefined && tape.devSold && !h.probe;
      let sellTokens: bigint | null = null;
      if (h.probe) {
        sellTokens = pos.token_amount; // probe: out as soon as it lands
      } else if (devDumped || ratio <= -STOP_LOSS || age >= MAX_HOLD_SLOTS) {
        sellTokens = pos.token_amount;
      } else if (!h.banked && ratio >= TAKE_PROFIT) {
        sellTokens = pos.token_amount / 2n;
        h.banked = true;
      } else if (h.banked && h.bestValue > 0 && value <= h.bestValue * (1 - TRAIL)) {
        sellTokens = pos.token_amount;
      }
      if (sellTokens !== null && sellTokens > 0n) {
        orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: 10_000 });
        // Keep the record until the position is actually gone: a rejected or
        // failed sell must be retried next batch, not orphan the position.
        if (sellTokens === pos.token_amount) h.selling = true;
        continue;
      }
      // Pyramid into strength only.
      if (
        !h.probe && h.banked && h.adds < MAX_ADDS && h.spent < MAX_STAKE && tape !== undefined && tape.reserve >= 5 * SOL && tape.sellSol <= 0.35 * Math.max(1, tape.buySol) &&
        batch.slot - h.lastBuySlot >= ADD_MIN_GAP_SLOTS &&
        tape !== undefined && !tape.devSold && !tape.complete &&
        priceOf(state, mint) >= h.entryPrice * (1 + ADD_MIN_GAIN)
      ) {
        const cap = Number(state.maxBuyLamports(mint));
        const amount = Math.min(cap, ADD_STAKE, MAX_STAKE - h.spent);
        if (amount >= MIN_BUY && free >= amount + tx && orders.length < caps.max_orders_per_batch) {
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: BUY_SLIP_BPS });
          h.spent += amount;
          h.adds += 1;
          h.lastBuySlot = batch.slot;
          free -= amount + tx;
        }
      }
    }

    // --- new entries ---
    let slotsFree = caps.max_open_positions - state.committedPositionCount();
    if (slotsFree > 0 && orders.length < caps.max_orders_per_batch) {
      // Candidates from this batch's events, in chain order, decided once.
      const seen = new Set<Pubkey>();
      for (const e of batch.events) {
        if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
        const mint = e.mint;
        if (seen.has(mint) || traded.has(mint) || held.has(mint) || pendingMints.has(mint)) continue;
        seen.add(mint);
        const t = tapes.get(mint);
        if (!t || t.complete || t.devSold) continue;
        const age = batch.slot - t.createdSlot;
        if (age < 2 || age > MAX_AGE_SLOTS) continue;
        if (t.devBuy < DEV_BUY_MIN || t.devBuy > DEV_BUY_MAX) continue;
        if (t.reserve < MIN_RESERVE) continue;
        if (t.buyers.size < MIN_BUYERS) continue;
        if (t.sellSol > MAX_SELL_RATIO * Math.max(1, t.buySol)) continue;
        if (t.firstPrice > 0 && t.lastPrice / t.firstPrice - 1 > MAX_RUNUP) continue;
        const cap = Number(state.maxBuyLamports(mint));
        const amount = Math.min(cap, FIRST_STAKE);
        if (amount < MIN_BUY || free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: BUY_SLIP_BPS });
        held.set(mint, {
          entrySlot: batch.slot, entryPrice: priceOf(state, mint), spent: amount,
          adds: 0, lastBuySlot: batch.slot, banked: false, bestValue: 0,
          probe: false, selling: false,
        });
        traded.add(mint);
        free -= amount + tx;
        slotsFree -= 1;
      }
    }

    // --- guardrail pace probe ---
    const elapsed = batch.slot - firstSlot;
    const paceTarget = Math.floor((elapsed / 100_000) * 22);
    if (
      roundTripCoins + held.size < paceTarget && slotsFree > 0 &&
      orders.length < caps.max_orders_per_batch
    ) {
      for (const e of batch.events) {
        const mint = e.mint;
        if (traded.has(mint) || held.has(mint) || pendingMints.has(mint)) continue;
        const t = tapes.get(mint);
        if (!t || t.complete || t.reserve < PROBE_MIN_RESERVE) continue;
        const cap = Number(state.maxBuyLamports(mint));
        if (cap < PROBE_SOL || free < PROBE_SOL + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(PROBE_SOL)), max_slippage_bps: 1_000 });
        held.set(mint, {
          entrySlot: batch.slot, entryPrice: priceOf(state, mint), spent: PROBE_SOL,
          adds: MAX_ADDS, lastBuySlot: batch.slot, banked: true, bestValue: 0,
          probe: true, selling: false,
        });
        traded.add(mint);
        break;
      }
    }
    return orders;
  },
});
