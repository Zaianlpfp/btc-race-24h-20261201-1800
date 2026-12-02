[![make.fun](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![Rank](https://make.fun/badge/btc-race-24h-20261201-1800/Zaianlpfp/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![Reward](https://make.fun/badge/btc-race-24h-20261201-1800/Zaianlpfp/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

# btc-race-24h-20261201-1800 — dip-buy mean-reversion bot (two entry classes)

Entry for [Race a BTC trading bot live for 24 hours](https://make.fun/bounty/btc-race-24h-20261201-1800): a bot that trades cbBTC/USDC on 1-minute on-chain bars with $1,000 of paper money. Long only, no leverage, one open position, full-size entries.

## Strategy

cbBTC 1-minute closes mean-revert after sharp intraday dips — but a shallow dip in a falling market is a trap, while a deep dip is usually a real washout. So there are two ways in, with different budgets and different patience, and one shared way out:

- **Shallow dip** — RSI(14) crosses up through 35 while the close is ≥125 bps below the rolling 240-bar high. At most **two** entries, but the second is earned: it only fires if the first shallow trade closed at a profit. A losing shallow dip means the market is falling, not bouncing, so the bot does not throw more cash after it.
- **Deep dip** — RSI(14) crosses up through 30 while the close is ≥200 bps below the rolling 240-bar high. Up to **two** entries, each allowed 360 bars.
- **Exits** (either class) — take-profit +300 bps, stop-loss (150 bps shallow / 100 bps deep), mean reversion (close back above the 240-bar SMA and ≥75 bps above cost), time stop, or forced flat at bar 1380. At most 3 entries total, ≥120 bars between a sell fill and the next entry, no entry in the last 120 bars.

Deterministic: no clock, no environment, no randomness — every decision is a pure function of the bars the harness sends.

## Backtest (dev window, 30 Nov 18:00Z → 1 Dec 18:00Z)

Graded locally with the kit's exact harness (`grade-local`, `--driver process`):

- **Net PnL: +$20.26** (dev gate: PASS, > $0 after all fees)
- Trades: 4 (2 entries: 2 buys + 2 sells), win rate 100%
- Max drawdown: 92.6 bps (0.00926)
- Fees paid: $1.62; net PnL at 2x fees: +$18.63
- Buy-and-hold on the same window: +$22.75
- Determinism: two separate `grade-local` runs gave identical `result_sha256` (`ab4ed305…`) and `action_log_sha256` (`aa19d77a…`); L1 regrade reproduced byte for byte; 0 rejected orders.

The bot deliberately trades less than holding: it only buys dips and sits in cash the rest of the time. The single-threshold v3 bot (200 bps only) made +$12.95 on the earlier 0200 window but fired zero trades on this window — this window never dips 200 bps below its 240-bar high — so it would fail the gate at $0. The two-class design keeps the gate pass while capping the shallow-dip risk: the same parameters score +$8.78 on the falling 0200 window and −$3.60 on the 1130-0200 window in the exact-engine simulator (mean +$8.48 across the three windows). The first version of this bot capped shallow entries at one and scored +$12.71 (2 trades); the winner-only second shallow entry (v2) recovers this window's second dip without changing either of the other two windows.

## Files

- `main.ts` — the bot (Node 22, entrypoint at the repo root)
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte-identical (sha256 `9677370b0ab7e759c486a929afc95a11fb0fb32c7ec37053d3ebabd426aec5c8`)
- `.makefun/owner.json` — claim file for the entry wallet
- `LICENSE` — MIT
