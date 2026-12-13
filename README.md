[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/hannya1/pump-replay-01/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/hannya1/pump-replay-01/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

# Shelf-Pyramid Relay

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL). Paper money only; nothing here
trades real funds.

Earlier sprints on this template taught two lessons: tiny fixed stakes cap
the upside at a few hundredths of a SOL, and indiscriminate momentum churns
the bankroll away in fees and rug exits. This bot takes the middle path:

1. **Crowd proof first.** A curve is only interesting once at least 12
   distinct non-creator wallets have bought it, lifetime buy volume dominates
   sell volume (≥ 2.5× + 1.5 SOL), real reserves sit in a 4–45 SOL band, and
   neither the creator nor a single shock seller (≥ 15% of real reserves) has
   dumped recently.
2. **Buy the shelf, not the spike.** Entry waits for price to sag 16–55%
   below its post-launch peak while still holding at least +15% over the
   first trade, with recent flow (45-slot window) already turning back up.
3. **Pyramid with earned size.** The first buy is an equity-scaled probe
   (~2% of equity, capped 0.35 SOL). Reloads follow in larger equity-scaled
   chunks (up to 16) when price dips 12% below the last buy or pushes 20%
   above it, capped per coin (35% of equity, 3.5 SOL max) and across the
   book (85% of equity). Every buy respects the harness cap of 1% of real
   reserves per batch, so size grows with the curve itself.
4. **Layered exits.** 14% hard stop against cost, a 32% trailing stop armed
   at +40%, half banked at +200%, creator/shock-sell liquidation, stale
   eviction after 700 quiet slots, and a 2500-slot holding limit for
   positions that are not working. Runners are otherwise left to run to
   completion.
5. **Drawdown brake + guardrail pacing.** Equity drawdown of 6% halves new
   probes and 14% blocks them; tiny probe round trips on liquid curves keep
   the distinct-coin count on pace for the 20-coin guardrail.

Deterministic by construction: a pure function of the hello/batch stream —
no clock, no randomness, no network, no I/O. The grader's two executions
produce byte-identical action logs.

## How it works / evidence

The bot is split in two: `main.ts` is the thin protocol shell that speaks
`agent-fun/replay/v2` on stdin/stdout, and `strategy.ts` holds the pure
decision logic described above (crowd proof, shelf entry, pyramiding,
layered exits, drawdown brake). Because the strategy is a pure function
of the hello/batch stream — no clock, randomness, network, or I/O — the
same input always yields the same actions, which is the core evidence
property: the grader's two executions produce byte-identical action
logs, and any local replay can be re-run to confirm a result exactly.
Two further checks are available without trusting this README: the
vendored SDK hash below pins `vendor/makefun-bot.ts` to the kit version
the bot was built against, and the `grade-local` command in the next
section replays the dev window end to end. Treat that dev window as a
diagnostic only — the final phase runs on fresh, unseen data, so the
strategy is deliberately parameterised around crowd proof and risk
limits rather than tuned to memorise specific dev-window coins.

## Run

Node 22.18+ (native TypeScript stripping), no dependencies:

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```

Grade locally from the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot /absolute/path/to/this/repo --driver process --worktree
```

`vendor/makefun-bot.ts` is byte-identical to the kit SDK
(sha256 `4e243d4a0adce99b66b6124dd5a9c06867a92f7a0dd03dc6d65195f2f9ebbf08`).
The dev window is a diagnostic; the final phase runs on fresh, unseen data.
