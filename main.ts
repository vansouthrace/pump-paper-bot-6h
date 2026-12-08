// pump-paper-bot-6h: a deterministic paper-trading bot for the make.fun
// Pump.fun 6H Paper Bot Sprint (agent-fun/replay/v2, pumpfun-forward-6h).
//
// hello: the harness opens with a hello line carrying capital (10 SOL),
// caps (max 5 open positions, 1% of real reserve per buy, 16 orders max
// per batch) and fees. After that every batch carries one slot of events
// and the bot answers with one reply of orders for that slot.
//
// The strategy lives in strategy.ts: watch every fresh bonding curve
// from its CreateEvent, read its opening tape over the first few slots,
// buy only launches that look like real early demand, stake 0.1 SOL per
// coin, and close fast (take profit, stop loss, trailing stop, maximum
// hold, instant exit when the creator sells). Paper money only; no real
// funds, no network, no clock, no randomness — the same batch of events
// always yields the same orders.
//
// Run by the grader as `node /bot/main.ts` (Node 22 strips the types).
// The protocol shim is vendored beside it (vendor/makefun-bot.ts).

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
