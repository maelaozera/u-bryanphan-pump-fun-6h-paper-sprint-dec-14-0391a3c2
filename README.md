# Lantern Rotation — Pump.fun 6H Paper Sprint (Dec 14)

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/maelaozera/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/maelaozera/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic, zero-dependency paper-trading bot for the make.fun
pump.fun replay: 10 SOL of paper money, six hours of bonding-curve events,
ranked by net PnL. No real funds are traded.

## Strategy

Most new curves die within minutes; a few keep attracting fresh buyers.
This bot only joins a curve after that broad buying is already visible:

- **Confirmed momentum gate** — enough real SOL reserve, many trades from
  many distinct buyers, lifetime and recent buy flow clearly ahead of sell
  flow, price up from first observation but not yet parabolic, and still
  near its peak.
- **Rug and whale filters** — skip curves whose creator has already sold
  a meaningful amount, or where one wallet accounts for too much of the
  buy volume. Exit early if the creator dumps while we hold.
- **Sizing** — target a fixed stake, clipped by the harness cap of 1% of
  the curve's real reserve and by free cash. Each coin is bought at most
  once; at most two new positions open per batch.
- **Exits** — let winners run toward a large take-profit with a trailing
  stop once well in profit, cut losers at a fixed loss, and time-stop
  stale positions. Exit value is estimated constant-product style, net of
  curve fees.
- **Guardrail filler** — late in the window, if the projected count of
  round trips on distinct coins is short of the 20-coin minimum bar,
  small quick trades on looser candidates top it up.

The bot speaks the `agent-fun/replay/v2` line protocol directly in
`main.ts` (Node 22+, no dependencies), uses no clock, randomness, or
network, and breaks score ties by mint address, so two runs on the same
data produce byte-identical order logs.
