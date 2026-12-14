# Emberline — Pump.fun Paper Replay Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/jmjuve/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/rank.svg)](https://make.fun)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/jmjuve/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/reward.svg)](https://make.fun)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`agent-fun/replay/v2`): 10 SOL of paper money, at most 5 open positions, each
buy capped at 1% of a curve's real SOL reserve. No real funds are traded.

## Strategy

Most fresh pump.fun curves die, so Emberline only buys a young coin after
strangers — not just its creator — have already pushed real SOL in:

- **Entry gates:** age 30–2500 slots, real reserve 4–60 SOL, at least 18
  trades from at least 18 unique buyers, decayed recent flow at least 65%
  buy-side, price up 3%–120% versus ~60 slots ago and 10%–180% versus
  creation, no more than 12% off its peak, creator has not sold and did not
  supply more than 35% of the buy volume. On the kit's dev window the first
  version of this bot (looser gates, 0.16 SOL stakes) lost about 3 SOL over
  272 coins; tightening the crowd gates and cutting stake size is what
  turned it around, so both stay tight.
- **Scoring & sizing:** passing coins are ranked by flow, crowd size, trade
  pace, momentum, reserve depth and freshness; stake scales with score
  (about 0.03–0.16 SOL, never above the 1%-of-reserve cap).
- **Exits:** creator dump, −10% hard stop, trailing stop (arms at +30%,
  exits 22% below the peak), half banked at +120%, a stale-position time
  stop, a flow-flip panic exit, and a 550-slot maximum hold — these coins
  live fast or not at all.
- **Pace guard:** the bar needs a round trip on 20 coins. If the window is
  well along and round trips are behind pace (and still under 24 total), a
  relaxed tier with looser gates and a 0.025 SOL stake fills the gap
  cheaply instead of missing the bar.

Everything is decided from the `hello` caps, the current `batch` of events
and its `slot`, and state accumulated from earlier batches. The bot reads no
clock, no environment and no randomness, so its `orders` are byte-identical
across the grader's two executions.

## Layout

- `main.ts` — the whole strategy, authored for this entry.
- `vendor/makefun-bot.ts` — the kit's unmodified TypeScript SDK shim.
- `LICENSE` — MIT.

Run by the grader as `node main.ts`, speaking one JSON line per batch on
stdin/stdout.
