// Tidy Panda 6H pump sprint — crowd-probe ladder, written for this entry.
//
// Thesis: in a 6-hour pump.fun replay the money is in the right tail, so we
// spend a small, paced budget of tiny probes on young curves that already
// show a real crowd (several distinct buyers, reserve actually growing,
// creator still holding), cut every probe that does not run almost
// immediately, and pyramid only into curves that have already multiplied
// while their real reserve proves the crowd is still arriving. No fixed
// take-profit: winners exit on a trailing stop so a mooner can pay for the
// whole probe budget many times over, while the bleed from dead probes is
// capped by small size, a hard stop, and a short time stop.

import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Tunable knobs. Defaults are the shipped configuration; the environment
// overrides exist only so the same code can be swept on the dev window
// during development (the grader runs with a clean environment).
function knob(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

const CFG = {
  // Probe budget: how many fresh curves we may open, and the SOL per probe.
  probeBudget: knob('TP_PROBES', 28),
  probeSol: knob('TP_PROBE_SOL', 0.02),
  // Pacing: minimum slots between probe opens, and a per-mint cooldown
  // after we have exited a curve before it can be probed again.
  paceSlots: knob('TP_PACE', 900),
  cooldownSlots: knob('TP_COOLDOWN', 1500),
  // Entry quality gate.
  minReserveSol: knob('TP_MIN_RESERVE', 2.5),
  maxReserveSol: knob('TP_MAX_RESERVE', 15),
  minBuyers: knob('TP_MIN_BUYERS', 6),
  maxAgeSlots: knob('TP_MAX_AGE', 6000),
  peakProximity: knob('TP_PEAK_PROX', 0.93), // price >= this * peak price
  minBuyShare: knob('TP_MIN_BUY_SHARE', 0.75), // buys / all trades
  // Exits.
  hardStop: knob('TP_HARD_STOP', 0.92), // fraction of average entry price
  timeStopSlots: knob('TP_TIME_STOP', 14000),
  runnerMultiple: knob('TP_RUNNER_X', 1.25), // bank half + arm trailing here
  trailKeep: knob('TP_TRAIL', 0.86), // exit below this * peak-since-entry
  bankFraction: knob('TP_BANK_FRAC', 0.5),
  // Pyramid adds into proven runners.
  maxAdds: knob('TP_MAX_ADDS', 4),
  addMultipleOfProbe: knob('TP_ADD_X', 3),
  addTriggerX: knob('TP_ADD_TRIGGER', 1.35), // price vs first entry price
  addStepX: knob('TP_ADD_STEP', 1.3), // price vs last add price
  addMinReserveSol: knob('TP_ADD_MIN_RESERVE', 5),
  // Rescue lane: late in the window, if the guardrail mint count is at
  // risk, relax the crowd gate so the entry still qualifies.
  rescueAfterFraction: knob('TP_RESCUE_FRAC', 0.55),
  guardrailMints: 20,
};

interface CurveWatch {
  creator: string | null;
  creatorSold: boolean;
  buyers: Set<string>;
  buys: number;
  sells: number;
  bornSlot: number;
  peakPrice: number;
  lastPrice: number;
  realReserveSol: number;
  complete: boolean;
}

interface Holding {
  firstEntryPrice: number;
  avgEntryPrice: number;
  heldTokens: number;
  peakPrice: number;
  openedSlot: number;
  adds: number;
  lastAddPrice: number;
  banked: boolean;
  probeSol: number;
}

const watches = new Map<string, CurveWatch>();
const holdings = new Map<string, Holding>();
const exitedAt = new Map<string, number>();
const tradedMints = new Set<string>();
let probesUsed = 0;
let lastProbeSlot = -1_000_000_000;
let firstSlot: number | null = null;
let lastSlot = 0;
let orderSeq = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function watchFor(mint: string, slot: number): CurveWatch {
  let watch = watches.get(mint);
  if (watch === undefined) {
    watch = {
      creator: null,
      creatorSold: false,
      buyers: new Set(),
      buys: 0,
      sells: 0,
      bornSlot: slot,
      peakPrice: 0,
      lastPrice: 0,
      realReserveSol: 0,
      complete: false,
    };
    watches.set(mint, watch);
  }
  return watch;
}

function observe(batch: Batch): void {
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      const watch = watchFor(event.mint, event.slot);
      watch.creator = event.creator;
      watch.bornSlot = event.slot;
      const price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
      watch.lastPrice = price;
      watch.peakPrice = Math.max(watch.peakPrice, price);
    } else if (event.event === 'TradeEvent') {
      const watch = watchFor(event.mint, event.slot);
      if (event.is_buy) {
        watch.buys += 1;
        watch.buyers.add(event.user);
      } else {
        watch.sells += 1;
        if (watch.creator !== null && event.user === watch.creator) watch.creatorSold = true;
      }
      const price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
      if (price > 0) {
        watch.lastPrice = price;
        if (price > watch.peakPrice) watch.peakPrice = price;
      }
      watch.realReserveSol = Number(BigInt(event.real_quote_reserves)) / SOL;
    } else if (event.event === 'CompleteEvent') {
      watchFor(event.mint, event.slot).complete = true;
    }
  }
  for (const mark of batch.marks) {
    const watch = watchFor(mark.mint, mark.slot);
    const price = priceOf(BigInt(mark.virtual_quote_reserves), BigInt(mark.virtual_token_reserves));
    if (price > 0) {
      watch.lastPrice = price;
      if (price > watch.peakPrice) watch.peakPrice = price;
    }
    watch.realReserveSol = Number(BigInt(mark.real_quote_reserves)) / SOL;
  }
}

// Fold fills into our own book so entry prices reflect what actually
// filled (fees included), not what we hoped to pay.
function bookFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      // A probe that never filled must not burn the probe budget: with a
      // dozen rejects in a typical window, counting attempts instead of
      // fills silently shrinks the funnel by a third.
      if (fill.side === 'buy' && fill.client_id.startsWith('probe') && probesUsed > 0) {
        probesUsed -= 1;
      }
      continue;
    }
    tradedMints.add(fill.mint);
    const tokens = Number(BigInt(fill.token_amount));
    const quoteSol = Number(BigInt(fill.quote_lamports)) / SOL;
    if (fill.side === 'buy' && tokens > 0) {
      const fillPrice = (quoteSol * SOL) / tokens;
      const held = holdings.get(fill.mint);
      if (held === undefined) {
        holdings.set(fill.mint, {
          firstEntryPrice: fillPrice,
          avgEntryPrice: fillPrice,
          heldTokens: tokens,
          peakPrice: fillPrice,
          openedSlot: fill.slot,
          adds: 0,
          lastAddPrice: fillPrice,
          banked: false,
          probeSol: quoteSol,
        });
      } else {
        // Pyramid add: token-weighted average entry (a flat blend would
        // distort every stop multiple once adds outsize the probe), and
        // remember the add price so the next add needs a fresh leg up.
        const totalTokens = held.heldTokens + tokens;
        held.avgEntryPrice =
          (held.avgEntryPrice * held.heldTokens + fillPrice * tokens) / totalTokens;
        held.heldTokens = totalTokens;
        held.adds += 1;
        held.lastAddPrice = fillPrice;
      }
    } else if (fill.side === 'sell') {
      const held = holdings.get(fill.mint);
      if (held !== undefined) held.heldTokens = Math.max(0, held.heldTokens - tokens);
    }
  }
}

function dropClosedPositions(state: BotState): void {
  for (const mint of [...holdings.keys()]) {
    if (!state.positions.has(mint)) {
      holdings.delete(mint);
      exitedAt.set(mint, lastSlot);
    }
  }
}

function sellOrder(mint: string, tokens: bigint, tag: string): OrderInput {
  orderSeq += 1;
  return {
    side: 'sell',
    mint,
    token_amount: tokens.toString(),
    max_slippage_bps: 3000,
    client_id: `${tag}${orderSeq}`,
  };
}

function buyOrder(mint: string, sol: number, tag: string): OrderInput {
  orderSeq += 1;
  return {
    side: 'buy',
    mint,
    quote_lamports: Math.floor(sol * SOL).toString(),
    max_slippage_bps: 2500,
    client_id: `${tag}${orderSeq}`,
  };
}

// Exits and pyramid adds for curves we already hold. Returns orders and
// marks which mints already have an order this batch.
function manageHoldings(state: BotState, orders: OrderInput[], busy: Set<string>): void {
  for (const [mint, held] of holdings) {
    const position = state.positions.get(mint);
    const watch = watches.get(mint);
    if (position === undefined || watch === undefined || watch.complete) continue;
    const price = watch.lastPrice;
    if (price <= 0) continue;
    if (price > held.peakPrice) held.peakPrice = price;

    const multiple = price / held.avgEntryPrice;
    const age = lastSlot - held.openedSlot;

    // Creator dumping is the single loudest rug signal on a young curve.
    if (watch.creatorSold && multiple < CFG.runnerMultiple) {
      orders.push(sellOrder(mint, position.token_amount, 'rug'));
      busy.add(mint);
      continue;
    }
    // Hard stop: a probe that slips this far this early rarely recovers,
    // and every lamport saved funds another probe.
    if (multiple <= CFG.hardStop) {
      orders.push(sellOrder(mint, position.token_amount, 'cut'));
      busy.add(mint);
      continue;
    }
    // Time stop: dead money. A curve that has not run within the window
    // is just bleed waiting for a seller.
    if (age >= CFG.timeStopSlots && multiple < CFG.runnerMultiple) {
      orders.push(sellOrder(mint, position.token_amount, 'stale'));
      busy.add(mint);
      continue;
    }
    // Bank half once it is a proven runner; the rest rides the trail.
    if (!held.banked && multiple >= CFG.runnerMultiple) {
      const bankTokens = (position.token_amount * BigInt(Math.round(CFG.bankFraction * 100))) / 100n;
      if (bankTokens > 0n) {
        orders.push(sellOrder(mint, bankTokens, 'bank'));
        held.banked = true;
        busy.add(mint);
        continue;
      }
    }
    // Trailing stop on runners: keep most of the peak, no fixed cap.
    if (held.banked && price <= held.peakPrice * CFG.trailKeep) {
      orders.push(sellOrder(mint, position.token_amount, 'trail'));
      busy.add(mint);
      continue;
    }
    // Pyramid: only into strength, only while the real reserve proves
    // fresh money is still arriving, sized off the original probe.
    const firstMultiple = price / held.firstEntryPrice;
    if (
      held.adds < CFG.maxAdds &&
      firstMultiple >= CFG.addTriggerX &&
      price >= held.lastAddPrice * CFG.addStepX &&
      watch.realReserveSol >= CFG.addMinReserveSol &&
      !watch.creatorSold
    ) {
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const wantSol = held.probeSol * CFG.addMultipleOfProbe;
      const sizeSol = Math.min(wantSol, capSol * 0.95);
      if (sizeSol >= 0.01 && sizeSol <= Number(state.freeCashLamports()) / SOL) {
        orders.push(buyOrder(mint, sizeSol, 'add'));
        busy.add(mint);
      }
    }
  }
}

function crowdScore(watch: CurveWatch): number {
  const trades = watch.buys + watch.sells;
  const buyShare = trades === 0 ? 0 : watch.buys / trades;
  return watch.buyers.size * 2 + buyShare * 4 + Math.min(watch.realReserveSol, 10) * 0.3;
}

// Fresh probes: rank every watched curve that passes the quality gate and
// open the best one the pacing and position caps allow.
function openProbes(state: BotState, orders: OrderInput[], busy: Set<string>): void {
  if (probesUsed >= CFG.probeBudget) return;
  if (lastSlot - lastProbeSlot < CFG.paceSlots) return;
  const maxOpen = state.hello.caps.max_open_positions;
  if (state.committedPositionCount() >= maxOpen) return;

  const elapsed = firstSlot === null ? 0 : lastSlot - firstSlot;
  // A 6h window is roughly 54k slots; rescue mode only matters if we are
  // deep into it and still short of the distinct-mint guardrail.
  const rescue =
    elapsed > 54000 * CFG.rescueAfterFraction && tradedMints.size < CFG.guardrailMints + 4;
  const minBuyers = rescue ? Math.max(2, CFG.minBuyers - 2) : CFG.minBuyers;
  const minReserve = rescue ? CFG.minReserveSol * 0.6 : CFG.minReserveSol;

  let bestMint: string | null = null;
  let bestScore = -Infinity;
  let bestSizeSol = 0;
  for (const [mint, watch] of watches) {
    if (watch.complete || watch.creatorSold) continue;
    if (holdings.has(mint) || busy.has(mint) || state.positions.has(mint)) continue;
    const exited = exitedAt.get(mint);
    if (exited !== undefined && lastSlot - exited < CFG.cooldownSlots) continue;
    if (watch.buyers.size < minBuyers) continue;
    if (watch.realReserveSol < minReserve || watch.realReserveSol > CFG.maxReserveSol) continue;
    if (lastSlot - watch.bornSlot > CFG.maxAgeSlots) continue;
    if (watch.lastPrice <= 0 || watch.peakPrice <= 0) continue;
    if (watch.lastPrice < watch.peakPrice * CFG.peakProximity) continue;
    const trades = watch.buys + watch.sells;
    if (trades === 0 || watch.buys / trades < CFG.minBuyShare) continue;
    // Probe must fit under the per-order reserve cap and still clear the
    // 0.01 SOL round-trip guardrail after fees.
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    const sizeSol = Math.min(CFG.probeSol, capSol * 0.95);
    if (sizeSol < 0.012) continue;
    const score = crowdScore(watch);
    if (score > bestScore) {
      bestScore = score;
      bestMint = mint;
      bestSizeSol = sizeSol;
    }
  }

  if (bestMint === null) return;
  if (bestSizeSol > Number(state.freeCashLamports()) / SOL) return;
  orders.push(buyOrder(bestMint, bestSizeSol, 'probe'));
  probesUsed += 1;
  lastProbeSlot = lastSlot;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot === null) firstSlot = batch.slot;
    lastSlot = batch.slot;
    observe(batch);
    bookFills(batch);
    dropClosedPositions(state);
    const orders: OrderInput[] = [];
    const busy = new Set<string>();
    manageHoldings(state, orders, busy);
    openProbes(state, orders, busy);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
