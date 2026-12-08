// Strategy for pump-paper-bot-6h: a deterministic launch sniper for the
// make.fun pump.fun replay (agent-fun/replay/v2).
//
// hello: the harness opens with capital, caps and fees. After that every
// batch carries one slot of events and this strategy answers with the
// orders for that slot — buys on fresh curves, sells to close.
//
// Idea, learned from the dev window itself: most fresh curves bleed, and
// the coins that survive their first slots are the ones whose price has
// barely moved from its create price with only a couple of early buyers
// — a flat, quiet tape. Coins that already pumped, or arrived with a
// crowd of buyers and a big creator buy, are usually someone else's exit
// liquidity. So this strategy only buys launches that are still near
// their create price (at most +10%), with at most three distinct early
// buyers, no creator sell, no big dump and net buying flow. Each buy is
// small (0.1 SOL target, capped at 1% of the curve's real reserve per
// reply), topped up in later slots toward the stake so a round trip can
// reach the 0.01 SOL the guardrail counts. Positions close fast: take
// profit at +20%, cut at -10%, never hold past 60 slots, leave at once
// when the creator sells, and trail the best price once a coin runs.
//
// Pure function of the batches it is fed: no clock, no randomness, no
// I/O, so the same batch of events always yields the same orders.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Lamports to aim for per coin. */
  stakeLamports: number;
  /** Buys after the first one, while the coin keeps qualifying (0 = off). */
  maxAdds: number;
  /** An add waits this many slots after the previous buy was decided. */
  addDelay: number;
  /** Adds are allowed this many slots past maxAge. */
  addWindow: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: number;
  /** Oldest age (slots after CreateEvent) at which a first buy may be decided. */
  maxAge: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: at most this many lamports. */
  maxDevBuy: number;
  /** Distinct non-creator buyers before entry, at most (anti-bundle). */
  maxBuyers: number;
  /** Distinct non-creator buyers before entry, at least (needs real demand). */
  minBuyers: number;
  /** Price now over the create price, as bps: at least this (10_000 = 1x). */
  minRunupBps: number;
  /** Price now over the create price, as bps: at most this (10_000 = 1x). */
  maxRunupBps: number;
  /** Recent-flow window (slots) and what it must show (net lamports). */
  flowWindow: number;
  minFlowLamports: number;
  /** Lamports sold by others / lamports bought, as bps, at most. */
  maxSellRatioBps: number;
  /** Largest single non-creator sell, as bps of real SOL before it, at most. */
  maxBigSellBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** Trailing stop: once up at least this, exit on a fall of trailBps from the best. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Entry dip: price now must be at least this many bps below the price
      dipLookback slots ago (0 = off). Buys the dip, so the 2-slot fill
      latency works for the buyer instead of against it. */
  dipBps: number;
  dipLookback: number;
  /** Slippage allowed on every order (bps). */
  slippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  stakeLamports: 100_000_000,
  maxAdds: 2,
  addDelay: 3,
  addWindow: 20,
  minBuyLamports: 5_000_000,
  maxAge: 4,
  minRealSol: 300_000_000,
  maxRealSol: 30_000_000_000,
  maxDevBuy: 2_500_000_000,
  maxBuyers: 3,
  minBuyers: 0,
  minRunupBps: 0,
  maxRunupBps: 11_000,
  flowWindow: 10,
  minFlowLamports: 0,
  maxSellRatioBps: 5_000,
  maxBigSellBps: 2_000,
  tpBps: 2_000,
  slBps: 1_000,
  trailArmBps: 2_500,
  trailBps: 1_000,
  maxHold: 60,
  staleSlots: 120,
  exitOnDevSell: true,
  dipBps: 0,
  dipLookback: 3,
  slippageBps: 10_000,
};

const CURVE_FEE_BPS = 125n; // protocol 95 + creator 30 bps charged on sells

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Tape {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  devSold: boolean;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  lastTradeSlot: number;
  recent: Tick[];
  boughtOnce: boolean;
  /** Lamports spent on buys sent so far (all tranches). */
  spent: bigint;
  /** Buys sent so far (first buy + adds). */
  buysSent: number;
  lastBuySlot: number;
  done: boolean;
  complete: boolean;
  /** Recent per-slot prices (vq, vt) for the dip check. */
  prices: { slot: number; vq: bigint; vt: bigint }[];
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
}

/** What selling `tokens` against reserves (vq, vt) pays after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();
  const stake = BigInt(P.stakeLamports);
  const minBuy = BigInt(P.minBuyLamports);

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        tapes.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          devSold: false,
          trades: 0,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          bigSellBps: 0n,
          lastTradeSlot: e.slot,
          recent: [],
          boughtOnce: false,
          spent: 0n,
          buysSent: 0,
          lastBuySlot: 0,
          done: false,
          complete: false,
          prices: [],
        });
      } else if (e.event === 'TradeEvent') {
        const t = tapes.get(e.mint);
        if (t === undefined) continue;
        const sol = BigInt(e.sol_amount);
        t.trades += 1;
        t.lastTradeSlot = e.slot;
        t.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        const isDev = e.user === t.creator;
        if (e.is_buy) {
          t.bought += sol;
          if (isDev && e.slot === t.createSlot) t.devBuy += sol;
          else if (!isDev) t.buyers.add(e.user);
        } else if (isDev) {
          t.devSold = true;
        } else {
          t.soldByOthers += sol;
          const before = BigInt(e.real_quote_reserves) + sol;
          if (before > 0n) {
            const bps = (sol * BPS) / before;
            if (bps > t.bigSellBps) t.bigSellBps = bps;
          }
        }
      } else {
        const t = tapes.get(e.mint);
        if (t !== undefined) {
          t.complete = true;
          t.done = true;
        }
      }
    }
  }

  /** Net lamports bought minus sold over the last flowWindow slots. */
  function flow(t: Tape, slot: number): bigint {
    const from = slot - P.flowWindow;
    let drop = 0;
    while (drop < t.recent.length && t.recent[drop]!.slot <= from) drop++;
    if (drop > 0) t.recent.splice(0, drop);
    let net = 0n;
    for (const tick of t.recent) net += tick.isBuy ? tick.sol : -tick.sol;
    return net;
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'buy') return true;
    }
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'sell') return true;
    }
    return false;
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      // Snapshot this slot's price for every live candidate (dip check).
      for (const t of tapes.values()) {
        if (t.done || t.complete || t.boughtOnce) continue;
        const curve = state.curves.get(t.mint);
        if (curve === undefined) continue;
        t.prices.push({ slot: state.slot, vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves });
        while (t.prices.length > 8) t.prices.shift();
      }
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      // Fills: track what actually landed; drop held records the harness closed.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          const t = tapes.get(f.mint);
          held.set(f.mint, {
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            best: 0n,
            devSoldAtOpen: t?.devSold ?? false,
          });
        }
      }
      for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) {
          held.delete(mint);
        }
      }

      // ---- exits first: every open position gets a fresh look each slot ----
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const t = tapes.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: t?.devSold ?? false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const curve = state.curves.get(mint);
          if (curve === undefined) continue;
          mk = { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(P.slBps))) exit = true;
          if (
            h.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) &&
            value * BPS <= h.best * (BPS - BigInt(P.trailBps))
          ) {
            exit = true;
          }
        }
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (t !== undefined) {
          if (P.exitOnDevSell && t.devSold && !h.devSoldAtOpen) exit = true;
          if (state.slot - t.lastTradeSlot >= P.staleSlots) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.slippageBps });
        selling.add(mint);
        if (t !== undefined) t.done = true;
      }

      // ---- entries: one buy per fresh coin, only inside its entry window ----
      // Buys after the first top the position up toward the stake, so a coin
      // whose first buy was capped small by its young real reserve can still
      // grow into a full round trip (the guardrail counts round trips of at
      // least 0.01 SOL per coin).
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const t of tapes.values()) {
        if (orders.length >= cap) break;
        if (t.done || t.complete) continue;
        const age = state.slot - t.createSlot;
        const isAdd = t.buysSent > 0;
        if (!isAdd && age > P.maxAge) {
          t.done = true;
          continue;
        }
        if (isAdd && age > P.maxAge + P.addWindow) {
          t.done = true;
          continue;
        }
        const curve = state.curves.get(t.mint);
        if (curve === undefined || curve.complete) continue;
        if (t.devSold) {
          if (!isAdd) t.done = true;
          continue;
        }
        // Price must not already have run away from its create price.
        const runup = (curve.virtual_quote_reserves * t.vt0 * BPS) / (curve.virtual_token_reserves * t.vq0);
        if (runup > BigInt(P.maxRunupBps) || runup < BigInt(P.minRunupBps)) continue;
        if (isAdd) {
          if (t.buysSent > P.maxAdds) continue;
          if (state.slot - t.lastBuySlot < P.addDelay) continue;
          if (!state.positions.has(t.mint) && !hasPendingBuy(state, t.mint)) continue;
          const room = stake - t.spent;
          if (room < minBuy) continue;
          const addMax = state.maxBuyLamports(t.mint);
          const addAmount = room < addMax ? room : addMax;
          if (addAmount < minBuy) continue;
          if (free < addAmount + tx) continue;
          orders.push({ side: 'buy', mint: t.mint, quote_lamports: addAmount, max_slippage_bps: P.slippageBps });
          free -= addAmount + tx;
          t.spent += addAmount;
          t.buysSent += 1;
          t.lastBuySlot = state.slot;
          continue;
        }
        if (open >= state.hello.caps.max_open_positions) continue;
        // Rug filter: the creator must not have sold, and the launch must
        // not be a bundled cluster waiting to dump.
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(P.minRealSol) || rq > BigInt(P.maxRealSol)) continue;
        if (t.devBuy > BigInt(P.maxDevBuy)) continue;
        if (t.buyers.size > P.maxBuyers || t.buyers.size < P.minBuyers) continue;
        if (t.bought > 0n && t.soldByOthers * BPS > t.bought * BigInt(P.maxSellRatioBps)) continue;
        if (t.bigSellBps > BigInt(P.maxBigSellBps)) continue;
        // Dip entry: only buy when the price has pulled back from where it
        // was dipLookback slots ago, so the fill latency buys the dip.
        if (P.dipBps > 0) {
          let then: { slot: number; vq: bigint; vt: bigint } | undefined;
          for (let i = t.prices.length - 1; i >= 0; i--) {
            if (t.prices[i]!.slot <= state.slot - P.dipLookback) {
              then = t.prices[i];
              break;
            }
          }
          if (then === undefined) continue;
          const nowP = (curve.virtual_quote_reserves * then.vt * BPS) / (curve.virtual_token_reserves * then.vq);
          if (nowP > BPS - BigInt(P.dipBps)) continue;
        }
        // Recent tape must show net buying, not a sell-off in progress.
        if (flow(t, state.slot) < BigInt(P.minFlowLamports)) continue;
        const maxBuy = state.maxBuyLamports(t.mint);
        const amount = stake < maxBuy ? stake : maxBuy;
        if (amount < minBuy) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: t.mint, quote_lamports: amount, max_slippage_bps: P.slippageBps });
        free -= amount + tx;
        t.spent += amount;
        t.buysSent += 1;
        t.lastBuySlot = state.slot;
        t.boughtOnce = true;
        open += 1;
      }
      return orders;
    },
  };
}
