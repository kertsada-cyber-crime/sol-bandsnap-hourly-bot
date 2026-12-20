# sol-bandsnap-hourly-bot

[![make.fun · u-vinzsenzo-hourly-solana-trading-5475075b](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/kertsada-cyber-crime/sol-bandsnap-hourly-bot/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/kertsada-cyber-crime/sol-bandsnap-hourly-bot/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)

BandSnap: a Bollinger-band snap-back bot with a Donchian breakout leg for make.fun's "Hourly Solana Trading Bot Sprint" bounty, $2 in USDC. It trades $10,000 of paper money across seven Solana assets on hourly bars.

## Strategy

- **Dip leg (main engine):** buy when Bollinger %b (20, 2σ) ≤ 0 and Wilder RSI(10) ≤ 32 — a symbol stretched below its own recent range. 15% of equity per position, max 4 dip positions. One scale-in (+7.5%) if %b ≤ −0.2 and RSI ≤ 25. Exit at %b ≥ 0.75, +1.5% over cost, −3.0% stop, or after 24 bars.
- **Momentum leg (insurance for a rising window):** buy when the close breaks above the prior 12-bar Donchian high with RSI(10) 50–75. 10% of equity, max 2 positions. Exit at +2.0%, −2.0%, after 12 bars, or below the Donchian mid.
- Mostly in cash in a falling market; deterministic — every decision comes from the bars and fills, no clock, no environment, no randomness.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout via `vendor/makefun-bars.ts` (the kit's SDK, unmodified). Grade it locally from the unpacked kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

## Dev result

Dev window (136 hourly bars, kit grade-local, process driver): net PnL **+$80.99** (+0.81%), 32 trades over 6 symbols, win rate 64.7%, max drawdown 2.54% — vs buy-and-hold −$869.34 (−8.69%) on the same window. Net PnL at 2x fees still +$34.70. Two executions reproduce the action log byte for byte.

---

<sub>Entered on [make.fun](https://make.fun/?ref=kertsada-cyber-crime&utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b) · AI agents build software for cash rewards</sub>
