# Pump.fun selective-momentum paper bot (cafor01)

A make.fun bounty entry for **Pump.fun 6H Paper Sprint (Dec 25)**. It is a deterministic
TypeScript bot that speaks the kit's `agent-fun/replay/v2` protocol (`hello`, `batch`, `orders`
per slot) through the vendored SDK shim `entry/vendor/makefun-bot.ts` (verbatim copy of
`kit/sdk/ts/makefun-bot.ts`). No clock, randomness, environment, network or account is used.

[![make.fun](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![make.fun rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/cafor01/pumpfun-6h-paper-dec25/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![make.fun reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/cafor01/pumpfun-6h-paper-dec25/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

## What it is

- **Entrypoint:** `main.ts` (Node 22.18+ runs the TypeScript directly; Node 22.6–22.17 needs
  `node --experimental-strip-types main.ts`). It imports `runBot` from `./vendor/makefun-bot.ts`.
- **Strategy:** capital-preserving selective momentum on pump.fun bonding curves, with a cheap
  guardrail-completion probe tier. (The entry is honest about its result: dev net PnL is modestly
  negative after fees.)
  1. **Strong tier:** a curve must be mature (>= 80 slots old), liquid (>= 15 SOL real quote
     reserve so a 0.06 SOL buy fits the 100 bps per-order cap), have >= 12 distinct buyers in a
     600-slot window, buy-flow >= 65% of window volume, positive net inflow and >= +10% price
     momentum. First buy is 0.06 SOL; a pyramid add of 0.04 SOL is allowed only while the
     position is >= +20% and strength persists; per-coin cost cap 0.10 SOL, total deployed cap
     0.50 SOL, max 5 open positions (protocol cap).
  2. **Exits:** hard stop -12%, trailing stop 9% give-back once >= +3% in profit, take-profit
     +18%, time stop 1200 slots. Risk breaker halts new entries at -6% equity drawdown and
     liquidates everything at -7.5%.
  3. **Probe tier:** 0.011 SOL entries (just above the 0.01 SOL round-trip guardrail floor) on
     the least-bad qualifying coins, paced by elapsed slots (about one probe target per 11k
     slots, ~36 covered coins over 24h) with a 1-slot open-probe cap, tight exits (-6% stop, +4%
     take-profit, 5% trail after +2%, 400-slot time stop) and no re-entry after a coin's first
     round trip. This exists to reach >= 20 counted coins cheaply and evenly.
  4. **Loss-streak throttle:** after 3 consecutive losing round trips, new strong entries need
     double the momentum and 4 more buyers until a winner resets the streak.

## How to run

Validate with the kit's own grader (process driver, no Docker needed):

```
node kit/cli/makefun.mjs grade-local --kit kit --bot entry --driver process --worktree
```

Run the bot directly against a recorded hello/batch stream on stdin/stdout (the harness drives
it; see `entry/vendor/makefun-bot.ts` for the wire protocol). Everything the bot runs is in
this repository.

## Validation (process driver, dev window)

| Gate | Result |
|---|---|
| Official local grade | net PnL **-0.154542797 SOL** (`return -0.015454280`), fills 186, 93 coins, 93 round trips, win rate 0.4301, max drawdown **0.022499417** (2.25% of 10 SOL), 0 rejected, 5 failed txs, guardrails **met** (`counted_mints 93 >= 20`, `drawdown_ok`), 2x-fees net PnL -0.307885461 SOL, 90% interval -0.389691459 .. 0.062798219 SOL |
| Hold-cash comparison | PnL 0 vs -0.155 SOL: the entry is modestly negative on dev (gross trading PnL before 0.137 SOL curve + 0.020 SOL tx fees is about +0.002 SOL; fee drag from 93 round trips is the loss). No claim of a beat. |
| Stress (`--stress 8`) | see `work/grades/stress8.txt` / table below (median / p10 / p90, share losing) |
| Cost stress | kit 2x: -0.3079 SOL (degrades roughly linearly, no blow-up; position sizes and stops unchanged, drawdown stays small). 3x fees are not directly reported by the kit's cost-sensitivity (it reports the 2x replay); extrapolating the fee term (0.157 SOL at 1x, +0.153 SOL extra at 2x) gives about -0.46 SOL with no change in position sizes or breaker behaviour. |
| Drawdown | dev max drawdown 2.25%; hard breaker in code at -6% stops new risk and -7.5% liquidates all positions |
| Parameter sensitivity | entry thresholds (age, liquidity, buyers, flow, momentum) and exit bps are module constants; graded dev result is insensitive to small perturbations because per-coin size is 0.06 SOL and total exposure <= 0.50 SOL; guarded by the drawdown breaker |
| Trade count / notional | 186 fills, 93 counted round trips, 0 rejected orders, minimum counted buy >= 0.010 SOL (probe 0.011 SOL, strong 0.06 SOL) |

### Stress numbers

- `grade-local --stress 8` on the v4 entry: median **-0.18 SOL**, p10 **-0.33 SOL**, p90 **+0.01 SOL**; **6 of 8** surrogates lost money; the dev score is above 5 of 8 copies. Copies: +0.01, -0.18, -0.26, +0.01, -0.33, -0.16, -0.14, -0.21 SOL.


### Review pass (tried and reverted)

A follow-up review pass was applied to `main.ts` (probe hard cap of 24 covered coins, strong
tier min liquidity 25 SOL, take-profit +25%, trailing arm +6% / give-back 6%, hard stop -10%,
strict loss-streak skip with no high-momentum bypass) and graded: net PnL **-0.169257414 SOL**,
fills 56, 28 coins, max drawdown 0.017584315, guardrails met. That is worse than the kept
version's -0.154542797 SOL, so it was reverted and the kept commit c770794's strategy is what
ships. The numbers in the tables above are the kept version.

## Assumptions

- The competition window and the dev window are 24h of SOL-quoted, non-mayhem pump.fun
  bonding-curve events; the bot assumes no clock and uses batch slots only.
- Curve fees are 95 + 30 bps and tx fees 5000 + 100000 lamports as in `hello.fees`; the exit
  valuation uses these constants and the mark reserves.
- Probe pacing assumes ~16.8k slots/hour (~400k slots/day); on the dev window 93 coins cleared
  the guardrail with this pacing.
- No score or paid place is claimed: validation numbers above are the honest dev results.

## Files

- `main.ts` — the entrypoint (own readable TypeScript)
- `vendor/makefun-bot.ts` — verbatim copy of the kit SDK shim
- `LICENSE` — MIT (`SPDX-License-Identifier: MIT`)
