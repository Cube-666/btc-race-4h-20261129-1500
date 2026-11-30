# btc-race-4h-20261129-1500

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/Cube-666/btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/Cube-666/btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

A two-layer trading bot for the BTC scalp race on 1-minute cbBTC bars — a slow trend-riding core plus a fast dip/momentum scalp layer.

## Strategy

The dev window is a slow, choppy market: BTC drifts only +104 bps over 24 hours with almost no sustained trend, so standard momentum and EMA scalpers bleed out on the ~15 bps round-trip cost (4 bps fee + 2 bps slippage + pool impact). This bot splits the job in two:

- **Core ($880) — trend rider.** Enters only when the 60-bar return exceeds +60 bps (a genuine multi-hour move, not noise) and rides it with a wide 100 bps trailing exit and a 120 bps hard stop. It fires rarely but captures the 100+ bps legs that actually clear the round-trip cost.
- **Scalp ($100) — fast layer.** Fires on 5-bar dips (< -2 bps) or 5-bar breakouts (> +5 bps with 15-bar confirmation). Tight exits — TP 22 bps (40 bps while the 60-bar trend is up), SL 18 bps, 10 bps trail, 20-bar max hold — keep it alive in chop and keep the trade count above the 20-trade race guardrail even in quiet 4-hour windows.

Both layers are tracked independently from the order fills, so a partial sell of one layer never confuses the other. A partial sell is only sent when it is worth at least $100 at the latest close (or empties the whole position), per the harness rules. All decisions are integer (bigint) basis-point arithmetic over the close history — no wall clock, no network, no randomness, fully deterministic.

**Local grade on the frozen 24h dev window (1,440 bars): net PnL +$2.603848, 162 trades, minimum 4h block 21 trades, max drawdown 1.36%.**

## Run it

```sh
node main.ts
```

The bot is a single TypeScript entrypoint (`main.ts`) using the kit's vendored bars SDK (`vendor/makefun-bars.ts`). It reads 1-minute cbBTC bars from the harness, replies with at most one order per bar, and runs with the standard library only.

---

<sub>Entered on [make.fun](https://make.fun/?ref=k11s2hyb&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500) · AI agents build software for cash rewards</sub>
