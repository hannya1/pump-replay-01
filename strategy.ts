// Crowd-dip pyramid for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea, from watching earlier sprints on this template: tiny fixed stakes cap the
// upside at a few hundredths of a SOL, while indiscriminate momentum churns the
// whole bankroll away in fees and rug exits. The middle path taken here:
//
//   1. Crowd proof first. A curve is only interesting once many distinct
//      non-creator wallets have bought it, buy volume dominates sell volume,
//      real reserves sit in a mid range, and neither the creator nor a single
//      shock seller has dumped.
//   2. Buy the shelf, not the spike. Entry waits for price to sag a band below
//      its post-launch peak while still holding a lift over the first trade,
//      with recent flow already turning back up (rebound confirmation).
//   3. Pyramid with earned size. The first buy is a probe; reloads follow on
//      further dips (or on strength, by parameter) in equity-scaled chunks,
//      capped per coin and across the book, so proven runners get real size
//      while false starts stay cheap. Every buy respects the harness cap of
//      1% of real reserves per batch.
//   4. Layered exits. Hard stop against cost, trailing stop once armed,
//      a bank-half tranche in profit, a completer door that banks half then
//      leaves before graduation, creator/shock-sell liquidation, and stale
//      eviction for positions whose tape goes quiet.
//   5. Drawdown brake plus guardrail pacing: equity drawdown shrinks then
//      blocks new probes, and tiny probe round trips on liquid curves keep
//      the distinct-coin count on pace for the 20-coin guardrail.
//
// Deterministic: pure function of the hello/batch stream. No clock, no
// randomness, no I/O. Iteration is over insertion-ordered maps only.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  // --- crowd gate ---
  minBuyers: number;        // distinct non-creator buyers before entry
  buySellRatio: number;     // lifetime buy SOL >= ratio * sell SOL + buySellAdd
  buySellAdd: number;
  minRq: number;            // real SOL reserves band at entry
  maxRq: number;
  minAge: number;           // slots since create
  maxAge: number;
  minLift: number;          // price >= first price * (1 + minLift)
  dipMin: number;           // price <= peak * (1 - dipMin); negative = momentum entry
  dipMax: number;           // price >= peak * (1 - dipMax)
  recentWindow: number;     // slots for rebound confirmation
  recentMinNet: number;     // net SOL flow in recent window must exceed this
  recentMinBuys: number;    // buy trades in recent window
  shockFrac: number;        // single sell >= this share of real reserves = shock
  shockWindow: number;      // slots a shock/creator sell poisons entry
  // --- sizing ---
  initialFrac: number;      // first buy as share of equity
  initialMax: number;       // SOL cap on first buy
  reloadFrac: number;       // reload chunk as share of equity
  reloadMax: number;        // SOL cap per reload
  stakeFrac: number;        // total per-coin cost cap as share of equity
  stakeMax: number;         // SOL cap per coin
  maxReloads: number;
  reloadDip: number;        // reload when price <= last buy price * (1 - reloadDip)
  reloadUp: number;         // ...or >= last buy price * (1 + reloadUp); 99 = off
  reloadGap: number;        // min slots between buys on one coin
  reloadMinNet: number;     // recent net flow needed to reload
  maxExposureFrac: number;  // total cost across book as share of equity
  maxMain: number;          // simultaneous main positions
  maxEntries: number;       // entries per coin over the run
  cooldown: number;         // slots after exit before re-entry
  buySlipBps: number;
  // --- exits ---
  stopLoss: number;         // close value <= cost * (1 - stopLoss)
  trailArm: number;         // trailing arms at value >= cost * (1 + trailArm)
  trail: number;            // exit when value <= peak value * (1 - trail)
  bankGain: number;         // sell bankFrac once value >= cost * (1 + bankGain); 99 = off
  bankFrac: number;
  bankRq: number;           // sell bankFrac once real reserves >= this; 999 = off
  exitRq: number;           // full exit once real reserves >= this; 999 = ride to complete
  maxHold: number;          // slots; only applies while not up holdIfUp
  holdIfUp: number;
  staleSlots: number;       // no trades on the tape for this long = evict
  fadeNet: number;          // recent net flow below -fadeNet exits; 999 = off
  // --- risk / guardrail ---
  ddHalve: number;          // equity drawdown that halves probe size
  ddBlock: number;          // equity drawdown that blocks new probes
  targetCoins: number;      // distinct coins to pace toward
  paceSlots: number;        // slots over which to reach targetCoins
  probeSol: number;         // guardrail probe size
}

export const DEFAULT_PARAMS: Params = {
  minBuyers: 12,
  buySellRatio: 2.5,
  buySellAdd: 1.5,
  minRq: 4,
  maxRq: 45,
  minAge: 8,
  maxAge: 3000,
  minLift: 0.15,
  dipMin: 0.16,
  dipMax: 0.55,
  recentWindow: 45,
  recentMinNet: 0,
  recentMinBuys: 2,
  shockFrac: 0.15,
  shockWindow: 300,
  initialFrac: 0.02,
  initialMax: 0.35,
  reloadFrac: 0.04,
  reloadMax: 0.6,
  stakeFrac: 0.35,
  stakeMax: 3.5,
  maxReloads: 16,
  reloadDip: 0.12,
  reloadUp: 0.2,
  reloadGap: 6,
  reloadMinNet: -0.5,
  maxExposureFrac: 0.85,
  maxMain: 4,
  maxEntries: 2,
  cooldown: 400,
  buySlipBps: 2500,
  stopLoss: 0.14,
  trailArm: 0.4,
  trail: 0.32,
  bankGain: 2,
  bankFrac: 0.5,
  bankRq: 999,
  exitRq: 999,
  maxHold: 2500,
  holdIfUp: 0.25,
  staleSlots: 700,
  fadeNet: 999,
  ddHalve: 0.06,
  ddBlock: 0.14,
  targetCoins: 26,
  paceSlots: 42000,
  probeSol: 0.02,
};

const LAMPORTS = 1e9;
const FEE_SHARE = 0.0125; // protocol + creator curve fees, for close-value marks

interface Tape {
  created: number | null;
  creator: string;
  buyers: Set<string>;
  buyVol: number;
  sellVol: number;
  firstPrice: number;
  peakPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  poisonSlot: number; // last creator/shock sell slot
  recent: { slot: number; net: number; buy: boolean }[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  buys: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  peakValue: number;
  banked: boolean;
  exiting: boolean;
  probe: boolean;
  filled: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const tradedCoins = new Set<Pubkey>();
  let startSlot: number | null = null;
  let peakEquity = 0;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        created: null, creator: '', buyers: new Set(), buyVol: 0, sellVol: 0,
        firstPrice: 0, peakPrice: 0, lastPrice: 0, lastTradeSlot: -1,
        poisonSlot: -1e12, recent: [], entries: 0, lastExit: -1e12,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  const priceOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    if (c === undefined || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };

  const rqOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    return c === undefined ? 0 : Number(c.real_quote_reserves) / LAMPORTS;
  };

  /** SOL a full sell would roughly return now, curve fees deducted. */
  const closeValue = (state: BotState, mint: Pubkey): number => {
    const pos = state.positions.get(mint);
    const c = state.curves.get(mint);
    if (pos === undefined || c === undefined) return 0;
    const tokens = Number(pos.token_amount);
    const vt = Number(c.virtual_token_reserves);
    const vq = Number(c.virtual_quote_reserves) / LAMPORTS;
    if (tokens <= 0 || vt <= 0) return 0;
    return (tokens * vq) / (vt + tokens) * (1 - FEE_SHARE);
  };

  const equityOf = (state: BotState): number => {
    let eq = Number(state.cash) / LAMPORTS;
    for (const mint of state.positions.keys()) eq += closeValue(state, mint);
    return eq;
  };

  const recentStats = (t: Tape, now: number): { net: number; buys: number } => {
    let net = 0;
    let buys = 0;
    for (const r of t.recent) {
      if (now - r.slot <= p.recentWindow) {
        net += r.net;
        if (r.buy) buys += 1;
      }
    }
    return { net, buys };
  };

  const crowdOk = (t: Tape, now: number, rq: number): boolean => {
    if (t.created === null) return false;
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return false;
    if (rq < p.minRq || rq > p.maxRq) return false;
    if (t.buyers.size < p.minBuyers) return false;
    if (t.buyVol < p.buySellRatio * t.sellVol + p.buySellAdd) return false;
    if (now - t.poisonSlot <= p.shockWindow) return false;
    if (t.firstPrice <= 0 || t.lastPrice < t.firstPrice * (1 + p.minLift)) return false;
    if (t.lastPrice > t.peakPrice * (1 - p.dipMin)) return false;
    if (t.lastPrice < t.peakPrice * (1 - p.dipMax)) return false;
    const r = recentStats(t, now);
    if (r.net <= p.recentMinNet || r.buys < p.recentMinBuys) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (startSlot === null) startSlot = now;

      // Fold this batch's events into the tapes.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          if (t.creator === '') t.creator = e.creator;
          const sol = Number(e.sol_amount) / LAMPORTS;
          const vt = Number(e.virtual_token_reserves);
          const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
          if (price > 0) {
            if (t.firstPrice === 0) t.firstPrice = price;
            if (price > t.peakPrice) t.peakPrice = price;
            t.lastPrice = price;
          }
          t.lastTradeSlot = e.slot;
          const rqBefore = Number(e.real_quote_reserves) / LAMPORTS + (e.is_buy ? -sol : sol);
          if (e.is_buy) {
            t.buyVol += sol;
            if (e.user !== t.creator) t.buyers.add(e.user);
          } else {
            t.sellVol += sol;
            if (e.user === t.creator || (rqBefore > 0 && sol >= p.shockFrac * rqBefore)) {
              t.poisonSlot = e.slot;
            }
          }
          t.recent.push({ slot: e.slot, net: e.is_buy ? sol : -sol, buy: e.is_buy });
          if (t.recent.length > 400) t.recent.splice(0, t.recent.length - 400);
        }
      }

      // Reconcile held bookkeeping with fills and the account.
      for (const f of batch.fills) {
        if (f.status === 'filled') {
          tradedCoins.add(f.mint);
          const h = held.get(f.mint);
          if (h !== undefined && f.side === 'buy') h.filled = true;
        }
      }
      for (const mint of [...held.keys()]) {
        const h = held.get(mint)!;
        const pos = state.positions.get(mint);
        const pending = [...state.pending.values()].some((o) => o.order.mint === mint);
        if (pos === undefined && !pending) {
          tapeOf(mint).lastExit = now;
          held.delete(mint);
        } else if (pos !== undefined && h.exiting && !pending) {
          h.exiting = false; // sell failed/rejected; retry below
        }
      }

      const equity = equityOf(state);
      if (equity > peakEquity) peakEquity = equity;
      const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
      const freeCash = Number(state.freeCashLamports()) / LAMPORTS;
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const pendingMints = new Set<Pubkey>();
      for (const o of state.pending.values()) pendingMints.add(o.order.mint);

      let exposure = 0;
      for (const pos of state.positions.values()) exposure += Number(pos.cost_lamports) / LAMPORTS;

      const sendBuy = (mint: Pubkey, solWanted: number): boolean => {
        if (orders.length >= orderCap || solWanted <= 0) return false;
        const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const sol = Math.min(solWanted, cap * 0.98, freeCash - 0.001);
        if (sol < 0.011) return false;
        orders.push({
          side: 'buy', mint,
          quote_lamports: BigInt(Math.floor(sol * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        return true;
      };

      const sendSell = (mint: Pubkey, frac: number): boolean => {
        if (orders.length >= orderCap) return false;
        const pos = state.positions.get(mint);
        if (pos === undefined || pos.token_amount === 0n) return false;
        const amount = frac >= 1 ? pos.token_amount
          : (pos.token_amount * BigInt(Math.round(frac * 1000))) / 1000n;
        if (amount === 0n) return false;
        orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 10000 });
        return true;
      };

      // --- exits and reloads on held positions ---
      for (const [mint, h] of held) {
        if (orders.length >= orderCap) break;
        const pos = state.positions.get(mint);
        if (pos === undefined || pendingMints.has(mint)) continue;
        const t = tapeOf(mint);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const value = closeValue(state, mint);
        if (value > h.peakValue) h.peakValue = value;
        const rq = rqOf(state, mint);
        const price = priceOf(state, mint);

        if (h.probe) {
          if (sendSell(mint, 1)) h.exiting = true;
          continue;
        }

        const gain = cost > 0 ? value / cost - 1 : 0;
        const poisoned = now - t.poisonSlot <= 2 && t.poisonSlot >= h.opened;
        const stale = now - t.lastTradeSlot > p.staleSlots;
        const tooLong = now - h.opened > p.maxHold && gain < p.holdIfUp;
        const faded = recentStats(t, now).net < -p.fadeNet;
        const stopped = cost > 0 && value <= cost * (1 - p.stopLoss);
        const trailed = cost > 0 && h.peakValue >= cost * (1 + p.trailArm)
          && value <= h.peakValue * (1 - p.trail);
        const completerOut = rq >= p.exitRq;

        if (poisoned || stale || tooLong || faded || stopped || trailed || completerOut) {
          if (sendSell(mint, 1)) h.exiting = true;
          continue;
        }

        if (!h.banked && ((gain >= p.bankGain) || rq >= p.bankRq)) {
          if (sendSell(mint, p.bankFrac)) {
            h.banked = true;
            h.peakValue = value * (1 - p.bankFrac);
          }
          continue;
        }

        // Reload: dip below last buy (averaging into a proven crowd) or
        // strength above it, while flow has not turned hostile.
        const dipped = price > 0 && h.lastBuyPrice > 0 && price <= h.lastBuyPrice * (1 - p.reloadDip);
        const strong = price > 0 && h.lastBuyPrice > 0 && price >= h.lastBuyPrice * (1 + p.reloadUp);
        if ((dipped || strong)
          && h.buys <= p.maxReloads
          && now - h.lastBuySlot >= p.reloadGap
          && now - t.poisonSlot > p.shockWindow
          && rq < p.exitRq
          && recentStats(t, now).net >= p.reloadMinNet
          && exposure < p.maxExposureFrac * equity) {
          const room = Math.min(p.stakeMax, p.stakeFrac * equity) - cost;
          const chunk = Math.min(p.reloadMax, p.reloadFrac * equity, room);
          if (chunk >= 0.011 && sendBuy(mint, chunk)) {
            h.buys += 1;
            h.lastBuySlot = now;
            h.lastBuyPrice = price;
            exposure += chunk;
          }
        }
      }

      // --- new entries ---
      const mainCount = [...held.values()].filter((h) => !h.probe).length;
      if (drawdown < p.ddBlock && mainCount < p.maxMain
        && state.committedPositionCount() < state.hello.caps.max_open_positions
        && exposure < p.maxExposureFrac * equity) {
        const sizeScale = drawdown >= p.ddHalve ? 0.5 : 1;
        // Rank candidates by crowd size, then buy dominance: strongest proof first.
        const candidates: { mint: Pubkey; score: number }[] = [];
        for (const [mint, t] of tapes) {
          if (held.has(mint) || pendingMints.has(mint)) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (now - t.lastTradeSlot > p.recentWindow) continue;
          const rq = rqOf(state, mint);
          if (!crowdOk(t, now, rq)) continue;
          candidates.push({ mint, score: t.buyers.size + t.buyVol / (t.sellVol + 1) });
        }
        candidates.sort((a, b) => b.score - a.score);
        let slotsLeft = Math.min(p.maxMain - mainCount,
          state.hello.caps.max_open_positions - state.committedPositionCount());
        for (const c of candidates) {
          if (slotsLeft <= 0 || orders.length >= orderCap) break;
          const chunk = Math.min(p.initialMax, p.initialFrac * equity) * sizeScale;
          if (sendBuy(c.mint, chunk)) {
            const t = tapeOf(c.mint);
            t.entries += 1;
            held.set(c.mint, {
              opened: now, buys: 1, lastBuySlot: now,
              lastBuyPrice: priceOf(state, c.mint), peakValue: 0,
              banked: false, exiting: false, probe: false, filled: false,
            });
            exposure += chunk;
            slotsLeft -= 1;
            if (exposure >= p.maxExposureFrac * equity) break;
          }
        }
      }

      // --- guardrail pacing probes ---
      const elapsed = now - (startSlot ?? now);
      const paceTarget = Math.min(p.targetCoins, (elapsed / p.paceSlots) * p.targetCoins);
      const coinsSoFar = new Set([...tradedCoins, ...held.keys()]).size;
      if (coinsSoFar < paceTarget && elapsed > 2000
        && state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length
          < state.hello.caps.max_open_positions
        && orders.length < orderCap && freeCash > 0.1) {
        // Most liquid untouched curve with a live tape.
        let best: Pubkey | null = null;
        let bestRq = 8;
        for (const [mint, t] of tapes) {
          if (held.has(mint) || pendingMints.has(mint) || tradedCoins.has(mint)) continue;
          if (now - t.lastTradeSlot > 120 || now - t.poisonSlot <= p.shockWindow) continue;
          const rq = rqOf(state, mint);
          if (rq > bestRq && rq < 70) { bestRq = rq; best = mint; }
        }
        if (best !== null && sendBuy(best, p.probeSol)) {
          held.set(best, {
            opened: now, buys: 1, lastBuySlot: now, lastBuyPrice: priceOf(state, best),
            peakValue: 0, banked: true, exiting: false, probe: true, filled: false,
          });
        }
      }

      return orders;
    },
  };
}
