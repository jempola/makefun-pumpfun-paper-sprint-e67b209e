// Pump.fun 6H paper sprint — selective early-breakout bot that rides runners.
//
// Idea: most pump.fun coins die within minutes, but a few run 5-15x. A fixed
// take-profit throws the runners away, so this bot buys small, buys only coins
// that already show a live-launch signature (several unrelated buyers, buy-heavy
// flow, a modest run-up from create, creator still holding), then holds with a
// trailing stop and a stop loss. It pyramids into positions that keep running
// while fresh buy flow arrives. Everything is decided from the slot number and
// the events in each batch, so two runs produce identical orders.
//
// Entry point: main.ts calls createStrategy(PARAMS) and hands it to runBot.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

export interface Params {
  /** SOL staked on a first entry. */
  stakeLamports: bigint;
  /** SOL staked on a probe round trip (guardrail insurance). */
  probeLamports: bigint;
  /** Entry window in slots after the CreateEvent. */
  entryAgeMin: number;
  entryAgeMax: number;
  /** Real SOL reserve band a coin must sit in to enter. */
  reserveMinLamports: bigint;
  reserveMaxLamports: bigint;
  /** Distinct non-creator buyers required. */
  minBuyers: number;
  /** Buy trades required. */
  minBuyTrades: number;
  /** Buy SOL must be at least this many times sell SOL. */
  minBuySellRatio: number;
  /** Run-up vs the create price, inclusive band. */
  runUpMin: number;
  runUpMax: number;
  /** Largest single non-creator buy may not exceed this share of buy SOL. */
  maxLargestBuyShare: number;
  /** Creator's own buys must stay under this. */
  maxCreatorBuyLamports: bigint;
  /** Recent-window (slots) net buy flow required at entry. */
  flowWindowSlots: number;
  minFlowLamports: bigint;
  minFlowBuyers: number;
  /** Stop loss: sell when value / cost falls under this. */
  stopLossRatio: number;
  /** Trailing stop arms once value / cost reaches this. */
  trailArmRatio: number;
  /** ...then sells when value / peak falls under this. */
  trailKeepRatio: number;
  /** Fixed take-profit: sell all once value / cost reaches this (0 = off). */
  takeProfitRatio: number;
  /** Sell when no trade for this many slots. */
  staleSlots: number;
  /** Sell after holding this many slots at most. */
  maxHoldSlots: number;
  /** Pyramid: add while up at least this much and fresh flow arrives. */
  pyramidMinRatio: number;
  pyramidFlowLamports: bigint;
  pyramidMaxLamports: bigint;
  /** Probe pacing: start probing once this many coins were created... */
  probeAfterCreates: number;
  /** ...and fewer than this many coins were entered. */
  probeBelowEntered: number;
  /** Hard cap on probe buys in a run (probes are guardrail insurance, not alpha). */
  probeMaxTotal: number;
  /** Probe entry: looser buyer/trade counts. */
  probeMinBuyers: number;
  probeMinBuyTrades: number;
  /** Probe exits: sell after this many slots or at this loss ratio. */
  probeMaxHoldSlots: number;
  probeStopRatio: number;
  /** Slippage allowance on buys and sells (bps). */
  slippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  // Tuned on the dev window with the kit's own sim (sweeps in scratch/tools):
  // tight early-breakout entries, no pyramiding (adds lost money in every
  // sweep: they dilute the trailing stop's peak), no fixed take-profit
  // (it cuts the runners that make the PnL), trailing stop keeps 75% of peak.
  stakeLamports: (LAMPORTS_PER_SOL * 6n) / 100n,
  probeLamports: (LAMPORTS_PER_SOL * 12n) / 1000n,
  entryAgeMin: 1,
  entryAgeMax: 10,
  reserveMinLamports: LAMPORTS_PER_SOL * 2n,
  reserveMaxLamports: LAMPORTS_PER_SOL * 85n,
  minBuyers: 4,
  minBuyTrades: 6,
  minBuySellRatio: 3,
  runUpMin: 1.15,
  runUpMax: 1.45,
  maxLargestBuyShare: 0.5,
  maxCreatorBuyLamports: LAMPORTS_PER_SOL * 2n,
  flowWindowSlots: 8,
  minFlowLamports: (LAMPORTS_PER_SOL * 2n) / 100n,
  minFlowBuyers: 2,
  stopLossRatio: 0.7,
  trailArmRatio: 1.1,
  trailKeepRatio: 0.75,
  takeProfitRatio: 0,
  staleSlots: 200,
  maxHoldSlots: 4500,
  pyramidMinRatio: 2,
  pyramidFlowLamports: (LAMPORTS_PER_SOL * 5n) / 100n,
  // Pyramid disabled: max add size equals the first stake, so invested is
  // never under the cap and no add is ever sent.
  pyramidMaxLamports: (LAMPORTS_PER_SOL * 5n) / 100n,
  probeAfterCreates: 100,
  probeBelowEntered: 10,
  probeMaxTotal: 8,
  probeMinBuyers: 2,
  probeMinBuyTrades: 3,
  probeMaxHoldSlots: 80,
  probeStopRatio: 0.75,
  slippageBps: 1000,
};

/** One trade remembered for flow windows. */
interface TradeNote {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: string;
}

/** Everything remembered about one coin. */
interface Coin {
  mint: string;
  createdSlot: number;
  creator: string;
  createPrice: number; // virtual SOL per token at create
  buySol: bigint;
  sellSol: bigint;
  buyTrades: number;
  sellTrades: number;
  buyers: Set<string>;
  creatorBuySol: bigint;
  creatorSold: boolean;
  largestBuy: bigint;
  lastTradeSlot: number;
  trades: TradeNote[];
  decided: boolean; // entry decision made (entered or rejected)
  entered: boolean;
  probe: boolean;
}

/** A live position and its exit bookkeeping. */
interface PositionBook {
  mint: string;
  entrySlot: number;
  peakRatio: number; // best value / cost seen
  invested: bigint; // SOL spent on buys that filled
  adds: number;
  probe: boolean;
  lastTradeSlot: number;
}

export function createStrategy(p: Params) {
  const coins = new Map<string, Coin>();
  const books = new Map<string, PositionBook>();
  // client_id -> what the order was, so fills can update the books.
  const sent = new Map<string, { kind: 'entry' | 'add' | 'probe' | 'exit'; mint: string }>();
  let nextId = 1;
  let createsSeen = 0;
  let enteredCount = 0;
  let probesDone = 0;
  let roundTrips = 0;

  function priceOf(state: BotState, mint: string): number {
    const c = state.curves.get(mint);
    if (!c) return 0;
    if (c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  }

  function valueRatio(state: BotState, mint: string): number {
    const pos = state.positions.get(mint);
    if (!pos || pos.cost_lamports === 0n) return 0;
    const price = priceOf(state, mint);
    if (price <= 0) return 0;
    // price is lamports per base token unit, so tokens * price is lamports.
    const value = Number(pos.token_amount) * price;
    return value / Number(pos.cost_lamports);
  }

  /** Net buy flow (lamports) and distinct buyers inside the last `window` slots. */
  function recentFlow(coin: Coin, nowSlot: number, window: number): { net: bigint; buyers: number } {
    let net = 0n;
    const buyers = new Set<string>();
    for (const t of coin.trades) {
      if (nowSlot - t.slot > window) continue;
      net += t.isBuy ? t.sol : -t.sol;
      if (t.isBuy) buyers.add(t.user);
    }
    return { net, buyers: buyers.size };
  }

  function noteTrade(coin: Coin, slot: number, isBuy: boolean, sol: bigint, user: string): void {
    coin.trades.push({ slot, isBuy, sol, user });
    if (coin.trades.length > 60) coin.trades.splice(0, coin.trades.length - 60);
    coin.lastTradeSlot = slot;
    if (isBuy) {
      coin.buySol += sol;
      coin.buyTrades += 1;
      if (user === coin.creator) {
        coin.creatorBuySol += sol;
      } else {
        coin.buyers.add(user);
        if (sol > coin.largestBuy) coin.largestBuy = sol;
      }
    } else {
      coin.sellSol += sol;
      coin.sellTrades += 1;
      if (user === coin.creator) coin.creatorSold = true;
    }
  }

  function entryOk(state: BotState, coin: Coin, nowSlot: number): boolean {
    const age = nowSlot - coin.createdSlot;
    if (age < p.entryAgeMin || age > p.entryAgeMax) return false;
    const curve = state.curves.get(coin.mint);
    if (!curve || curve.complete) return false;
    const real = curve.real_quote_reserves;
    if (real < p.reserveMinLamports || real > p.reserveMaxLamports) return false;
    if (coin.buyers.size < p.minBuyers) return false;
    if (coin.buyTrades < p.minBuyTrades) return false;
    if (coin.creatorSold) return false;
    if (coin.creatorBuySol > p.maxCreatorBuyLamports) return false;
    if (coin.sellSol > 0n && coin.buySol < BigInt(p.minBuySellRatio) * coin.sellSol) return false;
    if (coin.buySol > 0n && coin.largestBuy * 100n > coin.buySol * BigInt(Math.round(p.maxLargestBuyShare * 100))) return false;
    const price = priceOf(state, coin.mint);
    if (price <= 0 || coin.createPrice <= 0) return false;
    const runUp = price / coin.createPrice;
    if (runUp < p.runUpMin || runUp > p.runUpMax) return false;
    const flow = recentFlow(coin, nowSlot, p.flowWindowSlots);
    if (flow.net < p.minFlowLamports) return false;
    if (flow.buyers < p.minFlowBuyers) return false;
    return true;
  }

  function probeOk(state: BotState, coin: Coin, nowSlot: number): boolean {
    const age = nowSlot - coin.createdSlot;
    if (age < p.entryAgeMin || age > p.entryAgeMax + 8) return false;
    const curve = state.curves.get(coin.mint);
    if (!curve || curve.complete) return false;
    if (curve.real_quote_reserves < LAMPORTS_PER_SOL / 2n) return false;
    if (coin.buyers.size < p.probeMinBuyers) return false;
    if (coin.buyTrades < p.probeMinBuyTrades) return false;
    if (coin.creatorSold) return false;
    if (coin.buySol <= coin.sellSol) return false;
    const price = priceOf(state, coin.mint);
    if (price <= 0 || coin.createPrice <= 0) return false;
    const runUp = price / coin.createPrice;
    if (runUp < 1.0 || runUp > 1.8) return false;
    return true;
  }

  function newId(prefix: string): string {
    return `${prefix}${nextId++}`;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const nowSlot = batch.slot;
      const orders: OrderInput[] = [];
      const txFee = state.txFeeLamports();

      // 1. Fold this batch's events into the per-coin tape.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          createsSeen += 1;
          const createPrice =
            e.virtual_token_reserves === '0'
              ? 0
              : Number(e.virtual_sol_reserves) / Number(e.virtual_token_reserves);
          coins.set(e.mint, {
            mint: e.mint,
            createdSlot: e.slot,
            creator: e.creator,
            createPrice,
            buySol: 0n,
            sellSol: 0n,
            buyTrades: 0,
            sellTrades: 0,
            buyers: new Set(),
            creatorBuySol: 0n,
            creatorSold: false,
            largestBuy: 0n,
            lastTradeSlot: e.slot,
            trades: [],
            decided: false,
            entered: false,
            probe: false,
          });
        } else if (e.event === 'TradeEvent') {
          const coin = coins.get(e.mint);
          if (coin) noteTrade(coin, e.slot, e.is_buy, BigInt(e.sol_amount), e.user);
        } else if (e.event === 'CompleteEvent') {
          const coin = coins.get(e.mint);
          if (coin) {
            coin.decided = true;
            books.delete(e.mint);
          }
        }
      }

      // 2. Fold fills: update position books, count round trips.
      for (const f of batch.fills) {
        const info = sent.get(f.client_id);
        if (!info) continue;
        sent.delete(f.client_id);
        if (f.status !== 'filled') continue;
        if (info.kind === 'entry' || info.kind === 'add' || info.kind === 'probe') {
          const book = books.get(info.mint);
          if (book) {
            book.invested += BigInt(f.quote_lamports);
            if (info.kind === 'add') book.adds += 1;
          } else {
            books.set(info.mint, {
              mint: info.mint,
              entrySlot: nowSlot,
              peakRatio: 1,
              invested: BigInt(f.quote_lamports),
              adds: 0,
              probe: info.kind === 'probe',
              lastTradeSlot: nowSlot,
            });
          }
        } else if (info.kind === 'exit') {
          if (books.has(info.mint)) {
            books.delete(info.mint);
            roundTrips += 1;
          }
        }
      }
      // Harness closes (complete/flatten) also end positions; drop stale books.
      for (const mint of [...books.keys()]) {
        if (!state.positions.has(mint)) books.delete(mint);
      }

      // 3. Exits first: every held position gets checked against its rules.
      let free = state.freeCashLamports();
      for (const [mint, pos] of state.positions) {
        const book = books.get(mint);
        const curve = state.curves.get(mint);
        if (!curve) continue;
        const coin = coins.get(mint);
        const ratio = valueRatio(state, mint);
        if (ratio <= 0) continue;
        if (book) {
          if (ratio > book.peakRatio) book.peakRatio = ratio;
          if (coin) book.lastTradeSlot = coin.lastTradeSlot;
        }
        const peak = book ? book.peakRatio : ratio;
        const held = book ? nowSlot - book.entrySlot : 0;
        const isProbe = book ? book.probe : false;
        let sell = false;
        if (coin && coin.creatorSold) sell = true;
        else if (ratio < p.stopLossRatio) sell = true;
        else if (isProbe && ratio < p.probeStopRatio) sell = true;
        else if (peak >= p.trailArmRatio && ratio < peak * p.trailKeepRatio) sell = true;
        else if (p.takeProfitRatio > 0 && ratio >= p.takeProfitRatio) sell = true;
        else if (isProbe && held >= p.probeMaxHoldSlots) sell = true;
        else if (!isProbe && held >= p.maxHoldSlots) sell = true;
        else if (coin && nowSlot - coin.lastTradeSlot >= p.staleSlots) sell = true;
        if (!sell) continue;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const id = newId('x');
        const sellOrder: SellInput = {
          side: 'sell',
          client_id: id,
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: p.slippageBps,
        };
        orders.push(sellOrder);
        sent.set(id, { kind: 'exit', mint });
        free -= txFee;
      }

      // 4. Pyramid adds into runners with fresh buy flow.
      for (const [mint, book] of books) {
        if (book.probe) continue;
        if (book.invested >= p.pyramidMaxLamports) continue;
        const pos = state.positions.get(mint);
        if (!pos) continue;
        const ratio = valueRatio(state, mint);
        if (ratio < p.pyramidMinRatio) continue;
        const coin = coins.get(mint);
        if (!coin) continue;
        const flow = recentFlow(coin, nowSlot, 5);
        if (flow.net < p.pyramidFlowLamports) continue;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const cap = state.maxBuyLamports(mint);
        if (cap < LAMPORTS_PER_SOL / 100n) continue;
        const amount = cap < p.stakeLamports ? cap : p.stakeLamports;
        if (free < amount + txFee) continue;
        const id = newId('a');
        const buy: BuyInput = {
          side: 'buy',
          client_id: id,
          mint,
          quote_lamports: amount,
          max_slippage_bps: p.slippageBps,
        };
        orders.push(buy);
        sent.set(id, { kind: 'add', mint });
        free -= amount + txFee;
      }

      // 5. New entries: undecided coins in their entry window, oldest first.
      const probing =
        createsSeen >= p.probeAfterCreates &&
        enteredCount + probesDone < p.probeBelowEntered &&
        probesDone < p.probeMaxTotal;
      const undecided: Coin[] = [];
      for (const coin of coins.values()) {
        if (coin.decided) continue;
        const age = nowSlot - coin.createdSlot;
        if (age > p.entryAgeMax + 8) {
          coin.decided = true; // window passed, never entered
          continue;
        }
        undecided.push(coin);
      }
      undecided.sort((a, b) => a.createdSlot - b.createdSlot);
      for (const coin of undecided) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
        const isEntry = entryOk(state, coin, nowSlot);
        const isProbe = !isEntry && probing && probeOk(state, coin, nowSlot);
        if (!isEntry && !isProbe) continue;
        const stake = isEntry ? p.stakeLamports : p.probeLamports;
        const cap = state.maxBuyLamports(coin.mint);
        if (cap < LAMPORTS_PER_SOL / 100n) continue;
        const amount = cap < stake ? cap : stake;
        if (free < amount + txFee) continue;
        coin.decided = true;
        coin.entered = true;
        coin.probe = isProbe;
        if (isEntry) enteredCount += 1;
        else probesDone += 1;
        const id = newId(isEntry ? 'e' : 'p');
        const buy: BuyInput = {
          side: 'buy',
          client_id: id,
          mint: coin.mint,
          quote_lamports: amount,
          max_slippage_bps: p.slippageBps,
        };
        orders.push(buy);
        sent.set(id, { kind: isEntry ? 'entry' : 'probe', mint: coin.mint });
        free -= amount + txFee;
      }

      // 6. Prune dead coins to bound memory: undecided coins long past their
      // window, and decided coins with no position and no recent trade.
      for (const [mint, coin] of coins) {
        if (books.has(mint)) continue;
        if (nowSlot - coin.lastTradeSlot > 5000) coins.delete(mint);
      }

      return orders;
    },
  };
}
