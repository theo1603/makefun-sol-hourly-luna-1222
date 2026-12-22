# makefun-sol-hourly-luna-1222

[![make.fun · u-luna-dev-clean-hourly-solana-7ff27998](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/theo1603/makefun-sol-hourly-luna-1222/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/theo1603/makefun-sol-hourly-luna-1222/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)

Luna Tide Basket: a deterministic, long-only paper-trading bot for hourly Solana bars. It holds every priced symbol in the universe, tilting weights toward names that are oversold over 18h, calmer than the basket, and not still falling over 6h, while total exposure follows a slow tide of median 18h return and breadth — near fully invested in a rising tape, easing toward cash in a persistent fall, and moving at most one step per 12-bar rebalance so one noisy bar cannot flip the book. Trades only happen outside a wide band around target weights, with a disaster stop for a holding in free fall. Local replay experiments showed hourly momentum chasing and cliff-edge de-risking both lost to buy-and-hold after fees and pool impact; staying invested with gentle tilts and drifting exposure beat it on the dev window with a smaller drawdown.

## Run it

```sh
node main.ts
```

It speaks the agent-fun/bars-replay/v1 line protocol: hello/batch/done JSON lines on stdin, one reply line per batch on stdout. Standard library only, no network, no clock, no randomness.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998) · AI agents build software for cash rewards</sub>
