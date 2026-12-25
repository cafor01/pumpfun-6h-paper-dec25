// Pump.fun bonding-curve paper bot.
//
// Strategy: capital-preserving selective momentum on mature, liquid curves.
//   1. Strong tier: a curve must be mature (age floor), liquid (real SOL reserve in the tens of
//      SOL), have many distinct buyers, a high buy-flow ratio, positive net inflow and positive
//      price momentum over a rolling slot window. First buy is moderate (0.15 SOL), pyramid adds
//      only into confirmed strength, per-coin cost and total deployed capital are capped.
//   2. Every position has a hard stop-loss, a trailing stop armed after a small gain, a
//      take-profit, and a time stop. A hard equity drawdown breaker stops new risk and can
//      liquidate everything.
//   3. Probe tier: small 0.011 SOL entries (just above the 0.01 SOL round-trip guardrail floor)
//      on the least-bad qualifying coins, paced by elapsed slots across the 24h window, so that
//      >= 20 counted coins are reached cheaply and evenly even when strong setups are scarce.
// Deterministic: no clock, no environment, no randomness, no network. All state derives from
// the hello and the batches the SDK hands us.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- parameters (lamports, slots, bps)

const SOL = LAMPORTS_PER_SOL;
const BPS = 10_000n;

// Signal window and maturity/liquidity floors.
const WINDOW_SLOTS = 600; // rolling lookback for momentum and buy-pressure features
const MIN_AGE_SLOTS = 80; // curve must have lived this long before a strong entry
const MIN_TRADES_IN_WINDOW = 12;
const MIN_LIQ_LAMPORTS = (SOL * 15n) / 10n; // 1.5 SOL real quote reserve floor (probe tier)

// Strong entry criteria: mature, liquid, broad buy pressure, high buy-flow ratio, momentum.
const STRONG_MIN_LIQ_LAMPORTS = (SOL * 15n); // 15 SOL real reserve -> 0.15 SOL fits the 100 bps cap
const STRONG_MIN_BUYERS = 12;
const STRONG_MIN_FLOW_BPS = 6_500n; // buys >= 65% of window volume
const STRONG_MIN_RET_BPS = 1_000n; // +10% price over the window
const STRONG_REQUIRE_NET_INFLOW = true;

// Probe entry criteria (cheap guardrail round trips, deliberately looser than strong).
const PROBE_MIN_RET_BPS = 500n; // +5% price over the window
const PROBE_MIN_BUYERS = 4;
const PROBE_MIN_FLOW_BPS = 6_000n;
const PROBE_AGE_SLOTS = 30;

// Order sizing and exposure caps.
const MIN_ROUND_TRIP_LAMPORTS = SOL / 100n; // 0.010 SOL guardrail floor
const PROBE_SPEND_LAMPORTS = (SOL * 11n) / 1000n; // 0.011 SOL, just above the floor
const STRONG_SPEND_LAMPORTS = (SOL * 6n) / 100n; // 0.060 SOL initial strong buy
const ADD_SPEND_LAMPORTS = (SOL * 4n) / 100n; // 0.040 SOL pyramid add
const MAX_COIN_CAPITAL_LAMPORTS = (SOL * 10n) / 100n; // 0.100 SOL max cost per coin (at most 2 buys)
const MAX_TOTAL_EXPOSURE_LAMPORTS = (SOL * 50n) / 100n; // 0.500 SOL max total deployed cost
const MAX_PROBES_OPEN = 1;

// Order execution guardrails.
const BUY_SLIPPAGE_BPS = 3_000;
const SELL_SLIPPAGE_BPS = 10_000;

// Exit rules, expressed on liquidation value relative to position cost (fees included).
const HARD_STOP_BPS = 1_200n; // liquidate at -12%
const TRAIL_ARM_BPS = 300n; // trailing stop arms once value is >= +3%
const TRAIL_FROM_PEAK_BPS = 900n; // liquidate after a 9% give-back from peak value
const TAKE_PROFIT_BPS = 1_800n; // liquidate at +18%
const TIME_STOP_SLOTS = 1_200; // strong position time stop
const PROBE_HARD_STOP_BPS = 600n; // probe hard stop -6%
const PROBE_TRAIL_ARM_BPS = 200n; // probe trailing arms at +2%
const PROBE_TRAIL_FROM_PEAK_BPS = 500n; // probe trailing give-back 5%
const PROBE_TAKE_PROFIT_BPS = 400n; // probe take profit +4%
const PROBE_TIME_STOP_SLOTS = 400; // probes turn over quickly
const PYRAMID_MIN_GAIN_BPS = 2_000n; // add only when value is >= +20%
const PYRAMID_COOLDOWN_SLOTS = 400;

// Probe pacing across the (assumed 24h) window, by elapsed slots (not clock time).
// The dev/final window is 24h; pump.fun slots run about 16.8k/hour, ~400k slots per day.
const SLOTS_PER_PROBE_TARGET = 11_000; // target: ~1 counted coin per 11k slots (~36 over 24h)
const SLOTS_PER_PROBE_ATTEMPT = 9_000; // allowed probe attempts (slack for rejects/failures)
const PROBE_TARGET_BASE = 1;
const PROBE_START_BASE = 1;

// Hard drawdown breaker.
const BREAKER_DD_BPS = 600n; // stop opening new risk at -6% equity drawdown
const HALT_DD_BPS = 750n; // liquidate everything at -7.5% equity drawdown

// ---------------------------------------------------------------- observed market state

interface TradeRec {
  slot: number;
  isBuy: boolean;
  quote: bigint;
  vq: bigint;
  vt: bigint;
  user: string;
}

interface MintBook {
  createdSlot: number | null;
  firstTradeSlot: number | null;
  trades: TradeRec[];
  winStart: number;
  buyVol: bigint;
  sellVol: bigint;
  buyerCounts: Map<string, number>;
}

interface MintTracker {
  boughtLamports: bigint;
  openedSlot: number | null;
  peakRatioBps: bigint;
  probe: boolean;
  lastAddSlot: number;
  lastAttemptSlot: number;
  everEntered: boolean;
  spentLamports: bigint;
  receivedLamports: bigint;
}

const books = new Map<string, MintBook>();
const trackers = new Map<string, MintTracker>();
const countedMints = new Set<string>();
const retiredMints = new Set<string>(); // coins already round-tripped: never re-enter
const pendingIntent = new Map<string, { mint: string; tier: 'strong' | 'probe'; decidedSlot: number }>();

let firstBatchSlot: number | null = null;
let peakEquity: bigint = 0n;
let breakerTripped = false;
let halted = false;
let probeStarts = 0;
let lossStreak = 0;
const LOSS_STREAK_THROTTLE = 3; // consecutive losing round trips before raising the entry bar

function bookFor(mint: string): MintBook {
  let b = books.get(mint);
  if (b === undefined) {
    b = {
      createdSlot: null,
      firstTradeSlot: null,
      trades: [],
      winStart: 0,
      buyVol: 0n,
      sellVol: 0n,
      buyerCounts: new Map<string, number>(),
    };
    books.set(mint, b);
  }
  return b;
}

function pruneWindow(b: MintBook, nowSlot: number): void {
  const cutoff = nowSlot - WINDOW_SLOTS;
  while (b.winStart < b.trades.length && b.trades[b.winStart]!.slot < cutoff) {
    const t = b.trades[b.winStart]!;
    if (t.isBuy) {
      b.buyVol -= t.quote;
      const n = (b.buyerCounts.get(t.user) ?? 0) - 1;
      if (n <= 0) b.buyerCounts.delete(t.user);
      else b.buyerCounts.set(t.user, n);
    } else {
      b.sellVol -= t.quote;
    }
    b.winStart += 1;
  }
}

function appendTrade(b: MintBook, t: TradeRec): void {
  if (b.firstTradeSlot === null) b.firstTradeSlot = t.slot;
  b.trades.push(t);
  if (t.isBuy) {
    b.buyVol += t.quote;
    b.buyerCounts.set(t.user, (b.buyerCounts.get(t.user) ?? 0) + 1);
  } else {
    b.sellVol += t.quote;
  }
  pruneWindow(b, t.slot);
}

interface Features {
  retBps: bigint;
  buyers: number;
  net: bigint;
  flowBps: bigint;
  trades: number;
  rq: bigint;
  ageSlots: number;
}

/** Momentum and buy-pressure features for a mint, evaluated at the current batch slot. */
function featuresOf(state: BotState, mint: string, nowSlot: number): Features | null {
  const b = books.get(mint);
  const curve = state.curves.get(mint);
  if (b === undefined || curve === undefined) return null;
  if (curve.complete || curve.real_quote_reserves <= 0n || curve.virtual_token_reserves <= 0n) return null;
  pruneWindow(b, nowSlot);
  const count = b.trades.length - b.winStart;
  if (count <= 0) return null;
  const last = b.trades[b.trades.length - 1]!;
  // Price is virtual quote per virtual token; compare the current curve price with the last
  // price before the window (or the first trade in the window when the coin is younger).
  const oldIdx = b.winStart > 0 ? b.winStart - 1 : 0;
  const old = b.trades[oldIdx]!;
  if (old.vt <= 0n || last.vt <= 0n) return null;
  const vqNow = curve.virtual_quote_reserves;
  const vtNow = curve.virtual_token_reserves;
  // ret = (vqNow/vtNow) / (old.vq/old.vt) - 1, in bps, with BigInt cross-multiplication.
  const num = vqNow * old.vt - old.vq * vtNow;
  const den = old.vq * vtNow;
  if (den <= 0n) return null;
  const retBps = (num * BPS) / den;
  const totalVol = b.buyVol + b.sellVol;
  const flowBps = totalVol > 0n ? (b.buyVol * BPS) / totalVol : 0n;
  const ageSlots = nowSlot - (b.createdSlot ?? b.firstTradeSlot ?? nowSlot);
  return {
    retBps,
    buyers: b.buyerCounts.size,
    net: b.buyVol - b.sellVol,
    flowBps,
    trades: count,
    rq: curve.real_quote_reserves,
    ageSlots,
  };
}

// ---------------------------------------------------------------- curve math helpers

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** Estimated net SOL from selling `tokens` into reserves (vq, vt, rq), after 95+30 bps and tx. */
function sellProceedsNet(tokens: bigint, vq: bigint, vt: bigint, rq: bigint, txFee: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  let q = (tokens * vq) / (vt + tokens);
  if (q > rq) q = rq;
  if (q <= 0n) return 0n;
  const fee = ceilDiv(q * 95n, BPS);
  const creatorFee = ceilDiv(q * 30n, BPS);
  const proceeds = q - fee - creatorFee;
  return proceeds > txFee ? proceeds - txFee : 0n;
}

function markReserves(
  batch: Batch,
  state: BotState,
  mint: string,
): { vq: bigint; vt: bigint; rq: bigint } | null {
  const mark = batch.marks.find((m) => m.mint === mint);
  if (mark !== undefined) {
    return {
      vq: BigInt(mark.virtual_quote_reserves),
      vt: BigInt(mark.virtual_token_reserves),
      rq: BigInt(mark.real_quote_reserves),
    };
  }
  const curve = state.curves.get(mint);
  if (curve === undefined) return null;
  return { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves, rq: curve.real_quote_reserves };
}

// ---------------------------------------------------------------- main loop

await runBot({
  onHello(state) {
    peakEquity = BigInt(state.hello.capital.lamports);
  },

  onBatch(state, batch) {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    const now = batch.slot;
    if (firstBatchSlot === null) firstBatchSlot = now;
    const elapsedSlots = Math.max(0, now - firstBatchSlot);
    const minBuy = MIN_ROUND_TRIP_LAMPORTS + SOL / 1000n;

    // ---- fold this slot's events into our per-mint trade books
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const b = bookFor(e.mint);
        if (b.createdSlot === null) b.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const b = bookFor(e.mint);
        appendTrade(b, {
          slot: e.slot,
          isBuy: e.is_buy,
          quote: BigInt(e.quote_amount),
          vq: BigInt(e.virtual_quote_reserves),
          vt: BigInt(e.virtual_token_reserves),
          user: e.user,
        });
      }
    }

    // ---- reconcile our trackers with fills and the current account
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'sell') {
        const st = trackers.get(f.mint);
        if (st !== undefined) st.receivedLamports += BigInt(f.quote_lamports);
      }
      const intent = pendingIntent.get(f.client_id);
      if (intent === undefined) continue;
      pendingIntent.delete(f.client_id);
      if (f.side !== 'buy') continue;
      let tr = trackers.get(intent.mint);
      if (tr === undefined) {
        tr = {
          boughtLamports: 0n,
          openedSlot: null,
          peakRatioBps: 0n,
          probe: intent.tier === 'probe',
          lastAddSlot: -1,
          lastAttemptSlot: intent.decidedSlot,
          everEntered: false,
          spentLamports: 0n,
          receivedLamports: 0n,
        };
        trackers.set(intent.mint, tr);
      }
      if (f.status === 'filled') {
        const opening = !tr.everEntered;
        tr.boughtLamports += BigInt(f.quote_lamports);
        tr.everEntered = true;
        if (opening || tr.openedSlot === null) tr.openedSlot = intent.decidedSlot;
        tr.spentLamports += BigInt(f.quote_lamports);
      }
    }
    // A tracker with bought lamports that is no longer held (and has no buy in flight) has
    // completed a round trip; count it toward the guardrail when its buy cleared the floor.
    for (const [mint, tr] of trackers) {
      const held = state.positions.get(mint);
      let pendingBuy = false;
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy' && p.order.mint === mint) pendingBuy = true;
      }
      if (held !== undefined && held.token_amount > 0n) {
        tr.everEntered = true;
        continue;
      }
      if (pendingBuy) continue;
      if (tr.everEntered && tr.openedSlot !== null) {
        if (tr.boughtLamports >= MIN_ROUND_TRIP_LAMPORTS) countedMints.add(mint);
        retiredMints.add(mint);
        // Round-trip outcome: proceeds received vs SOL spent (fees included).
        if (tr.receivedLamports < tr.spentLamports) lossStreak += 1;
        else if (tr.receivedLamports > tr.spentLamports) lossStreak = 0;
      }
      if (tr.everEntered || tr.boughtLamports > 0n) {
        tr.everEntered = false;
        tr.openedSlot = null;
        tr.boughtLamports = 0n;
        tr.peakRatioBps = 0n;
        tr.probe = false;
        tr.lastAddSlot = -1;
        tr.lastAttemptSlot = now;
        tr.spentLamports = 0n;
        tr.receivedLamports = 0n;
      }
    }

    // ---- equity, drawdown, hard breaker
    let equity = state.cash;
    for (const [mint, pos] of state.positions) {
      const res = markReserves(batch, state, mint);
      if (res === null) continue;
      equity += sellProceedsNet(pos.token_amount, res.vq, res.vt, res.rq, tx);
    }
    if (equity > peakEquity) peakEquity = equity;
    const ddBps = peakEquity > 0n ? ((peakEquity - equity) * BPS) / peakEquity : 0n;
    if (ddBps >= HALT_DD_BPS) halted = true;
    if (ddBps >= BREAKER_DD_BPS) breakerTripped = true;

    // ---- build exit orders for every held position
    const orders: OrderInput[] = [];
    const exitMints = new Set<string>();
    const pendingSellMints = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSellMints.add(p.order.mint);
    }

    for (const [mint, pos] of state.positions) {
      if (pos.token_amount <= 0n) continue;
      const res = markReserves(batch, state, mint);
      const tr = trackers.get(mint);
      if (res === null || tr === undefined) continue;
      const proceeds = sellProceedsNet(pos.token_amount, res.vq, res.vt, res.rq, tx);
      const cost = pos.cost_lamports > 0n ? pos.cost_lamports : 1n;
      const ratioBps = (proceeds * BPS) / cost;
      if (ratioBps > tr.peakRatioBps) tr.peakRatioBps = ratioBps;

      const probe = tr.probe;
      const hardStop = probe ? PROBE_HARD_STOP_BPS : HARD_STOP_BPS;
      const trailArm = probe ? PROBE_TRAIL_ARM_BPS : TRAIL_ARM_BPS;
      const trailGive = probe ? PROBE_TRAIL_FROM_PEAK_BPS : TRAIL_FROM_PEAK_BPS;
      const takeProfit = probe ? PROBE_TAKE_PROFIT_BPS : TAKE_PROFIT_BPS;
      const timeStop = probe ? PROBE_TIME_STOP_SLOTS : TIME_STOP_SLOTS;

      let exit = false;
      if (halted) exit = true;
      if (ratioBps <= BPS - hardStop) exit = true;
      if (ratioBps >= BPS + takeProfit) exit = true;
      if (tr.peakRatioBps >= BPS + trailArm) {
        if (ratioBps <= (tr.peakRatioBps * (BPS - trailGive)) / BPS) exit = true;
      }
      if (tr.openedSlot !== null && now - tr.openedSlot >= timeStop) exit = true;
      if (!exit || pendingSellMints.has(mint)) continue;
      if (orders.length >= caps.max_orders_per_batch) break;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      exitMints.add(mint);
    }

    // ---- rank candidate entries from the mints that traded in this batch
    let free = state.freeCashLamports();
    let exposure = 0n;
    for (const [, pos] of state.positions) exposure += pos.cost_lamports;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') exposure += BigInt(p.order.quote_lamports);
    }

    if (!breakerTripped && !halted) {
      const eventMints: string[] = [];
      const seen = new Set<string>();
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        if (seen.has(e.mint)) continue;
        seen.add(e.mint);
        eventMints.push(e.mint);
      }

      interface Candidate {
        mint: string;
        tier: 'strong' | 'probe';
        score: bigint;
        amount: bigint;
      }
      const candidates: Candidate[] = [];

      // Probe pacing by elapsed slots: the target number of covered coins grows linearly over
      // the assumed 24h window, and probe attempts get a small amount of slack.
      const probeTarget = Math.min(
        40,
        PROBE_TARGET_BASE + Math.floor(elapsedSlots / SLOTS_PER_PROBE_TARGET),
      );
      const probeAttemptCap = Math.min(
        50,
        PROBE_START_BASE + Math.floor(elapsedSlots / SLOTS_PER_PROBE_ATTEMPT),
      );
      const covered = countedMints.size + openProbeCount(state);
      const openProbes = openProbeCount(state);

      for (const mint of eventMints) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (retiredMints.has(mint)) continue;
        const tr = trackers.get(mint);
        if (tr !== undefined && tr.everEntered) continue;
        if (state.positions.has(mint) || pendingSellMints.has(mint)) continue;
        // Skip mints we already have a buy in flight for.
        let buyPending = false;
        for (const p of state.pending.values()) {
          if (p.order.side === 'buy' && p.order.mint === mint) buyPending = true;
        }
        if (buyPending) continue;
        if (tr !== undefined && now - tr.lastAttemptSlot < 60) continue;

        const f = featuresOf(state, mint, now);
        if (f === null) continue;
        if (f.trades < MIN_TRADES_IN_WINDOW) continue;
        if (f.rq < MIN_LIQ_LAMPORTS) continue;
        if (STRONG_REQUIRE_NET_INFLOW && f.net <= 0n) continue;

        const cap = state.maxBuyLamports(mint);
        if (cap < minBuy) continue;

        const isStrong =
          f.ageSlots >= MIN_AGE_SLOTS &&
          f.rq >= STRONG_MIN_LIQ_LAMPORTS &&
          f.buyers >= STRONG_MIN_BUYERS &&
          f.flowBps >= STRONG_MIN_FLOW_BPS &&
          f.retBps >= STRONG_MIN_RET_BPS &&
          f.net > 0n;
        const throttled = lossStreak >= LOSS_STREAK_THROTTLE;
        if (isStrong && (!throttled || (f.retBps >= STRONG_MIN_RET_BPS * 2n && f.buyers >= STRONG_MIN_BUYERS + 4))) {
          const amount = STRONG_SPEND_LAMPORTS < cap ? STRONG_SPEND_LAMPORTS : cap;
          if (amount >= minBuy) {
            const score = f.retBps + BigInt(f.buyers) * 100n + f.flowBps;
            candidates.push({ mint, tier: 'strong', score, amount });
          }
          continue;
        }

        // Probe tier: paced, cheap guardrail round trips on the least-bad qualifying coins.
        const isProbe =
          f.ageSlots >= PROBE_AGE_SLOTS &&
          f.buyers >= PROBE_MIN_BUYERS &&
          f.flowBps >= PROBE_MIN_FLOW_BPS &&
          f.retBps >= PROBE_MIN_RET_BPS;
        if (!isProbe) continue;
        if (covered >= probeTarget) continue;
        if (probeStarts >= probeAttemptCap) continue;
        if (openProbes >= MAX_PROBES_OPEN) continue;
        const amount = PROBE_SPEND_LAMPORTS < cap ? PROBE_SPEND_LAMPORTS : cap;
        if (amount < minBuy) continue;
        const score = f.retBps + BigInt(f.buyers) * 100n + f.flowBps;
        candidates.push({ mint, tier: 'probe', score, amount });
      }

      // Strong setups first, then probes; deterministic tie-break by score then mint address.
      candidates.sort((a, b) => {
        if (a.tier !== b.tier) return a.tier === 'strong' ? -1 : 1;
        if (a.score !== b.score) return a.score > b.score ? -1 : 1;
        return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
      });

      let slots = caps.max_open_positions - state.committedPositionCount();
      let probeOrders = 0;
      const probeCap = MAX_PROBES_OPEN - openProbes;

      for (const c of candidates) {
        if (slots <= 0) break;
        if (orders.length >= caps.max_orders_per_batch) break;
        if (c.tier === 'probe' && probeOrders >= probeCap) continue;
        let amount = c.amount;
        const room = MAX_TOTAL_EXPOSURE_LAMPORTS - exposure;
        if (room <= 0n) break;
        if (amount > room) amount = room;
        if (amount < minBuy) continue;
        if (free < amount + tx) continue;
        const clientId = state.clientId();
        orders.push({
          side: 'buy',
          client_id: clientId,
          mint: c.mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        pendingIntent.set(clientId, { mint: c.mint, tier: c.tier, decidedSlot: now });
        // Reserve state locally so two candidates on the same reply cannot overspend.
        free -= amount + tx;
        exposure += amount;
        slots -= 1;
        if (c.tier === 'probe') {
          probeOrders += 1;
          probeStarts += 1;
        }
      }

      // ---- pyramid adds into strength for existing strong positions
      if (!breakerTripped && !halted) {
        for (const [mint, pos] of state.positions) {
          if (orders.length >= caps.max_orders_per_batch) break;
          if (pos.token_amount <= 0n) continue;
          const tr = trackers.get(mint);
          if (tr === undefined || tr.probe) continue;
          if (tr.openedSlot === null || now - tr.openedSlot < PYRAMID_COOLDOWN_SLOTS) continue;
          if (now - tr.lastAddSlot < PYRAMID_COOLDOWN_SLOTS) continue;
          let pending = false;
          for (const p of state.pending.values()) {
            if (p.order.mint === mint) pending = true;
          }
          if (pending || exitMints.has(mint) || pendingSellMints.has(mint)) continue;
          if (tr.boughtLamports >= MAX_COIN_CAPITAL_LAMPORTS) continue;
          const res = markReserves(batch, state, mint);
          if (res === null) continue;
          const proceeds = sellProceedsNet(pos.token_amount, res.vq, res.vt, res.rq, tx);
          const cost = pos.cost_lamports > 0n ? pos.cost_lamports : 1n;
          const ratioBps = (proceeds * BPS) / cost;
          if (ratioBps < BPS + PYRAMID_MIN_GAIN_BPS) continue;
          const f = featuresOf(state, mint, now);
          if (
            f === null ||
            f.buyers < STRONG_MIN_BUYERS ||
            f.flowBps < STRONG_MIN_FLOW_BPS ||
            f.retBps < STRONG_MIN_RET_BPS ||
            f.net <= 0n
          ) {
            continue;
          }
          const cap = (state.maxBuyLamports(mint) * 9n) / 10n; // margin for impact differences
          let amount = ADD_SPEND_LAMPORTS;
          const coinRoom = MAX_COIN_CAPITAL_LAMPORTS - tr.boughtLamports;
          if (amount > coinRoom) amount = coinRoom;
          if (amount > cap) amount = cap;
          const room = MAX_TOTAL_EXPOSURE_LAMPORTS - exposure;
          if (amount > room) amount = room;
          if (amount < SOL / 100n) continue;
          if (free < amount + tx) continue;
          const clientId = state.clientId();
          orders.push({
            side: 'buy',
            client_id: clientId,
            mint,
            quote_lamports: amount,
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          pendingIntent.set(clientId, { mint, tier: 'strong', decidedSlot: now });
          free -= amount + tx;
          exposure += amount;
          tr.lastAddSlot = now;
        }
      }
    }

    return orders;
  },
});

/** Approximate number of probe positions currently open or in flight. */
function openProbeCount(state: BotState): number {
  const mints = new Set<string>();
  for (const [mint] of state.positions) {
    const tr = trackers.get(mint);
    if (tr !== undefined && tr.probe) mints.add(mint);
  }
  for (const p of state.pending.values()) {
    if (p.order.side !== 'buy') continue;
    const tr = trackers.get(p.order.mint);
    if (tr !== undefined && tr.probe) mints.add(p.order.mint);
  }
  return mints.size;
}
