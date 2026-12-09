// Pump.fun 6H paper sprint entry: selective early-breakout bot that rides runners.
//
// The strategy lives in strategy.ts; this file only wires it to the replay
// harness. The grader runs `node /bot/main.ts` with the SDK vendored beside it.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
