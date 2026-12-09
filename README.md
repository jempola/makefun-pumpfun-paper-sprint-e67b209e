# Pump.fun 6H Paper Sprint — selective breakout rider

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/jempola/makefun-pumpfun-paper-sprint-e67b209e/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/jempola/makefun-pumpfun-paper-sprint-e67b209e/reward.svg)

A deterministic paper-trading bot for [Pump.fun 6H Paper Sprint: Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) on [make.fun](https://make.fun). It trades 10 SOL of paper money on a 6-hour pump.fun bonding-curve replay, scored by net PnL.

## Strategy

Most pump.fun coins die within minutes, but a few run 5–15x. This bot buys small and only buys coins that already show a live-launch signature, then rides the runners instead of scalping:

- **Entry** (first 10 slots after a coin is created): real SOL reserve 2–85 SOL, at least 4 distinct non-creator buyers and 6 buy trades, buy SOL at least 3x sell SOL, price up 15–45% from create, no single buyer over half the buy flow, creator still holding and creator buys under 2 SOL, and at least 0.02 SOL of net buy flow with 2+ fresh buyers in the last 8 slots. Fixed 0.06 SOL stake, one entry per coin, capped at 1% of the real reserve.
- **Exits**: no fixed take-profit. A trailing stop arms at +10% and sells on a 25% pullback from the peak value; a −30% stop loss; stale-tape exit after 200 slots without a trade; max hold 4,500 slots; exit immediately if the creator sells.
- **No pyramiding**: sweeps showed adding to winners dilutes the trailing stop's peak and loses money, so adds are disabled.
- **Guardrail probes**: if fewer than 10 coins have been entered after 100 coins were created (at most 8 probes per run), tiny 0.012 SOL round trips on a looser filter keep the 20-coin guardrail in reach on a quiet window.

Everything is decided from the slot number and the events in each batch — no clock, no randomness, no network — so two runs produce identical orders.

## Local results (dev window, `grade-local --driver process`)

- **Net PnL +0.626 SOL** (+6.26%; 90% interval −0.05…+1.73 SOL)
- 122 fills over 60 coins, 60 round trips, win rate 35%, max drawdown 1.6%
- Fees 0.082 SOL curve + 0.013 SOL tx; **+0.524 SOL at 2x fees**
- Top 3 coins made 76% of the gains; without them −0.06 SOL — the PnL is concentrated in a few runners, as designed

## Layout

- `main.ts` — entrypoint: wires the strategy to the replay harness
- `strategy.ts` — the strategy (entry filter, exits, probes)
- `vendor/makefun-bot.ts` — byte copy of the kit's `sdk/ts/makefun-bot.ts`

## License

MIT — see [LICENSE](LICENSE).
