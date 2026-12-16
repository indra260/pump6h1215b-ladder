// Crowd Ladder — Pump.fun 6H Paper Trading Sprint.
//
// One-sentence thesis: spend a tiny, strictly paced probe budget only on
// fresh curves that already drew a small crowd, bank half of the first
// bounce, then pyramid extra size into the rare winner behind a trailing
// stop, so the right tail — not the average coin — decides the score.
//
// Why this shape (validated locally on the kit dev window, see notes kept
// outside the repo): the scored window is 6 unseen hours while the dev
// window is 24, so probe pacing is budgeted for 6 hours. That keeps the
// 20-coin round-trip guardrail reachable in the final window while the
// probe count stays low enough that bleed from dead coins stays bounded.
// Losers are cut quickly (hard stop, creator-sell exit, time stop); there
// is no fixed take-profit, winners ride a trailing stop and receive up to
// four pyramid adds, each requiring a fresh leg up from the previous add.
//
// Determinism: no wall clock, no randomness; every tie breaks on the mint
// address, so the two grader executions emit byte-identical action logs.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const CFG = {
  // Probing: 0.02 SOL tickets, 28 of them, spread over ~80k slots.
  probeLamports: 20_000_000n,
  probeBudget: 28,
  rescueBudget: 40,
  paceSlots: 80_000,
  paceSlack: 6,
  cooldownSlots: 1_500,
  rescueAfterSlots: 60_000,
  rescueCooldownSlots: 300,
  rescueTargetRoundTrips: 22,

  // Entry screen: an early crowd on a curve that has not rolled over.
  realReserveMinSol: 1,
  realReserveMaxSol: 25,
  rescueRealReserveMinSol: 1.2,
  minDistinctBuyers: 3,
  minPriceVsPeak: 0.9,

  // Exits: cut losers fast, bank half at 1.25x, trail the rest.
  hardStopMult: 0.9,
  bankAtMult: 1.25,
  trailArmMult: 1.25,
  trailKeepRatio: 0.88,
  timeStopSlots: 20_000,
  timeStopMaxMult: 1.05,

  // Pyramid: only after the banked slice, only on fresh legs up.
  addMinMult: 1.5,
  addStepMult: 1.25,
  addSizeVsProbe: 2n,
  maxAdds: 4,
  addRealReserveMinSol: 8,

  slippageBps: 10_000,
  minRoundTripLamports: 10_000_000n,
};

interface CoinWatch {
  creator: string | null;
  buyers: Set<string>;
  creatorSold: boolean;
  creatorSoldSlot: number;
  peakPrice: number;
}

interface Holding {
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
  banked: boolean;
  adds: number;
  lastAddPrice: number;
}

const watched = new Map<string, CoinWatch>();
const holdings = new Map<string, Holding>();
const probedOnce = new Set<string>();
const boughtOnce = new Set<string>();
const roundTripped = new Set<string>();
const tagByClientId = new Map<string, string>();

let startSlot: number | null = null;
let probesSent = 0;
let lastProbeSlot = Number.NEGATIVE_INFINITY;
let orderCounter = 0;

function watch(mint: string): CoinWatch {
  let entry = watched.get(mint);
  if (entry === undefined) {
    entry = {
      creator: null,
      buyers: new Set<string>(),
      creatorSold: false,
      creatorSoldSlot: Number.NEGATIVE_INFINITY,
      peakPrice: 0,
    };
    watched.set(mint, entry);
  }
  return entry;
}

function spotPrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function realReserveSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve === undefined ? 0 : Number(curve.real_quote_reserves) / 1e9;
}

// The harness caps one order at 1% of real reserve; stay at 0.95% so a
// price move during the 2-slot latency cannot push the order over the cap.
function cappedBuyLamports(state: BotState, mint: string, wanted: bigint): bigint {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return 0n;
  const cap = (curve.real_quote_reserves * 95n) / 10_000n;
  return wanted < cap ? wanted : cap;
}

function clientId(tag: string): string {
  orderCounter += 1;
  const id = `${tag}-${orderCounter}`;
  tagByClientId.set(id, tag);
  return id;
}

function absorbBatch(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy' && BigInt(fill.quote_lamports) >= CFG.minRoundTripLamports) {
      boughtOnce.add(fill.mint);
      probedOnce.add(fill.mint);
      const price = spotPrice(state, fill.mint);
      const existing = holdings.get(fill.mint);
      if (existing === undefined) {
        holdings.set(fill.mint, {
          entryPrice: price,
          entrySlot: fill.slot,
          peakPrice: price,
          banked: false,
          adds: 0,
          lastAddPrice: price,
        });
      } else if (tagByClientId.get(fill.client_id) === 'add') {
        existing.adds += 1;
        existing.lastAddPrice = price;
      }
    }
    if (fill.side === 'sell' && boughtOnce.has(fill.mint)) {
      roundTripped.add(fill.mint);
      // The ladder arms only once the banked slice actually filled; a
      // failed or expired bank sell must be retried, not assumed done.
      if (tagByClientId.get(fill.client_id) === 'bank') {
        const holding = holdings.get(fill.mint);
        if (holding !== undefined) holding.banked = true;
      }
    }
  }

  for (const event of batch.events) {
    const coin = watch(event.mint);
    if (event.event === 'CreateEvent') {
      coin.creator = event.creator;
    } else if (event.event === 'TradeEvent') {
      if (event.is_buy) {
        coin.buyers.add(event.user);
      } else if (!coin.creatorSold && coin.creator !== null && event.user === coin.creator) {
        coin.creatorSold = true;
        coin.creatorSoldSlot = batch.slot;
      }
      const price = spotPrice(state, event.mint);
      if (price > coin.peakPrice) coin.peakPrice = price;
    }
  }

  for (const mint of [...holdings.keys()]) {
    if (!state.positions.has(mint)) holdings.delete(mint);
  }
  for (const [mint, holding] of holdings) {
    const price = spotPrice(state, mint);
    if (price > holding.peakPrice) holding.peakPrice = price;
    if (holding.entryPrice === 0 && price > 0) {
      holding.entryPrice = price;
      holding.peakPrice = price;
      holding.lastAddPrice = price;
    }
  }
}

function manageHoldings(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const busyMints = new Set<string>();
  for (const pending of state.pending.values()) busyMints.add(pending.order.mint);
  const fee = state.txFeeLamports();
  let cash = state.freeCashLamports();

  for (const [mint, position] of state.positions) {
    if (busyMints.has(mint)) continue;
    const holding = holdings.get(mint);
    const coin = watched.get(mint);
    const price = spotPrice(state, mint);
    if (holding === undefined || price === 0 || holding.entryPrice === 0) continue;

    const mult = price / holding.entryPrice;
    const peakMult = holding.peakPrice / holding.entryPrice;
    const creatorDumped =
      coin !== undefined && coin.creatorSold && coin.creatorSoldSlot >= holding.entrySlot;
    const stoppedOut = mult <= CFG.hardStopMult;
    const trailingOut =
      peakMult >= CFG.trailArmMult && price <= holding.peakPrice * CFG.trailKeepRatio;
    const stale =
      batch.slot - holding.entrySlot > CFG.timeStopSlots && mult < CFG.timeStopMaxMult;

    if (creatorDumped || stoppedOut || trailingOut || stale) {
      orders.push({
        side: 'sell',
        client_id: clientId('exit'),
        mint,
        token_amount: position.token_amount,
        max_slippage_bps: CFG.slippageBps,
      });
      continue;
    }

    if (!holding.banked && mult >= CFG.bankAtMult) {
      // Do not mark banked here: absorbBatch sets it on the fill, so a
      // bank sell that never fills is offered again on a later batch
      // (busyMints already prevents a duplicate while it is pending).
      const half = position.token_amount / 2n;
      if (half > 0n) {
        orders.push({
          side: 'sell',
          client_id: clientId('bank'),
          mint,
          token_amount: half,
          max_slippage_bps: CFG.slippageBps,
        });
      }
      continue;
    }

    const ladderReady =
      holding.banked &&
      holding.adds < CFG.maxAdds &&
      mult >= CFG.addMinMult &&
      price >= holding.lastAddPrice * CFG.addStepMult &&
      realReserveSol(state, mint) >= CFG.addRealReserveMinSol;
    if (ladderReady) {
      const amount = cappedBuyLamports(state, mint, CFG.probeLamports * CFG.addSizeVsProbe);
      if (amount >= CFG.minRoundTripLamports && cash >= amount + fee) {
        orders.push({
          side: 'buy',
          client_id: clientId('add'),
          mint,
          quote_lamports: amount,
          max_slippage_bps: CFG.slippageBps,
        });
        cash -= amount + fee;
      }
    }
  }
  return orders;
}

function maybeProbe(state: BotState, batch: Batch): OrderInput[] {
  if (startSlot === null) return [];
  const elapsed = batch.slot - startSlot;
  const rescue =
    elapsed > CFG.rescueAfterSlots &&
    roundTripped.size + state.positions.size < CFG.rescueTargetRoundTrips;
  const budget = rescue ? CFG.rescueBudget : CFG.probeBudget;
  const paceCap =
    rescue || elapsed > CFG.paceSlots
      ? budget
      : Math.floor((CFG.probeBudget * elapsed) / CFG.paceSlots) + CFG.paceSlack;
  const cooldown = rescue ? CFG.rescueCooldownSlots : CFG.cooldownSlots;

  if (probesSent >= budget || probesSent >= paceCap) return [];
  if (batch.slot - lastProbeSlot < cooldown) return [];
  if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return [];

  const pendingBuys = new Set<string>();
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'buy') pendingBuys.add(pending.order.mint);
  }

  const touched: string[] = [];
  const seen = new Set<string>();
  for (const event of batch.events) {
    if (!seen.has(event.mint)) {
      seen.add(event.mint);
      touched.push(event.mint);
    }
  }

  const ranked: { score: number; mint: string }[] = [];
  for (const mint of touched) {
    if (state.positions.has(mint) || pendingBuys.has(mint) || probedOnce.has(mint)) continue;
    const curve = state.curves.get(mint);
    const coin = watched.get(mint);
    if (curve === undefined || curve.complete || coin === undefined) continue;
    const real = realReserveSol(state, mint);

    if (rescue) {
      // Guardrail rescue: any live curve with a crowd and enough reserve
      // for a qualifying ticket; deepest reserve first.
      if (real >= CFG.rescueRealReserveMinSol && coin.buyers.size >= CFG.minDistinctBuyers) {
        ranked.push({ score: real, mint });
      }
      continue;
    }

    if (real < CFG.realReserveMinSol || real > CFG.realReserveMaxSol) continue;
    if (coin.buyers.size < CFG.minDistinctBuyers) continue;
    if (coin.creatorSold) continue;
    const price = spotPrice(state, mint);
    if (coin.peakPrice > 0 && price / coin.peakPrice < CFG.minPriceVsPeak) continue;
    ranked.push({ score: coin.buyers.size, mint });
  }
  if (ranked.length === 0) return [];

  ranked.sort((a, b) =>
    b.score !== a.score ? b.score - a.score : a.mint < b.mint ? 1 : a.mint > b.mint ? -1 : 0,
  );
  const mint = ranked[0].mint;
  const amount = cappedBuyLamports(state, mint, CFG.probeLamports);
  if (amount < CFG.minRoundTripLamports + 500_000n) return [];
  if (state.freeCashLamports() < amount + state.txFeeLamports()) return [];

  probesSent += 1;
  lastProbeSlot = batch.slot;
  probedOnce.add(mint);
  return [
    {
      side: 'buy',
      client_id: clientId('probe'),
      mint,
      quote_lamports: amount,
      max_slippage_bps: CFG.slippageBps,
    },
  ];
}

await runBot({
  onBatch(state, batch) {
    if (startSlot === null) startSlot = batch.slot;
    absorbBatch(state, batch);
    const orders = [...manageHoldings(state, batch), ...maybeProbe(state, batch)];
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
