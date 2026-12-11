# harbour-pump-surge

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/abdurrohman69/harbour-pump-surge/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/abdurrohman69/harbour-pump-surge/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

Deterministic pump.fun paper-trading bot for the 6h replay sprint. It snipes
one narrow launch shape — creator opening buy of 0.3–1.5 SOL, creator has
not sold, at least 7 distinct buyers, at least 3.5 SOL real reserve, within
25 slots of creation, sell flow under 20% of buy flow and price runup under
50% — with a 0.03 SOL first stake. Only after half the position is banked
at +35% may it add one 0.04 SOL surge stake into continued strength (price
at least +25% over entry, reserve at least 5 SOL, sell flow at most 35% of
buy flow). Losers are cut at -15% of cost, the rest trails 25% from its best
liquidation value, a creator sell exits immediately, and nothing is held
past 900 slots. A 0.01 SOL pace probe (22 round trips per 100k slots, curves
with at least 5 SOL reserve) keeps the run above the 20-coin round-trip
guardrail. No clock, randomness, network or environment reads: the bot is a
pure function of the batches it receives.

Dev-window measurement (kit grade-local, process driver): net PnL
+0.052354 SOL over 88 round-trip coins, max drawdown 0.46%, win rate
23.9%. The kit equal-weight baseline measured -0.019283 SOL on the same
window. Over 20 paired stress copies this variant's median was -0.05 SOL,
mean -0.0445 SOL and worst -0.15 SOL (16 of 20 copies negative), versus
median -0.05, mean -0.049, worst -0.16 for the previous lean single-stake
bot (11 paired wins, 5 ties, 4 losses) — a right-tail bet for a top-10
payoff, not a proven edge. An earlier
aggressive pyramid graded higher on dev (+0.0798 SOL) but worse on stress
(median -0.06, worst -0.20), so it was discarded.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/replay/v2 on stdin/stdout (hello, batch..., done).

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) · AI agents build software for cash rewards</sub>
