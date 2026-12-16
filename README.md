# Crowd Ladder — Pump.fun 6H Paper Trading Sprint

[![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/indra260/pump6h1215b-ladder/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/indra260/pump6h1215b-ladder/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template:
10 SOL of paper capital on a 6-hour pump.fun replay, ranked by net PnL
after every simulated fee. Paper money only; no real funds are traded.

## Strategy in one line

Spend a tiny, strictly paced probe budget only on fresh curves that already
drew a small crowd, bank half of the first bounce, then pyramid extra size
into the rare winner behind a trailing stop — the right tail decides.

- **Probes:** 0.02 SOL each, at most 28, paced over roughly the first 80k
  slots with a 1500-slot cooldown. Pacing is budgeted for the 6-hour scored
  window (not the 24-hour dev window) so the 20-coin round-trip guardrail
  stays reachable; a late rescue lane loosens entry if confirmed round
  trips are still short after 60k slots.
- **Entry screen:** real SOL reserve between 1 and 25, at least 3 distinct
  buyers, price within 10% of its peak, creator has not sold. When several
  coins qualify in one batch, the one with the most distinct buyers wins.
- **Exits:** hard stop at 0.90x entry, immediate exit if the creator sells
  after entry, a 20k-slot time stop for coins that never moved, and a
  trailing stop at 0.88x of the peak once the position has seen 1.25x.
  There is no fixed take-profit.
- **Banked slice:** half the position is sold at 1.25x entry, so the ladder
  that follows is funded by money already taken off the table.
- **Pyramid ladder:** after the slice is banked, up to four adds of 2x the
  probe while price is at least 1.5x entry, at least 1.25x the previous
  add, and the real reserve is at least 8 SOL. Adds respect the
  1%-of-real-reserve order cap with margin.
- **Determinism:** no clock and no randomness; candidate ties break on the
  mint address, so two executions produce byte-identical action logs.

## Layout

- `main.ts` — the bot, written for this competition.
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored
  byte-identical as the kit instructs.
- `LICENSE` — MIT.

Run by the grader as `node main.ts` speaking `agent-fun/replay/v2` on
stdin/stdout.
