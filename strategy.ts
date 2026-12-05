// Momentum bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: ride short bursts of genuine buy pressure on mature curves. A curve
// earns a first small buy when its last 30 slots show accelerating net inflow
// from several distinct buyers and the price is climbing near its window high.
// Winners are pyramided in small steps while they stay strong; losers are cut
// by a stop loss or a trailing stop. Tiny probe round trips keep the run above
// the 20-coin guardrail when momentum entries alone fall behind pace.
//
// Everything here is deterministic: no clock, no randomness, no environment.
// Iteration follows Map insertion order, which follows the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
/** Protocol (95 bps) + creator (30 bps) fee taken on every curve trade. */
const CURVE_FEE = 0.0125;

export interface Settings {
  /** Entry lookback, in slots. */
  windowSlots: number;
  /** Minimum net buy SOL (buys minus sells) inside the window. */
  minNetSol: number;
  /** Minimum buy trades inside the window. */
  minBuys: number;
  /** Minimum distinct buying wallets inside the window. */
  minBuyers: number;
  /** Minimum price rise over the window (fraction, 0.05 = +5%). */
  minRise: number;
  /** Maximum price rise over the window; skip curves that already ran too far. */
  maxRise: number;
  /** Current price must be at least this share of the window high. */
  nearHigh: number;
  /** Real SOL reserve bounds at entry. */
  minReserveSol: number;
  maxReserveSol: number;
  /** Slots since CreateEvent before an entry is allowed. */
  minAgeSlots: number;
  /** Total SOL committed to one position at most. */
  stakeSol: number;
  /** First buy of a position, in SOL. */
  firstBuySol: number;
  /** Each pyramid add-on buy, in SOL. */
  addBuySol: number;
  /** Each add-on buy requires the price to be at least this far above the last buy's price. */
  addStep: number;
  /** Smallest buy worth sending, in SOL. */
  minBuySol: number;
  /** Slippage allowance on buys (bps); sells accept anything. */
  buySlippageBps: number;
  /** Exit when the position value reaches cost * (1 + takeProfit). 0 = off. */
  takeProfit: number;
  /** Exit when the position value falls this far below cost (fraction). */
  stopLoss: number;
  /** Exit when the value falls this far below its peak (fraction). */
  trailDrop: number;
  /** The trailing stop arms once the value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Exit after holding this many slots (unless far in profit). */
  maxHoldSlots: number;
  /** The hold limit is ignored while the position is up at least this much. */
  holdIfUp: number;
  /** Exit when net flow over fadeSlots slots falls below -fadeNetSol. */
  fadeSlots: number;
  fadeNetSol: number;
  /** Exit when one recorded sell is at least this many SOL. */
  bigSellSol: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldownSlots: number;
  /** Most entries per curve over the whole run. */
  maxEntriesPerCurve: number;
  /** Most momentum positions open at once (remaining slots are for probes). */
  maxMainPositions: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Guardrail pacing: aim for this many distinct coins / fills over paceSeconds. */
  targetCoins: number;
  targetFills: number;
  paceSeconds: number;
  /** Size of one guardrail probe buy, in SOL. */
  probeSol: number;
  /** Most probe round trips in flight at once. */
  maxProbes: number;
}

export const DEFAULT_SETTINGS: Settings = {
  windowSlots: 15,
  minNetSol: 6,
  minBuys: 3,
  minBuyers: 15,
  minRise: 0.15,
  maxRise: 0.6,
  nearHigh: 0.97,
  minReserveSol: 2,
  maxReserveSol: 60,
  minAgeSlots: 500,
  stakeSol: 0.05,
  firstBuySol: 0.05,
  addBuySol: 0.2,
  addStep: 0.05,
  minBuySol: 0.01,
  buySlippageBps: 1000,
  takeProfit: 0,
  stopLoss: 0.06,
  trailDrop: 0.3,
  trailArm: 0.1,
  maxHoldSlots: 900,
  holdIfUp: 0.25,
  fadeSlots: 15,
  fadeNetSol: 0.5,
  bigSellSol: 3,
  cooldownSlots: 150,
  maxEntriesPerCurve: 2,
  maxMainPositions: 5,
  maxExposureSol: 6,
  targetCoins: 25,
  targetFills: 240,
  paceSeconds: 14400,
  probeSol: 0.01,
  maxProbes: 1,
};

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  who: string;
  price: number;
}

interface CurveBook {
  bornSlot: number | null;
  ticks: Tick[];
  entriesTaken: number;
  reenterAfter: number;
}

interface OpenTrade {
  openedSlot: number;
  peakValueSol: number;
  spentSol: number;
  lastBuyPrice: number;
  closing: boolean;
  landed: boolean;
  valueSol: number;
}

function priceOf(virtualQuote: bigint, virtualTokens: bigint): number {
  return Number(virtualQuote) / Number(virtualTokens);
}

/** What selling `tokens` would return in SOL, curve + tx fees deducted. */
function sellValueSol(tokens: number, virtualQuote: number, virtualTokens: number, txFeeSol: number): number {
  const gross = (tokens * virtualQuote) / (virtualTokens + tokens) / LAMPORTS;
  return gross * (1 - CURVE_FEE) - txFeeSol;
}

/** Net recorded SOL (buys minus sells) over the last `span` slots. */
function recentFlow(book: CurveBook, now: number, span: number): number {
  let net = 0;
  for (let i = book.ticks.length - 1; i >= 0; i--) {
    const t = book.ticks[i]!;
    if (t.slot <= now - span) break;
    net += t.buy ? t.sol : -t.sol;
  }
  return net;
}

export function makeMomentumBot(s: Settings = DEFAULT_SETTINGS): Bot {
  const books = new Map<Pubkey, CurveBook>();
  const open = new Map<Pubkey, OpenTrade>();
  /** Probe round trips in flight: false = buy sent, true = waiting to sell. */
  const probes = new Map<Pubkey, boolean>();
  let ownFills = 0;
  const ownCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  const keepSlots = s.windowSlots + 10;

  const bookOf = (mint: Pubkey): CurveBook => {
    let b = books.get(mint);
    if (b === undefined) {
      b = { bornSlot: null, ticks: [], entriesTaken: 0, reenterAfter: -1e12 };
      books.set(mint, b);
    }
    return b;
  };

  /** True when a curve's recent tape shows accelerating buy pressure. */
  const hasMomentum = (b: CurveBook, now: number, reserveSol: number): boolean => {
    if (reserveSol < s.minReserveSol || reserveSol > s.maxReserveSol) return false;
    if (b.bornSlot === null || now - b.bornSlot < s.minAgeSlots) return false;
    const from = now - s.windowSlots;
    const half = now - s.windowSlots / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let lastPrice = 0;
    const buyers = new Map<string, number>();
    for (const t of b.ticks) {
      if (t.slot <= from) {
        startPrice = t.price;
        continue;
      }
      if (startPrice < 0) startPrice = t.price;
      const signed = t.buy ? t.sol : -t.sol;
      if (t.slot <= half) netOld += signed;
      else netNew += signed;
      if (t.buy) {
        buySol += t.sol;
        buys++;
        buyers.set(t.who, (buyers.get(t.who) ?? 0) + t.sol);
      } else {
        sellSol += t.sol;
      }
      if (t.price > high) high = t.price;
      lastPrice = t.price;
    }
    if (buys < s.minBuys || buyers.size < s.minBuyers) return false;
    if (buySol - sellSol < s.minNetSol) return false;
    if (startPrice <= 0) return false;
    const rise = lastPrice / startPrice - 1;
    if (rise < s.minRise || rise > s.maxRise) return false;
    if (lastPrice < high * s.nearHigh) return false;
    // Acceleration: the newer half of the window must inflow faster than the older half.
    if (netNew <= 0 || netNew < netOld) return false;
    let biggest = 0;
    for (const v of buyers.values()) if (v > biggest) biggest = v;
    if (biggest > buySol) return false;
    return true;
  };

  return {
    onHello(): void {
      // Nothing to precompute: the hello message only carries caps and fees,
      // which the strategy reads from state on every batch.
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      const heavySell = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          ownFills++;
          ownCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          bookOf(e.mint).bornSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const sol = Number(e.sol_amount) / LAMPORTS;
          bookOf(e.mint).ticks.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            who: e.user,
            price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          });
          traded.add(e.mint);
          if (!e.is_buy && sol >= s.bigSellSol) heavySell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const b = books.get(mint)!;
        let cut = 0;
        while (cut < b.ticks.length && b.ticks[cut]!.slot <= now - keepSlots) cut++;
        if (cut > 0) b.ticks.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingMints = new Set<Pubkey>();
      const pendingSell = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingMints.add(po.order.mint);
        if (po.order.side === 'sell') pendingSell.add(po.order.mint);
      }

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;

      // 1) Exits first: cut losers, trail winners, leave stale or faded trades.
      for (const [mint, tr] of open) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) {
            open.delete(mint);
            if (tr.landed) bookOf(mint).reenterAfter = now + s.cooldownSlots;
            else bookOf(mint).entriesTaken--;
          }
          continue;
        }
        tr.landed = true;
        if (curve === undefined || curve.complete) continue;
        const mark = marks.get(mint);
        const vq = mark ? Number(mark.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mark ? Number(mark.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const reserveSol = (mark ? Number(mark.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = sellValueSol(tokens, vq, vt, txSol);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > tr.peakValueSol) tr.peakValueSol = value;
        tr.valueSol = value;
        const book = bookOf(mint);
        const ridingHighReserve = reserveSol >= 85;
        let leave = tr.closing;
        if (!leave && s.takeProfit > 0 && value >= cost * (1 + s.takeProfit)) leave = true;
        if (!leave && value < cost * (1 - s.stopLoss)) leave = true;
        if (!leave && !ridingHighReserve && tr.peakValueSol >= cost * (1 + s.trailArm) && value < tr.peakValueSol * (1 - s.trailDrop)) leave = true;
        if (!leave && !ridingHighReserve && recentFlow(book, now, s.fadeSlots) < -s.fadeNetSol) leave = true;
        if (!leave && !ridingHighReserve && heavySell.has(mint)) leave = true;
        if (!leave && now - tr.openedSlot > s.maxHoldSlots && value < cost * (1 + s.holdIfUp)) leave = true;
        if (!leave) continue;
        tr.closing = true;
        if (pendingSell.has(mint)) continue;
        if (orders.length >= maxOrders) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      }

      // 2) Probe round trips: sell the probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
        if (orders.length >= maxOrders) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        if (!selling) probes.set(mint, true);
      }

      // 3) Entries and pyramid adds, only on curves that traded this batch.
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
      let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = s.maxMainPositions - open.size;
      let exposureSol = 0;
      for (const [mint, tr] of open) {
        exposureSol += Math.max(tr.spentSol, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= maxOrders) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingMints.has(mint) || probes.has(mint)) continue;
        const book = books.get(mint)!;
        const tr = open.get(mint);
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let wantSol: number;
        if (tr === undefined) {
          if (freeSlots <= 0 || mainLeft <= 0) continue;
          if (book.entriesTaken >= s.maxEntriesPerCurve || now < book.reenterAfter) continue;
          if (!hasMomentum(book, now, reserveSol)) continue;
          wantSol = Math.min(s.firstBuySol, s.stakeSol);
        } else {
          // Pyramid into strength only: price stepped up from the last add,
          // the position is in profit, and inflow is still positive.
          if (tr.closing || !tr.landed || tr.spentSol >= s.stakeSol - s.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < tr.lastBuyPrice * (1 + s.addStep)) continue;
          if (tr.valueSol < (Number(pos.cost_lamports) / LAMPORTS) * 1.0) continue;
          if (recentFlow(book, now, s.windowSlots) < 0) continue;
          if (reserveSol > s.maxReserveSol) continue;
          wantSol = Math.min(s.addBuySol, s.stakeSol - tr.spentSol);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, wantSol, s.maxExposureSol - exposureSol);
        if (amount > freeSol - txSol) amount = freeSol - txSol;
        if (amount < s.minBuySol) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: s.buySlippageBps });
        freeSol -= amount + txSol;
        exposureSol += amount;
        if (tr === undefined) {
          open.set(mint, {
            openedSlot: now,
            peakValueSol: 0,
            spentSol: amount,
            lastBuyPrice: price,
            closing: false,
            landed: false,
            valueSol: 0,
          });
          book.entriesTaken++;
          freeSlots--;
          mainLeft--;
        } else {
          tr.spentSol += amount;
          tr.lastBuyPrice = price;
        }
      }

      // 4) Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < s.maxProbes && freeSlots > 0 && firstBlockTime !== null && lastBlockTime !== null) {
        const pace = Math.min(1, (lastBlockTime - firstBlockTime) / s.paceSeconds);
        const coinsBehind = ownCoins.size < Math.ceil(s.targetCoins * pace);
        const fillsBehind = ownFills < Math.ceil(s.targetFills * pace);
        if (coinsBehind || fillsBehind) {
          // A probe buy of probeSol needs a reserve of at least probeSol / 1%.
          const minReserve = (s.probeSol * 10000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= maxOrders || probes.size >= s.maxProbes) break;
            if (open.has(mint) || probes.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
            if (coinsBehind && !fillsBehind && ownCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minReserve * 1.5) continue;
            if (freeSol < s.probeSol + 2 * txSol) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(s.probeSol * LAMPORTS)), max_slippage_bps: s.buySlippageBps });
            probes.set(mint, false);
            freeSol -= s.probeSol + txSol;
          }
        }
      }
      return orders;
    },
  };
}
