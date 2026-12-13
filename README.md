# Pump.fun 6h Paper Replay Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/silver-wren-74/pumpfun-replay-dec13-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/silver-wren-74/pumpfun-replay-dec13-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

Deterministic momentum-continuation bot for make.fun's `pumpfun-replay/v2`
template (10 SOL paper bank, ranked by net PnL, guardrails: round trip of at
least 0.01 SOL on at least 20 coins, max drawdown 50%).

## Strategy

- **Depth first.** The order cap is 1% of a mint's real SOL reserve, so size
  only exists on coins that already attracted real money. Entries require a
  real reserve of at least 6 SOL and skip near-completion curves.
- **Momentum with buy pressure.** Entry needs +6% to +65% over ~150 slots,
  a non-negative ~750-slot trend (capped to avoid late-stage tops), decayed
  buy flow at least 62% of recent volume, and price within 5% of its recent
  peak so we never chase a coin that is already rolling over.
- **Mechanical exits.** Take-profit +45%, stop-loss -16%, trailing stop
  (arm at +22%, exit on a 12% drop from peak), fade exit, and time stops.
- **Guardrail insurance.** Every buy is at least 0.01 SOL, same-mint
  re-entries cool down for 8000 slots, and small probe round trips top up
  the distinct-coin count late in the window if it lags.
- **Drawdown control.** Deployed size stays well under the bank and new
  entries pause if marked equity draws down 18% from peak.
- **Deterministic.** Decisions depend only on slot numbers and reserves —
  no clock, no randomness, no environment.

Dev-window grade-local (process driver): net PnL +0.124 SOL, 27 coins with
a qualifying round trip, max drawdown 0.7%, reproduced byte for byte.

## Layout

- `main.ts` — the strategy (entrypoint, run as `node main.ts`)
- `vendor/makefun-bot.ts` — the kit's agent-fun/replay/v2 shim, vendored
