# pump-paper-bot-6h

[![Make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/vansouthrace/pump-paper-bot-6h/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/vansouthrace/pump-paper-bot-6h/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Bot Sprint](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) on make.fun — 10 SOL of paper money, scored strictly by net PnL on a 6-hour pump.fun replay (`pumpfun-replay`, `pumpfun-forward-6h`). Paper money only; no real funds are traded.

## Strategy

Watch every fresh bonding curve from its `CreateEvent` and read its opening tape over the first few slots. The dev window taught a counter-intuitive lesson: the coins that survive are the ones whose price has barely moved from its create price with only a couple of early buyers — a flat, quiet tape. Coins that already pumped, or arrived with a crowd of buyers and a big creator buy, are usually someone else's exit liquidity.

So the bot only buys launches that are still near their create price (at most +10%), with at most three distinct early buyers, no creator sell, no big dump, and net buying flow. Each buy is small (0.1 SOL target, capped at 1% of the curve's real reserve per reply), topped up in later slots toward the stake so a round trip can reach the 0.01 SOL the guardrail counts. Positions close fast: take profit at +20%, cut at −10%, never hold past 60 slots, leave at once when the creator sells, and trail the best price once a coin runs.

## Layout

- `main.ts` — entrypoint: wires the strategy into the replay protocol.
- `strategy.ts` — the strategy itself (parameters in `DEFAULT_PARAMS`).
- `vendor/makefun-bot.ts` — the kit's protocol shim, vendored byte-identical.

## Local grade

Dev-window result with the kit's own grader (`grade-local --driver process`):

- Net PnL: **−0.058 SOL** (−0.58% on 10 SOL), 138 round trips, 138 distinct mints
- Max drawdown: 0.68% (guardrail: ≤ 50%)
- Win rate: 14.5% of round trips; the median coin is a small loss, the winners pay for the losers
- Top 3 coins made 53.6% of the gains — the score leans on a few runners, as the kit's stress copies confirm.

Run it yourself from the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process --worktree
```

## Rules

Deterministic: no clock, no randomness, no network, no I/O beyond stdin/stdout. The same batch of events always yields the same orders.

## License

MIT — see `LICENSE`.
