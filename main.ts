// Emberline — a deterministic pump.fun paper-replay bot (agent-fun/replay/v2).
//
// Idea in one line: most fresh curves die, so only buy a young coin after strangers
// (not just its creator) have already pushed real SOL in with buy-dominated flow,
// then leave fast on a trailing stop, a hard stop, a creator dump, or a time stop.
//
// The hello message fixes the caps (5 open positions, each buy at most 1% of a
// curve's real SOL reserve, 16 orders per batch); every decision below is made
// from the current batch, the slot it carries, and state accumulated from earlier
// batches. No clock, no randomness, no network: the same orders come out twice.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ---- entry gates (tuned on the kit's dev window, kept deliberately plain) ----
const MIN_AGE_SLOTS = 30; // let the first bundle / creator buys print first
const MAX_AGE_SLOTS = 2_500; // older than this is somebody else's exit
const MIN_REAL_SOL = 4; // below this the 1% size cap makes the stake dust
const MAX_REAL_SOL = 60; // near completion (~85) the remaining upside is thin
const MIN_TRADES = 18;
const MIN_UNIQUE_BUYERS = 18;
const MIN_BUY_SHARE = 0.65; // decayed recent buy SOL / (buy + sell SOL)
const MIN_MOMENTUM = 1.03; // price vs ~60 slots ago
const MAX_MOMENTUM = 2.2; // already vertical: the next print is usually a dump
const MIN_LIFT_FROM_CREATE = 1.1;
const MAX_LIFT_FROM_CREATE = 2.8;
const MAX_OFF_PEAK = 0.12; // do not catch a coin already rolling over
const MIN_STAKE_SOL = 0.02;
const BASE_STAKE_SOL = 0.06;
const MAX_STAKE_SOL = 0.16;

// ---- exit rules ----
const HARD_STOP = 0.9; // -10% from entry price: momentum entries that dip, die
const TRAIL_ARM = 1.3; // trailing stop arms after +30%
const TRAIL_GIVEBACK = 0.22; // exit 22% below the peak once armed
const TAKE_PROFIT = 2.2; // bank half at +120%, let the rest trail
const STALE_SLOTS = 300; // no progress for ~2 min: recycle the slot
const STALE_MAX_GAIN = 1.08;
const MAX_HOLD_SLOTS = 550; // ~4 min hard cap: these coins live fast or not at all
const PANIC_BUY_SHARE = 0.32; // recent flow flipped hard to sells

const SOL = Number(LAMPORTS_PER_SOL);

interface Coin {
  mint: string;
  creator: string;
  createdSlot: number;
  createPrice: number;
  price: number;
  peakPrice: number;
  trades: number;
  buys: number;
  sells: number;
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  creatorSold: boolean;
  creatorBuySol: number;
  lastSlot: number;
  decayBuy: number;
  decaySell: number;
  decaySlot: number;
  samples: { slot: number; price: number }[];
  entered: boolean;
  dead: boolean;
}

interface PositionMeta {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  tookProfit: boolean;
  sellPending: boolean;
  buyPending: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, PositionMeta>();
let firstSlot = -1;
let roundTrips = 0;
const closedMints = new Set<string>();

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function decayed(coin: Coin, slot: number): void {
  const gap = Math.max(0, slot - coin.decaySlot);
  if (gap === 0) return;
  const keep = Math.pow(0.5, gap / 32); // 36-slot half-life for flow
  coin.decayBuy *= keep;
  coin.decaySell *= keep;
  coin.decaySlot = slot;
}

function buyShare(coin: Coin, slot: number): number {
  decayed(coin, slot);
  const total = coin.decayBuy + coin.decaySell;
  return total <= 0 ? 0 : coin.decayBuy / total;
}

function priceAgo(coin: Coin, slot: number, back: number): number {
  const target = slot - back;
  let best = coin.createPrice;
  for (const s of coin.samples) {
    if (s.slot <= target) best = s.price;
    else break;
  }
  return best;
}

interface Candidate {
  coin: Coin;
  score: number;
  stakeLamports: bigint;
}

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

/**
 * Score a coin for entry, or return -1 when any hard gate fails. The relaxed
 * tier is only for the pace guard (see onBatch): looser gates, dust stake,
 * used when round trips are behind the 20-coin bar for the window.
 */
function entryScore(state: BotState, coin: Coin, slot: number, relaxed: boolean): number {
  if (coin.dead || coin.entered || held.has(coin.mint)) return -1;
  const curve = state.curves.get(coin.mint);
  if (curve === undefined || curve.complete) return -1;
  const age = slot - coin.createdSlot;
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return -1;
  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol < (relaxed ? 3 : MIN_REAL_SOL) || realSol > MAX_REAL_SOL) return -1;
  if (coin.trades < (relaxed ? 12 : MIN_TRADES)) return -1;
  if (coin.buyers.size < (relaxed ? 10 : MIN_UNIQUE_BUYERS)) return -1;
  if (coin.creatorSold) return -1;
  if (coin.price <= 0 || coin.createPrice <= 0) return -1;

  const share = buyShare(coin, slot);
  if (share < (relaxed ? 0.58 : MIN_BUY_SHARE)) return -1;
  const momentum = coin.price / Math.max(priceAgo(coin, slot, 60), 1e-30);
  if (momentum < (relaxed ? 0.98 : MIN_MOMENTUM) || momentum > (relaxed ? 2.4 : MAX_MOMENTUM)) return -1;
  const lift = coin.price / coin.createPrice;
  if (lift < (relaxed ? 1.0 : MIN_LIFT_FROM_CREATE) || lift > (relaxed ? 3.5 : MAX_LIFT_FROM_CREATE)) return -1;
  if (coin.peakPrice > 0 && coin.price < coin.peakPrice * (1 - (relaxed ? 0.2 : MAX_OFF_PEAK))) return -1;
  // Strangers must be doing the lifting: creator flow alone is a setup, not demand.
  if (coin.buySol > 0 && coin.creatorBuySol / coin.buySol > (relaxed ? 0.5 : 0.35)) return -1;
  // A coin nobody touched recently is not momentum, whatever its totals say.
  if (slot - coin.lastSlot > 24) return -1;

  const flowScore = clamp01((share - 0.5) / 0.5);
  const crowdScore = clamp01(coin.buyers.size / 40);
  const paceScore = clamp01(coin.trades / Math.max(age, 1) / 1.2);
  const momentumScore = clamp01(Math.log(momentum) / Math.log(2.2));
  const reserveScore = clamp01(realSol / 40);
  const freshness = clamp01(1 - age / MAX_AGE_SLOTS);
  return (
    2.4 * flowScore +
    1.7 * crowdScore +
    1.3 * paceScore +
    1.6 * momentumScore +
    0.9 * reserveScore +
    0.7 * freshness
  );
}

function stakeFor(state: BotState, coin: Coin, score: number): bigint {
  const cap = state.maxBuyLamports(coin.mint);
  const wanted = Math.min(
    MAX_STAKE_SOL,
    BASE_STAKE_SOL * (0.55 + score / 6),
  );
  const wantedLamports = BigInt(Math.floor(wanted * SOL));
  return cap < wantedLamports ? cap : wantedLamports;
}

/** Exit decision for one held coin: fraction to sell (0, 0.5 or 1) and why. */
function exitFraction(coin: Coin | undefined, meta: PositionMeta, slot: number): number {
  if (meta.sellPending || meta.buyPending) return 0;
  if (coin === undefined) return 0;
  if (coin.dead) return 1;
  if (meta.entryPrice <= 0) return 0;
  const ratio = coin.price / meta.entryPrice;
  const heldSlots = slot - meta.entrySlot;
  if (coin.creatorSold) return 1;
  if (ratio <= HARD_STOP) return 1;
  if (heldSlots >= MAX_HOLD_SLOTS) return 1;
  const peakRatio = meta.peakPrice / meta.entryPrice;
  if (peakRatio >= TRAIL_ARM && coin.price <= meta.peakPrice * (1 - TRAIL_GIVEBACK)) return 1;
  if (!meta.tookProfit && ratio >= TAKE_PROFIT) return 0.5;
  if (heldSlots >= STALE_SLOTS && ratio < STALE_MAX_GAIN) return 1;
  if (heldSlots >= 90 && ratio < 1.02 && buyShare(coin, slot) <= PANIC_BUY_SHARE) return 1;
  return 0;
}

function noteCreate(mint: string, creator: string, slot: number, price: number): void {
  if (coins.has(mint)) return;
  coins.set(mint, {
    mint,
    creator,
    createdSlot: slot,
    createPrice: price,
    price,
    peakPrice: price,
    trades: 0,
    buys: 0,
    sells: 0,
    buySol: 0,
    sellSol: 0,
    buyers: new Set<string>(),
    creatorSold: false,
    creatorBuySol: 0,
    lastSlot: slot,
    decayBuy: 0,
    decaySell: 0,
    decaySlot: slot,
    samples: [{ slot, price }],
    entered: false,
    dead: false,
  });
}

function noteTrade(
  mint: string,
  user: string,
  creator: string,
  isBuy: boolean,
  solAmount: number,
  slot: number,
  price: number,
): void {
  let coin = coins.get(mint);
  if (coin === undefined) {
    // First seen through a trade (created before the window): age is unknown,
    // so anchor it here; the age gate then treats it as newborn, which the
    // lift-from-create gate (price == create price) keeps out until it moves.
    noteCreate(mint, creator, slot, price);
    coin = coins.get(mint) as Coin;
  }
  decayed(coin, slot);
  coin.trades += 1;
  coin.lastSlot = slot;
  if (price > 0) {
    coin.price = price;
    if (price > coin.peakPrice) coin.peakPrice = price;
    const last = coin.samples[coin.samples.length - 1];
    if (last === undefined || slot - last.slot >= 8) {
      coin.samples.push({ slot, price });
      if (coin.samples.length > 96) coin.samples.splice(0, coin.samples.length - 96);
    }
  }
  if (isBuy) {
    coin.buys += 1;
    coin.buySol += solAmount;
    coin.decayBuy += solAmount;
    coin.buyers.add(user);
    if (user === coin.creator) coin.creatorBuySol += solAmount;
  } else {
    coin.sells += 1;
    coin.sellSol += solAmount;
    coin.decaySell += solAmount;
    if (user === coin.creator) coin.creatorSold = true;
  }
  const meta = held.get(mint);
  if (meta !== undefined && price > meta.peakPrice) meta.peakPrice = price;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fills first: they settle what is pending and what a position really cost.
    for (const fill of batch.fills) {
      const meta = held.get(fill.mint);
      if (meta === undefined) continue;
      if (fill.side === 'buy') {
        meta.buyPending = false;
        if (fill.status === 'filled' && BigInt(fill.token_amount) > 0n) {
          meta.entryPrice = Number(BigInt(fill.quote_lamports)) / Number(BigInt(fill.token_amount));
          meta.peakPrice = Math.max(meta.peakPrice, meta.entryPrice);
        } else if (fill.status !== 'filled') {
          held.delete(fill.mint);
          const coin = coins.get(fill.mint);
          if (coin !== undefined) coin.entered = false;
        }
      } else {
        meta.sellPending = false;
        if (fill.status === 'filled') {
          const still = state.positions.get(fill.mint);
          if (still === undefined || still.token_amount <= 0n) {
            held.delete(fill.mint);
            if (!closedMints.has(fill.mint)) {
              closedMints.add(fill.mint);
              roundTrips += 1;
            }
          }
        }
      }
    }

    // Ingest this batch of events before deciding anything on it.
    const touched = new Set<string>();
    for (const event of batch.events) {
      touched.add(event.mint);
      if (event.event === 'CreateEvent') {
        noteCreate(
          event.mint,
          event.creator,
          event.slot,
          priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)),
        );
      } else if (event.event === 'TradeEvent') {
        noteTrade(
          event.mint,
          event.user,
          event.creator,
          event.is_buy,
          Number(BigInt(event.quote_amount)) / SOL,
          event.slot,
          priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)),
        );
      } else {
        const coin = coins.get(event.mint);
        if (coin !== undefined) coin.dead = true;
      }
    }
    // Marks refresh held coins that had no event in this batch.
    for (const mark of batch.marks) {
      const coin = coins.get(mark.mint);
      if (coin === undefined) continue;
      const price = priceOf(BigInt(mark.virtual_quote_reserves), BigInt(mark.virtual_token_reserves));
      if (price > 0) {
        coin.price = price;
        const meta = held.get(mark.mint);
        if (meta !== undefined && price > meta.peakPrice) meta.peakPrice = price;
      }
    }

    // Exits before entries, so a freed slot can be reused in the same reply
    // only next batch (the harness counts the position until the sell fills).
    for (const [mint, meta] of held) {
      if (orders.length >= maxOrders) break;
      const position = state.positions.get(mint);
      if (position === undefined || position.token_amount <= 0n) continue;
      const fraction = exitFraction(coins.get(mint), meta, slot);
      if (fraction <= 0) continue;
      const amount =
        fraction >= 1 ? position.token_amount : position.token_amount / 2n;
      if (amount <= 0n) continue;
      orders.push({
        side: 'sell',
        mint,
        token_amount: amount,
        max_slippage_bps: 1_500,
      });
      meta.sellPending = true;
      if (fraction < 1) meta.tookProfit = true;
    }

    // Entries: only coins that traded in this batch can newly qualify.
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsFree > 0 && orders.length < maxOrders) {
      // Pace guard: the bar needs a 0.01+ SOL round trip on 20 coins. A 6-hour
      // window is roughly 54,000 slots, so aim for ~26 round trips across it;
      // when the count falls well behind that pace, the relaxed tier (looser
      // gates, 0.025 SOL stake) fills the gap cheaply instead of missing the bar.
      const elapsed = slot - firstSlot;
      const expectedTrips = (elapsed * 26) / 54_000;
      const behind =
        elapsed > 8_000 &&
        roundTrips + held.size < 24 &&
        roundTrips + held.size < expectedTrips * 0.75;
      const candidates: Candidate[] = [];
      for (const mint of touched) {
        const coin = coins.get(mint);
        if (coin === undefined) continue;
        let score = entryScore(state, coin, slot, false);
        let stake = score >= 0 ? stakeFor(state, coin, score) : 0n;
        if (score < 0 && behind) {
          score = entryScore(state, coin, slot, true);
          if (score >= 0) {
            const cap = state.maxBuyLamports(coin.mint);
            const dust = BigInt(Math.floor(0.025 * SOL));
            stake = cap < dust ? cap : dust;
          }
        }
        if (score < 0) continue;
        if (stake < BigInt(Math.floor(MIN_STAKE_SOL * SOL))) continue;
        candidates.push({ coin, score, stakeLamports: stake });
      }
      candidates.sort((a, b) => b.score - a.score || (a.coin.mint < b.coin.mint ? -1 : 1));
      let free = state.freeCashLamports();
      const tx = state.txFeeLamports();
      for (const candidate of candidates) {
        if (slotsFree <= 0 || orders.length >= maxOrders) break;
        if (free < candidate.stakeLamports + tx) continue;
        // Keep some bankroll uncommitted for later prints unless behind pace.
        if (!behind && free - candidate.stakeLamports < LAMPORTS_PER_SOL * 1n) continue;
        orders.push({
          side: 'buy',
          mint: candidate.coin.mint,
          quote_lamports: candidate.stakeLamports,
          max_slippage_bps: 900,
        });
        candidate.coin.entered = true;
        held.set(candidate.coin.mint, {
          entrySlot: slot,
          entryPrice: candidate.coin.price,
          peakPrice: candidate.coin.price,
          tookProfit: false,
          sellPending: false,
          buyPending: true,
        });
        free -= candidate.stakeLamports + tx;
        slotsFree -= 1;
      }
    }

    // Prune long-dead coins so a 6-hour window stays cheap to scan.
    if (batch.seq % 2_000 === 1_999) {
      for (const [mint, coin] of coins) {
        if (held.has(mint)) continue;
        if (coin.dead || slot - coin.createdSlot > 6_000) coins.delete(mint);
      }
    }
    return orders;
  },
});
