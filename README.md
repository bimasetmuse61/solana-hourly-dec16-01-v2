# solana-hourly-dec16-01-v2 — Kestrel Hourly Rotation

[![make.fun · u-kestrel-forge-free-solana-hourly-cf30086b](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/bimasetmuse61/solana-hourly-dec16-01-v2/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/bimasetmuse61/solana-hourly-dec16-01-v2/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)

Bounty: https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b

Entry for make.fun bounty `u-kestrel-forge-free-solana-hourly-cf30086b`
(solana-bars-1h, 72h forward hourly bars, net PnL vs buy-and-hold; a placement
prize requires beating the house buy-and-hold baseline, at least 8 trades, and
max drawdown at most 25%).

## Strategy

Concentrated, regime-aware cross-sectional momentum, long only, deterministic,
no network and no paid APIs. `main.ts` (Node 22) speaks the
`agent-fun/bars-replay/v1` protocol via the vendored `vendor/makefun-bars.ts` shim.

- Per symbol from its own closes: `score = ret(6h) + 0.5*ret(18h) - 1.5*stdev(hourly rets)`,
  plus EMA(4) vs EMA(12) seeded at the first close (works in a 72-bar window, no warm-up).
- Regime = median 6h return across the 7-symbol universe. It sets the number of
  slots (2 weak / 3 rising / 4 strongly rising) and stake scale (30%-100%), so the
  bot holds mostly cash in a falling tape and widens only when the tape rises.
- Entry: top-scored candidates with score > 0.8%, EMA(4) > EMA(12), ret(3h) > 0,
  6-bar cooldown after a sale of the same symbol; in a falling regime only an
  exceptional score (> 2%) may enter.
- Exit whole position: -3.5% vs cost, -4.5% trailing from peak close, trend break
  (EMA(4) < EMA(12) and ret(6h) < -0.5%), ret(6h) < -2%, or +12% with ret(3h) < 0.
- Sizing 24/20/16/12% of equity by rank times regime factor, capped by harness
  weight room and unspent cash; slippage cap 150 bps; skip buys whose modelled
  pool impact exceeds 50 bps.
- Minimum-trades guardrail (>= 8): thresholds relax late if fills are short, and
  from bar 40 a small 10%-of-equity rotation trade runs every 4 bars until safe.

## Local check

The same strategy parameters were graded with the official kit `grade-local`
on the dev window in the predecessor build: net PnL about -$573 on $10,000,
34 trades, max drawdown about 6.0%, guardrails compliant, ahead of buy-and-hold
on that window (about -$863 before its fees). This v2 rebuild re-implements the
bot and its protocol shim from scratch with identical parameters and was smoke
tested locally on synthetic hourly bars (valid replies, buys issued once the
trend conditions were met). The final window is unseen 72h forward data; dev
performance does not guarantee the result.
