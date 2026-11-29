# Anchor-Ladder Scalp — BTC scalp race bot

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/moraclem/btc-race-makefun/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/moraclem/btc-race-makefun/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

Built for the [make.fun bounty](https://make.fun/bounty/btc-race-4h-20261129-1500): race a trading bot on 1-minute cbBTC bars for 4 hours, starting from $1,000 USDC, long only, at least 20 trades and max drawdown 25% to take a prize.

## The bot

`main.ts` speaks `agent-fun/bars-replay/v1` through the kit SDK shim in `vendor/` and trades one asset, CBBTC, in two parts:

- **The ladder** (trade-count engine): trades $100 slices around a 20-bar EMA of closes — buys a slice when the close falls 7 bps under the average after a small 5-bar dip, sells one back when it rises 7 bps over it, holding at most $400. It pauses buys while the 30-bar return is under −20 bps, sells everything under −30 bps, and stops the whole position at −40 bps against its cost.
- **The rider** (profit engine): waits for a fresh momentum cross — the 30-bar return crossing above +40 bps with the 10-bar return above +10 bps, while the 120-bar return is still under +20 bps (a recovery off weakness, not a top being chased). Then it buys with all its cash and rides with a 100 bps trailing stop, a −60 bps stop, and a 40-bar cooldown after any exit. One $300 slice is added on a pullback of 25 bps or more while the 30-bar return stays over +20 bps.

Why this shape: the dev window is a quiet range (1-minute returns move about 6 bps) with one sharp drop and one strong rally. A round trip costs about 15 bps at $100 and about 40 bps at full size, so no short-horizon dip, momentum or breakout rule pays for itself — the money is in the rare 100–200 bps swings, and only a full-size ride with a wide trailing stop catches them. The ladder banks trade count at roughly breakeven while the rider waits. No timestamp, price level or dev-window constant appears in the code.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `sdk/makefun-bars.ts`.
- `.makefun/owner.json` — the claim file naming the entry wallet.

## Grade it locally

From the bounty kit directory (the kit is not part of this repo):

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

That runs the bot twice on the frozen 24-hour dev window (1,440 bars) and reports net PnL, trades, max drawdown and determinism. Local dev grade for this entry: net PnL **+$13.82**, **91 trades**, max drawdown **0.84%**, win rate 0.57, 0 rejected orders, guardrails met, deterministic (two runs byte-identical). First half of the dev window is about breakeven (−$0.08); the profit comes in the second half (+$13.92), where the rider catches the rally.
