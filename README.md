# Pump6h Ladder — crowd-probe pyramid for the tidy-panda 6H sprint

[![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/indra260/pump6h1215b-ladder/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/indra260/pump6h1215b-ladder/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A deterministic TypeScript bot for the make.fun
[Pump.fun 6H Paper Trading Sprint](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
(pumpfun-replay/v2, 10 SOL paper capital, max 5 open positions).

## Strategy in one line

Spend a small paced budget of tiny probes on young curves that already show
a real crowd, cut every probe that does not run almost immediately, and
pyramid only into curves that have already multiplied while their real
reserve proves fresh money is still arriving — no fixed take-profit, so one
mooner pays for the whole probe budget.

## How it trades

- **Entry gate** — a curve must show several distinct buyers, a buy-heavy
  trade mix, real reserve inside a sane band, price still near its peak,
  young age, and a creator who has not sold. Candidates are ranked by a
  crowd score and opened one at a time under a pacing rule.
- **Probe sizing** — small fixed size, always fitted under the harness
  per-order reserve cap and above the 0.01 SOL round-trip guardrail.
- **Exits** — creator-sell rug exit, hard stop, and a time stop for dead
  money; proven runners bank half, then ride a trailing stop with no cap.
- **Pyramid adds** — only into strength: price well above first entry and
  above the last add, real reserve deep enough to prove the crowd is still
  arriving, sized as a multiple of the original probe.
- **Rescue lane** — late in the window, if the distinct-mint guardrail is
  at risk, the crowd gate relaxes so the entry still qualifies.

## Layout

- `main.ts` — the whole strategy, written for this entry.
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, byte-identical
  to the competition kit.
- `LICENSE` — MIT.

Deterministic: no wall clock, no randomness, no network; the same event
stream always produces the same orders.
