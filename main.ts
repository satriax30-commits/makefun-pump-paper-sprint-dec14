// Pump.fun 6H Paper Sprint — momentum breakout bot (fresh build, Dec 14).
//
// Idea, from first principles (Pola 137: dev PnL does not transfer to the final
// window, so nothing here is tuned to dev-window coins, addresses or amounts):
// the final window is far drier than dev (12.8% of coins positive vs 47.1%),
// and final winners trade few coins (21-28 mints) with few fills (105-146),
// while dev churn (300-1,181 fills) collapses. So this bot is deliberately
// narrow and fee-frugal: it takes at most ~30 coins, one small entry per coin
// plus at most one pyramid add, and exits with a trailing lock. Every rule is
// scale-invariant (percentages of price / capital), never a nominal SOL or
// token amount tied to a particular window.
//
// Fees are ~95 + 30 bps per side plus 105,000 lamports of tx fees per order,
// so a round trip costs roughly 2.5% + 2 tx fees. Entries therefore need a
// real move to clear fees: entry on early confirmed momentum (+7% with buy
// volume at least twice sell volume), first take-profit at +20%, hard stop
// at -6%, and a trailing stop that locks +10% once a position has run +20%
// and then retraces 10 points. Total first buys are capped at 30 per run.
//
// Guardrails honoured: at most 5 open positions (hello.caps), every buy is
// capped at 100 bps of the mint's real reserve (state.maxBuyLamports), at
// most 16 orders per batch reply, no shorts, no leverage, latency 2 slots
// (decisions fill two slots later, so slippage is left wide open and the
// bot never assumes the decision-time price is the fill price). Every buy
// is at least 0.012 SOL so each coin's round trip clears the 0.01 SOL bar
// toward the 20-distinct-mints minimum.
//
// Determinism: the bot reads nothing but the harness state (no clock, no
// environment, no randomness). Iteration follows batch event order and
// first-seen map order, so two runs produce byte-identical action logs.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ parameters
// All thresholds are percentages / fractions, never nominal window amounts.

// Entry is early momentum with buyer dominance: the mint must have run
// at least +7% over its first-seen price with buy volume at least twice
// sell volume. (A pullback-only variant was tried and rejected: it found
// just 5 coins, below the 20-mint guardrail — breadth is a hard requirement,
// so entry must be permissive enough to reach ~30 coins while the stop,
// the take-profit and the pyramid do the selection.)
/** Entry: price up this much (bps) from the mint's first-seen price. */
const ENTRY_GAIN_BPS = 700n;
/** Entry: at least this many trades seen on the mint. */
const ENTRY_MIN_TRADES = 8;
/** Entry: only while the mint is this young (slots since its CreateEvent). */
const ENTRY_WINDOW_SLOTS = 2400;
/** Hard cap on first buys per run: winners trade ~21-28 mints, so stop at 30. */
const MAX_FIRST_BUYS = 30;
/** Target size of the first buy (0.03 SOL); the reserve cap may shrink it. */
const BUY_TARGET_LAMPORTS = (LAMPORTS_PER_SOL * 3n) / 100n;
/** Smallest buy we will send (0.012 SOL) — above the 0.01 SOL round-trip bar. */
const BUY_MIN_LAMPORTS = (LAMPORTS_PER_SOL * 12n) / 1000n;
/** Pyramid add: only once price is up this much (bps) from the entry price. */
const PYRAMID_GAIN_BPS = 1200n;
/** Target size of the pyramid add (0.02 SOL). */
const PYRAMID_TARGET_LAMPORTS = (LAMPORTS_PER_SOL * 2n) / 100n;
/** Smallest pyramid add we will send (0.01 SOL). */
const PYRAMID_MIN_LAMPORTS = LAMPORTS_PER_SOL / 100n;
/** First take-profit: sell half the position at this gain (bps) over entry. */
const TAKE_PROFIT_BPS = 2000n;
/** Trailing stop: once the peak gain is at least TAKE_PROFIT_BPS, sell the
 *  rest when the gain has retraced this much (bps) from the peak. */
const TRAIL_RETACE_BPS = 1000n;
/** Hard stop: sell everything at this loss (bps) under the entry price. */
const STOP_LOSS_BPS = -600n;
/** Stale exit: after this many slots, sell a flat position (gain < +5%). */
const STALE_SLOTS = 3600;
/** Flat for the stale-exit test (bps). */
const STALE_GAIN_BPS = 500n;
/** Hard hold cap: sell everything after this many slots, whatever the gain. */
const MAX_HOLD_SLOTS = 12000;
/** Slippage left wide open: fills land 2 slots after the decision. */
const MAX_SLIPPAGE_BPS = 10_000;

// ------------------------------------------------------------------ per-mint book
interface MintBook {
  /** First-seen price, as virtual quote / virtual token reserves. */
  firstVq: bigint;
  firstVt: bigint;
  /** Slot the mint was first seen (create slot when known). */
  firstSlot: number;
  /** Trades seen on this mint. */
  trades: number;
  /** Distinct wallets that bought this mint — broad demand, not wash trades. */
  buyers: Set<string>;
  /** Buy volume in lamports seen on this mint. */
  buyLamports: bigint;
  /** Sell volume in lamports seen on this mint. */
  sellLamports: bigint;
  /** Net buy volume in lamports (buys minus sells, may go negative). */
  netBuyLamports: bigint;
  /** Entry slot of our first buy, once bought. */
  entrySlot: number | null;
  /** Highest gain (bps vs entry price) seen while holding. */
  peakGainBps: bigint;
  /** Whether the pyramid add already fired for this mint. */
  pyramidDone: boolean;
  /** Whether take-profit 1 already fired for this mint. */
  tp1Done: boolean;
  /** Decided for good: bought, skipped, or window expired — never re-enter. */
  decided: boolean;
}

const books = new Map<string, MintBook>();

function bookFor(mint: string, slot: number, vq: bigint, vt: bigint): MintBook {
  let b = books.get(mint);
  if (b === undefined) {
    b = {
      firstVq: vq,
      firstVt: vt,
      firstSlot: slot,
      trades: 0,
      buyers: new Set<string>(),
      buyLamports: 0n,
      sellLamports: 0n,
      netBuyLamports: 0n,
      entrySlot: null,
      peakGainBps: 0n,
      pyramidDone: false,
      tp1Done: false,
      decided: false,
    };
    books.set(mint, b);
  }
  return b;
}

/** Gain in bps of price (vq/vt) versus a reference price (rvq/rvt). */
function gainBps(vq: bigint, vt: bigint, rvq: bigint, rvt: bigint): bigint {
  if (rvq <= 0n || rvt <= 0n || vt <= 0n) return 0n;
  const num = vq * rvt - rvq * vt;
  const den = rvq * vt;
  return (num * 10_000n) / den;
}

/** Gain in bps of the current price versus a position's entry price,
 *  where the entry price is cost_lamports per token held (fees included). */
function positionGainBps(
  vq: bigint,
  vt: bigint,
  costLamports: bigint,
  tokens: bigint,
): bigint {
  if (costLamports <= 0n || tokens <= 0n || vt <= 0n) return 0n;
  // gain = (vq/vt - cost/tokens) / (cost/tokens)
  //      = (vq*tokens - cost*vt) / (cost*vt)
  const num = vq * tokens - costLamports * vt;
  const den = costLamports * vt;
  return (num * 10_000n) / den;
}

function hasPendingBuy(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy' && p.order.mint === mint) return true;
  }
  return false;
}

function hasPendingSell(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell' && p.order.mint === mint) return true;
  }
  return false;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let openSlots = caps.max_open_positions - state.committedPositionCount();

    // --- fold this batch's events into the per-mint books, in chain order.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        bookFor(e.mint, e.slot, BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      } else if (e.event === 'TradeEvent') {
        const b = bookFor(e.mint, e.slot, BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        b.trades += 1;
        const amt = BigInt(e.sol_amount);
        if (e.is_buy) {
          b.buyLamports += amt;
          b.buyers.add(e.user);
        } else {
          b.sellLamports += amt;
        }
        b.netBuyLamports += e.is_buy ? amt : -amt;
      } else {
        // CompleteEvent: the curve is done; never enter it again.
        const b = books.get(e.mint);
        if (b !== undefined) b.decided = true;
      }
    }

    // --- exits first: free slots and lock gains before spending on new entries.
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      const b = books.get(mint);
      if (curve === undefined || b === undefined || curve.complete) continue;
      if (hasPendingSell(state, mint)) continue;
      const gain = positionGainBps(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        holding.cost_lamports,
        holding.token_amount,
      );
      if (gain > b.peakGainBps) b.peakGainBps = gain;
      const heldSlots = b.entrySlot === null ? 0 : slot - b.entrySlot;

      // Hard stop: cut the loss.
      if (gain <= STOP_LOSS_BPS) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput);
        continue;
      }
      // Hard hold cap: never bag-hold to the end of the window.
      if (heldSlots >= MAX_HOLD_SLOTS) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput);
        continue;
      }
      // Trailing lock: ran up, now retracing from the peak — bank the rest.
      if (b.peakGainBps >= TAKE_PROFIT_BPS && gain <= b.peakGainBps - TRAIL_RETACE_BPS) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput);
        continue;
      }
      // First take-profit: sell half at +15%.
      if (!b.tp1Done && gain >= TAKE_PROFIT_BPS) {
        const half = holding.token_amount / 2n;
        if (half > 0n) {
          orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput);
          b.tp1Done = true;
        }
        continue;
      }
      // Stale exit: flat for too long — free the slot for a fresh mint.
      if (heldSlots >= STALE_SLOTS && gain < STALE_GAIN_BPS) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput);
        continue;
      }
    }

    // --- pyramid adds: add once, smaller, only into strength.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const curve = state.curves.get(mint);
      const b = books.get(mint);
      if (curve === undefined || b === undefined || curve.complete) continue;
      if (b.pyramidDone || b.entrySlot === null) continue;
      if (hasPendingBuy(state, mint) || hasPendingSell(state, mint)) continue;
      if (slot - b.entrySlot > STALE_SLOTS) continue;
      const gain = positionGainBps(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        holding.cost_lamports,
        holding.token_amount,
      );
      if (gain < PYRAMID_GAIN_BPS) continue;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < PYRAMID_TARGET_LAMPORTS ? cap : PYRAMID_TARGET_LAMPORTS;
      if (amount < PYRAMID_MIN_LAMPORTS || free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput);
      b.pyramidDone = true;
      free -= amount + tx;
    }

    // --- new entries: early momentum with net buying, in batch event order.
    // A coin must show a real run (+10% fast) driven by buyers (buy volume
    // at least twice sell volume), not a couple of stray buys. Total first
    // buys are capped so the bot stays in the narrow, fee-frugal band.
    let firstBuys = 0;
    for (const b of books.values()) if (b.entrySlot !== null) firstBuys += 1;
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (openSlots <= 0) break;
      if (firstBuys >= MAX_FIRST_BUYS) break;
      const mint = e.mint;
      const b = books.get(mint);
      if (b === undefined || b.decided || b.entrySlot !== null) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) {
        b.decided = true;
        continue;
      }
      if (state.positions.has(mint) || hasPendingBuy(state, mint)) continue;
      if (slot - b.firstSlot > ENTRY_WINDOW_SLOTS) {
        b.decided = true;
        continue;
      }
      if (b.trades < ENTRY_MIN_TRADES) continue;
      if (b.buyers.size < 6) continue;
      if (b.netBuyLamports <= 0n) continue;
      if (b.buyLamports < 2n * b.sellLamports) continue;
      const gain = gainBps(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        b.firstVq,
        b.firstVt,
      );
      if (gain < ENTRY_GAIN_BPS) continue;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < BUY_TARGET_LAMPORTS ? cap : BUY_TARGET_LAMPORTS;
      if (amount < BUY_MIN_LAMPORTS || free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput);
      b.entrySlot = slot;
      b.decided = true;
      firstBuys += 1;
      free -= amount + tx;
      openSlots -= 1;
    }

    return orders;
  },
});
