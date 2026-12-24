// Clean Pump.fun 6H paper-trading bot: tiny crowd probes, hard cuts, press proven runners.
//
// Idea, from studying the dev window: most coins die, a few run to graduation, and the
// order-size cap (1% of real reserve per reply) means size can only be built by adding
// slice after slice into a coin that is already proving itself. So this bot spends most
// of its life probing young coins that show broad buying (several distinct buyers and
// real buy volume inside a short slot window) with a stake of at most 0.03 SOL, cuts a
// probe fast when it slips 10% or stalls, and only presses — repeated cap-sized slices,
// up to a per-position cost ceiling — into positions already up at least 20% with buy
// flow still dominating and price near its peak. Winners bank 30% at 3x and trail the
// rest wide, so a graduation run is ridden rather than clipped. A cash reserve is kept
// so pressing a runner never starves for funds, and a coin that was exited is left alone
// for a cooldown before it can be probed again. Everything is deterministic: fixed
// thresholds, candidates ranked by score then mint address, no clock, no randomness.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// --- probe entry ---
const WINDOW = 60; // slots of flow history kept per coin
const MAX_AGE = 3000; // probe only reasonably young coins
const RQ_LO = 2; // real SOL reserve band for a probe
const RQ_HI = 9;
const MIN_BUYERS = 3; // distinct buyers inside the window
const MIN_BUY_VOL = 0.3; // SOL of buys inside the window
const MAX_SELL_RATIO = 1.0; // sell volume may not exceed buy volume
const MIN_TRADES = 20;
const ENTRY_MAX = 0.03; // SOL per probe
const COOLDOWN = 2000; // slots before re-probing an exited coin

// --- exits ---
const STOP_LOSS = 0.1;
const TRAIL_ARM = 2.5; // peak mark / cost that arms the trailing stop
const TRAIL = 0.55;
const TIME_STOP = 700; // slots
const TIME_MIN = 0.9; // mark / cost needed to survive the time stop
const FLOW_EXIT = 3; // sell volume multiple of buy volume that forces an exit
const FLOW_MIN = 1.5; // SOL of sells needed for the flow exit
const TP_MULT = 3; // bank part of the position here
const TP_FRAC = 0.45;

// --- pressing a proven runner ---
const ADD_GAP = 3; // slots between slices
const ADD_MIN = 1.2; // mark / cost needed before adding
const ADD_FLOW = 1.0; // buy volume must be at least this multiple of sell volume
const ADD_NEAR_PEAK = 0.9; // price at least this fraction of the position's peak price
const POS_CAP = 5.5; // SOL of total cost per position
const ADD_MAX = 0.45; // SOL per slice
const ADD_CASH_FRAC = 0.2;
const ADD_MAX_RQ = 82; // stop adding near graduation reserve
const RESERVE = 3; // SOL of cash kept back

const BUY_SLIPPAGE_BPS = 10_000;
const SELL_SLIPPAGE_BPS = 10_000;

interface Flow {
  queue: { slot: number; buy: boolean; amt: number; user: string }[];
  head: number;
  buyVol: number;
  sellVol: number;
  buyers: Map<string, number>;
}

interface Held {
  entrySlot: number;
  peakMark: number;
  peakPrice: number;
  lastAddSlot: number;
  banked: boolean;
}

const flows = new Map<string, Flow>();
const held = new Map<string, Held>();
const lastExit = new Map<string, number>();

function flowOf(mint: string): Flow {
  let f = flows.get(mint);
  if (!f) {
    f = { queue: [], head: 0, buyVol: 0, sellVol: 0, buyers: new Map() };
    flows.set(mint, f);
  }
  return f;
}

function pushTrade(mint: string, slot: number, buy: boolean, amt: number, user: string): void {
  const f = flowOf(mint);
  f.queue.push({ slot, buy, amt, user });
  if (buy) {
    f.buyVol += amt;
    f.buyers.set(user, (f.buyers.get(user) ?? 0) + 1);
  } else {
    f.sellVol += amt;
  }
  while (f.head < f.queue.length && f.queue[f.head].slot <= slot - WINDOW) {
    const old = f.queue[f.head++];
    if (old.buy) {
      f.buyVol -= old.amt;
      const n = (f.buyers.get(old.user) ?? 1) - 1;
      if (n <= 0) f.buyers.delete(old.user);
      else f.buyers.set(old.user, n);
    } else {
      f.sellVol -= old.amt;
    }
  }
  if (f.head > 512) {
    f.queue.splice(0, f.head);
    f.head = 0;
  }
}

// Approximate what selling `tokens` would return, from the curve's latest reserves.
function markSol(vq: bigint, vt: bigint, rq: bigint, tokens: bigint): number {
  if (tokens <= 0n || vt <= 0n) return 0;
  const t = Number(tokens);
  const gross = (t * Number(vq)) / (Number(vt) + t) / SOL;
  const cap = Number(rq) / SOL;
  return Math.min(gross, cap > 0 ? cap : gross) * 0.9875;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'TradeEvent') {
        pushTrade(e.mint, e.slot, e.is_buy, Number(e.quote_amount) / SOL, e.user);
        touched.add(e.mint);
      }
    }
    // Learn entries/exits from fills so position bookkeeping follows reality.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy' && !held.has(fill.mint)) {
        const c = state.curves.get(fill.mint);
        held.set(fill.mint, {
          entrySlot: fill.slot,
          peakMark: 0,
          peakPrice: c && c.virtual_token_reserves > 0n
            ? Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves)
            : 0,
          lastAddSlot: fill.slot,
          banked: false,
        });
      }
      if (fill.side === 'sell' && !state.positions.has(fill.mint)) {
        held.delete(fill.mint);
        lastExit.set(fill.mint, fill.slot);
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    const orders: OrderInput[] = [];
    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
      else pendingSell.add(p.order.mint);
    }
    let freeCash = Number(state.freeCashLamports()) / SOL;

    // Manage held positions: exits first, then banking, then pressing.
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      let h = held.get(mint);
      if (!h) {
        h = { entrySlot: slot, peakMark: 0, peakPrice: 0, lastAddSlot: slot, banked: false };
        held.set(mint, h);
      }
      const cost = Number(pos.cost_lamports) / SOL;
      if (cost <= 0) continue;
      const mark = markSol(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        curve.real_quote_reserves,
        pos.token_amount,
      );
      if (mark > h.peakMark) h.peakMark = mark;
      const price = curve.virtual_token_reserves > 0n
        ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves)
        : 0;
      if (price > h.peakPrice) h.peakPrice = price;
      const mult = mark / cost;
      const f = flowOf(mint);

      const exit =
        mult < 1 - STOP_LOSS ||
        (h.peakMark > cost * TRAIL_ARM && mark < h.peakMark * (1 - TRAIL)) ||
        (slot - h.entrySlot > TIME_STOP && mult < TIME_MIN) ||
        (f.sellVol > f.buyVol * FLOW_EXIT && f.sellVol > FLOW_MIN && mult < 1.3);
      if (exit) {
        if (!pendingSell.has(mint)) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
        }
        continue;
      }
      if (!h.banked && mult >= TP_MULT) {
        h.banked = true;
        orders.push({
          side: 'sell',
          mint,
          token_amount: (pos.token_amount * BigInt(Math.round(TP_FRAC * 1000))) / 1000n,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
      const rq = Number(curve.real_quote_reserves) / SOL;
      if (
        !pendingBuy.has(mint) &&
        slot - h.lastAddSlot >= ADD_GAP &&
        mult >= ADD_MIN &&
        f.buyVol >= f.sellVol * ADD_FLOW &&
        price >= h.peakPrice * ADD_NEAR_PEAK &&
        cost < POS_CAP &&
        rq < ADD_MAX_RQ
      ) {
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const amt = Math.min(cap, ADD_MAX, freeCash * ADD_CASH_FRAC);
        if (amt >= 0.01 && freeCash - amt > RESERVE) {
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(amt * SOL)),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          h.lastAddSlot = slot;
          freeCash -= amt;
        }
      }
    }

    // Probe new coins with whatever position slots are free.
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsFree > 0) {
      const candidates: { score: number; mint: string }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
        if (slot - (lastExit.get(mint) ?? -1e9) < COOLDOWN) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || curve.created_slot === null) continue;
        const rq = Number(curve.real_quote_reserves) / SOL;
        const f = flowOf(mint);
        if (
          slot - curve.created_slot <= MAX_AGE &&
          rq >= RQ_LO &&
          rq <= RQ_HI &&
          f.buyers.size >= MIN_BUYERS &&
          f.buyVol >= MIN_BUY_VOL &&
          f.sellVol <= f.buyVol * MAX_SELL_RATIO &&
          curve.trades >= MIN_TRADES
        ) {
          candidates.push({ score: f.buyers.size + f.buyVol, mint });
        }
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const { mint } of candidates) {
        if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const amt = Math.min(cap, ENTRY_MAX, freeCash * 0.15);
        if (amt >= 0.01 && freeCash - amt > RESERVE) {
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(amt * SOL)),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          freeCash -= amt;
          slotsFree -= 1;
        }
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
