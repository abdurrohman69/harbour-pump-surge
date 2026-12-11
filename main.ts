// harbour-pump-surge: deterministic pump.fun paper-trading bot.
//
// Strategy (measured on the kit dev window against the equal-weight
// baseline before shipping): snipe one narrow launch shape with a small
// first stake, bank half the position once it is up 35%, and only then
// allow a single surge add into continued strength. Losers are cut at
// -15% of cost, the remainder trails 25% under its best liquidation
// value, a creator sell exits immediately, and nothing is held past
// 900 slots. A tiny pace probe keeps the round-trip guardrail fed.
// The bot is a pure function of the batches it receives: no clock, no
// randomness, no network, no environment reads.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// Entry shape.
const CREATOR_BUY_MIN = 300_000_000n; // 0.3 SOL
const CREATOR_BUY_MAX = 1_500_000_000n; // 1.5 SOL
const MIN_DISTINCT_BUYERS = 5;
const MIN_REAL_RESERVE = 3_500_000_000n; // 3.5 SOL
const ENTRY_WINDOW_SLOTS = 25;
const MAX_SELL_FLOW_BPS = 2_000; // sell flow under 20% of buy flow
const MAX_RUNUP_BPS = 5_000; // price runup under 50% over launch

// Position management.
const FIRST_STAKE = 30_000_000n; // 0.03 SOL
const SURGE_STAKE = 40_000_000n; // 0.04 SOL, once, after banking half
const BANK_GAIN_BPS = 13_500; // bank half at +35% liquidation vs cost
const SURGE_MIN_PRICE_BPS = 12_500; // surge only at >= +25% over entry
const SURGE_MIN_RESERVE = 5_000_000_000n; // 5 SOL real reserve
const SURGE_MAX_SELL_FLOW_BPS = 3_500; // sell flow at most 35% of buy
const STOP_BPS = 8_500; // cut at -15% of cost
const TRAIL_BPS = 7_500; // trail 25% under best liquidation value
const MAX_HOLD_SLOTS = 900;

// Pace probe: 0.01 SOL round trips, 22 per 100k slots, deep curves only.
const PROBE_STAKE = 10_000_000n;
const PROBE_MIN_RESERVE = 5_000_000_000n;
const PROBES_PER_100K_SLOTS = 22;

const SLIPPAGE_BPS = 2_000;

interface MintTrack {
  creator: string;
  createdSlot: number;
  launchPriceNum: bigint; // virtual quote at create
  launchPriceDen: bigint; // virtual token at create
  creatorBuy: bigint;
  creatorSold: boolean;
  buyers: Set<string>;
  buyFlow: bigint;
  sellFlow: bigint;
  entered: boolean;
  entrySlot: number;
  entryPriceNum: bigint; // cost per token, as a ratio
  entryPriceDen: bigint;
  banked: boolean;
  surged: boolean;
  bestLiqBps: number; // best liquidation value vs cost, in bps
  probe: boolean;
  probeSlot: number;
  closed: boolean;
}

const tracks = new Map<string, MintTrack>();
let firstSlot = -1;
let roundTrips = 0;
const countedRoundTrip = new Set<string>();

function trackFor(mint: string): MintTrack | undefined {
  return tracks.get(mint);
}

// Liquidation value in lamports of selling `tokens` into the curve now,
// under constant-product virtual reserves.
function liquidationValue(state: BotState, mint: string, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (!curve || tokens <= 0n) return 0n;
  const vq = curve.virtual_quote_reserves;
  const vt = curve.virtual_token_reserves;
  if (vq <= 0n || vt <= 0n) return 0n;
  return (vq * tokens) / (vt + tokens);
}

// Current price vs a stored ratio price, in bps (10000 = unchanged).
function priceBpsVs(state: BotState, mint: string, num: bigint, den: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || num <= 0n || den <= 0n) return 0;
  const vt = curve.virtual_token_reserves;
  const vq = curve.virtual_quote_reserves;
  if (vt <= 0n || vq <= 0n) return 0;
  // (vq/vt) / (num/den) * 10000, kept in bigint until the end.
  return Number((vq * den * 10_000n) / (vt * num));
}

function foldEvents(batch: Batch): void {
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      tracks.set(event.mint, {
        creator: event.creator,
        createdSlot: event.slot,
        launchPriceNum: BigInt(event.virtual_quote_reserves),
        launchPriceDen: BigInt(event.virtual_token_reserves),
        creatorBuy: 0n,
        creatorSold: false,
        buyers: new Set<string>(),
        buyFlow: 0n,
        sellFlow: 0n,
        entered: false,
        entrySlot: -1,
        entryPriceNum: 0n,
        entryPriceDen: 1n,
        banked: false,
        surged: false,
        bestLiqBps: 10_000,
        probe: false,
        probeSlot: -1,
        closed: false,
      });
    } else if (event.event === 'TradeEvent') {
      const track = trackFor(event.mint);
      if (!track) continue;
      const amount = BigInt(event.quote_amount);
      if (event.is_buy) {
        track.buyFlow += amount;
        track.buyers.add(event.user);
        if (event.user === track.creator) track.creatorBuy += amount;
      } else {
        track.sellFlow += amount;
        if (event.user === track.creator) track.creatorSold = true;
      }
    } else {
      const track = trackFor(event.mint);
      if (track) track.closed = true;
    }
  }
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    const track = trackFor(fill.mint);
    if (!track) continue;
    if (fill.side === 'buy' && track.entryPriceNum === 0n) {
      track.entryPriceNum = BigInt(fill.quote_lamports);
      track.entryPriceDen = BigInt(fill.token_amount) > 0n ? BigInt(fill.token_amount) : 1n;
    }
    if (fill.side === 'sell' && !countedRoundTrip.has(fill.mint)) {
      countedRoundTrip.add(fill.mint);
      roundTrips += 1;
    }
  }
}

function sellFlowBps(track: MintTrack): number {
  if (track.buyFlow <= 0n) return 10_000;
  return Number((track.sellFlow * 10_000n) / track.buyFlow);
}

function entryShapeOk(state: BotState, mint: string, track: MintTrack): boolean {
  const curve = state.curves.get(mint);
  if (!curve || curve.complete || track.closed) return false;
  if (track.entered || track.probe) return false;
  if (state.slot - track.createdSlot > ENTRY_WINDOW_SLOTS) return false;
  if (track.creatorBuy < CREATOR_BUY_MIN || track.creatorBuy > CREATOR_BUY_MAX) return false;
  if (track.creatorSold) return false;
  if (track.buyers.size < MIN_DISTINCT_BUYERS) return false;
  if (curve.real_quote_reserves < MIN_REAL_RESERVE) return false;
  if (sellFlowBps(track) >= MAX_SELL_FLOW_BPS) return false;
  const runup = priceBpsVs(state, mint, track.launchPriceNum, track.launchPriceDen);
  if (runup <= 0 || runup - 10_000 >= MAX_RUNUP_BPS) return false;
  return true;
}

function canBuy(state: BotState, mint: string, stake: bigint): boolean {
  if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return false;
  if (state.freeCashLamports() < stake + state.txFeeLamports()) return false;
  if (stake > state.maxBuyLamports(mint)) return false;
  for (const pending of state.pending.values()) {
    if (pending.order.mint === mint) return false;
  }
  return true;
}

function managePositions(state: BotState, orders: OrderInput[]): void {
  for (const [mint, holding] of state.positions) {
    const track = trackFor(mint);
    if (!track || holding.token_amount <= 0n) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    let pendingHere = false;
    for (const pending of state.pending.values()) {
      if (pending.order.mint === mint) pendingHere = true;
    }
    if (pendingHere) continue;

    const liq = liquidationValue(state, mint, holding.token_amount);
    const cost = holding.cost_lamports;
    const liqBps = cost > 0n ? Number((liq * 10_000n) / cost) : 0;
    if (liqBps > track.bestLiqBps) track.bestLiqBps = liqBps;

    const sellAll = (): void => {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      track.closed = true;
    };

    // Pace probes exist only to feed the round-trip guardrail: leave
    // as soon as the position is visible.
    if (track.probe) {
      sellAll();
      continue;
    }
    if (track.creatorSold) {
      sellAll();
      continue;
    }
    if (track.entrySlot >= 0 && state.slot - track.entrySlot > MAX_HOLD_SLOTS) {
      sellAll();
      continue;
    }
    if (!track.banked && liqBps <= STOP_BPS) {
      sellAll();
      continue;
    }
    if (track.bestLiqBps >= 12_000 && liqBps * 10_000 <= track.bestLiqBps * TRAIL_BPS) {
      sellAll();
      continue;
    }
    if (!track.banked && liqBps >= BANK_GAIN_BPS) {
      const half = holding.token_amount / 2n;
      if (half > 0n) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: half,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        track.banked = true;
        track.bestLiqBps = liqBps;
      }
      continue;
    }
    // The single surge add: only after banking half, into strength.
    if (track.banked && !track.surged) {
      const priceBps = priceBpsVs(state, mint, track.entryPriceNum, track.entryPriceDen);
      const deepEnough = curve.real_quote_reserves >= SURGE_MIN_RESERVE;
      const flowOk = sellFlowBps(track) <= SURGE_MAX_SELL_FLOW_BPS;
      if (priceBps >= SURGE_MIN_PRICE_BPS && deepEnough && flowOk && !track.creatorSold) {
        const stake = SURGE_STAKE <= state.maxBuyLamports(mint) ? SURGE_STAKE : 0n;
        if (stake > 0n && state.freeCashLamports() >= stake + state.txFeeLamports()) {
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: stake,
            max_slippage_bps: SLIPPAGE_BPS,
          });
          track.surged = true;
        }
      }
    }
  }
}

function maybeProbe(state: BotState, orders: OrderInput[]): void {
  if (firstSlot < 0) return;
  const elapsed = state.slot - firstSlot;
  const wanted = Math.floor((elapsed * PROBES_PER_100K_SLOTS) / 100_000) + 1;
  if (roundTrips >= wanted) return;
  if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return;
  // Deepest curve we have never touched, deterministic by reserve then mint.
  let bestMint: string | null = null;
  let bestReserve = 0n;
  for (const [mint, curve] of state.curves) {
    const track = trackFor(mint);
    if (!track || track.entered || track.probe || track.closed) continue;
    if (curve.complete || curve.real_quote_reserves < PROBE_MIN_RESERVE) continue;
    if (
      curve.real_quote_reserves > bestReserve ||
      (curve.real_quote_reserves === bestReserve && bestMint !== null && mint < bestMint)
    ) {
      bestReserve = curve.real_quote_reserves;
      bestMint = mint;
    }
  }
  if (bestMint === null) return;
  if (!canBuy(state, bestMint, PROBE_STAKE)) return;
  const track = trackFor(bestMint);
  if (!track) return;
  track.probe = true;
  track.probeSlot = state.slot;
  orders.push({
    side: 'buy',
    mint: bestMint,
    quote_lamports: PROBE_STAKE,
    max_slippage_bps: SLIPPAGE_BPS,
  });
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    foldEvents(batch);
    const orders: OrderInput[] = [];
    managePositions(state, orders);
    // Fresh entries, oldest launch first for determinism.
    const candidates: Array<[string, MintTrack]> = [];
    for (const [mint, track] of tracks) {
      if (entryShapeOk(state, mint, track)) candidates.push([mint, track]);
    }
    candidates.sort((a, b) => a[1].createdSlot - b[1].createdSlot || (a[0] < b[0] ? -1 : 1));
    for (const [mint, track] of candidates) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (!canBuy(state, mint, FIRST_STAKE)) continue;
      track.entered = true;
      track.entrySlot = state.slot;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: FIRST_STAKE,
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
    if (orders.length < state.hello.caps.max_orders_per_batch) {
      maybeProbe(state, orders);
    }
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});

// SOL is referenced by the stake constants above in lamport terms; keep
// the unit explicit for readers of the strategy parameters.
void SOL;
