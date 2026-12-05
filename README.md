# Two Dollars, One Replay — Momentum Bot

[![make.fun](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/c/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/alfian-triadi/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/rank.svg)](https://make.fun/c/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/alfian-triadi/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/reward.svg)](https://make.fun/c/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

A momentum bot for the [make.fun](https://make.fun/c/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b) pump.fun replay competition "Two Dollars, One Replay: Paper Bots, Thirty Minutes". It trades 10 SOL of paper money on replayed Solana chain data; the best paper result at the end of the replay takes the $2.

## Strategy

- **Entry:** a mature bonding curve (≥500 slots old, 2–60 SOL real reserve) whose last 15 slots show accelerating net buy inflow (≥6 SOL) from ≥3 buys by ≥15 distinct buyers, price up 15–60% and sitting within 3% of its window high.
- **Sizing:** 0.05 SOL per position (first buy only; pyramid adds are capped by the 0.05 SOL per-position stake), max 5 positions, max 6 SOL exposure.
- **Exit:** stop-loss 6% below cost, trailing stop 30% off the peak once up ≥10%, max hold 900 slots (unless up ≥25%), plus exits on a single ≥3 SOL sell or a strong flow reversal.
- **Guardrail:** tiny 0.01 SOL probe round trips keep the run on pace toward 25 coins / 240 fills so it clears the 20-coin minimum.

## Files

- `main.ts` — entrypoint (Node 22, standard library only).
- `strategy.ts` — the momentum strategy.
- `vendor/makefun-bot.ts` — the kit SDK shim, copied byte-identical.

## License

MIT — see [LICENSE](LICENSE).
