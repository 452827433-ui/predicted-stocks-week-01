# Kestrel Intraday Momentum

[![make.fun predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/452827433-ui/predicted-stocks-week-01/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/452827433-ui/predicted-stocks-week-01/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01)

Live US equities and leveraged-ETF intraday momentum bot built for the [make.fun `predicted-stocks-week-01`](https://make.fun/bounty/predicted-stocks-week-01) competition on `predicted.gg` (`asset_class: stock`, zero third-party dependencies, Node.js 22+).

## Strategy Design (Optimized for MPPM `γ = 10`)

Under `MPPM(γ = 10)`, left-tail daily losses are penalized exponentially via `(1 + r_t)^-9`, while steady positive daily returns compound sharply with near-zero drawdown:

1. **Opening Range Breakout + Trend Confirmation (`src/strategy.mjs`)**: Tracks the first 15 minutes of each regular NYSE session (`09:30–09:45 ET`) across liquid bull/inverse ETF pairs (`TQQQ/SQQQ`, `SOXL/SOXS`, `UPRO/SPXU`, `TNA/TZA`, `LABU/LABD`, `NVDL/NVD`, `TSLL/TSLQ`, `MSTU/MSTZ`) anchored by `SPY`, `QQQ`, and `IWM` regime confirmation. Uses long-only exposure on bull or inverse funds to eliminate short-borrow constraints.
2. **Relative-Strength Selection & Volatility-Normalized Sizing**: Ranks aligned pairs by normalized breakout velocity and intraday VWAP/EMA alignment, allocating into the top 1–3 highest-conviction tickers while scaling position size inversely to intraday range/ATR so single-name spikes cannot break daily risk limits.
3. **MPPM Daily Risk Ratchet (`src/config.mjs`, `src/runner.mjs`)**:
   - Hard daily drawdown floor (`-0.90%` from session open equity) halts new risk and flattens immediately.
   - Trailing profit ratchet locks in gains as intraday P&L rises (`+1.5% -> +0.5%`, `+3.0% -> +1.8%`, `+5.0% -> +3.6%`, `+8.0% -> +6.4%`, `+12.0% -> +9.8%`).
   - Per-position ATR trailing stop and breakeven promotion after `+0.9%` move.
   - Hard end-of-day flatten at `15:50 ET` eliminates overnight gap risk completely.
4. **Venue Safety & Attribution (`src/venue.mjs`, `src/feeds.mjs`)**:
   - IPv4-first HTTP client with exponential backoff on `429`/`503`.
   - Redundant free US equity quotes (CNBC real-time batch primary, Nasdaq chart/info fallback) with stale-quote rejection.
   - Monotonic disk-persisted order sequence counter tagging every race order as `mf1.<commit8>.<n>` (`asset_class: stock`, `time_in_force: day`), keeping `tagged_orders / orders_accepted >= 0.80` and `out_of_class_fills === 0`.

## Files

- `main.ts` — Network-isolated sandbox entrypoint copying `PREDICTED.json` to `/output/PREDICTED.json`.
- `PREDICTED.json` — Signed `predicted.gg` bind-by-receipt file (`handle`, resting `BTC-USD` order, Ed25519 receipt).
- `src/config.mjs` — Verified universe pairs, NYSE session schedule, and MPPM risk parameters.
- `src/feeds.mjs` — Multi-source free quote and intraday chart provider.
- `src/strategy.mjs` — Pure signal, ranking, sizing, and exit state machine.
- `src/venue.mjs` — `predicted.gg` REST client with idempotency, reconciliation, and precision rounding.
- `src/runner.mjs` — Live daemon loop with `--dry-run` and `--once` modes.
- `src/simulate.mjs` — Exact `MPPM(γ = 10)` scorer and multi-regime intraday simulator.

## Local Usage

```bash
# Offline MPPM(gamma=10) simulator
node src/simulate.mjs

# Dry-run single cycle against live quotes and read-only venue state (no orders sent)
node src/runner.mjs --dry-run --once

# Live run (keys loaded from environment or external ~/.makefun env file; never commit keys)
RACE_COMMIT8=<8hex> CT_API_KEY=<key> node src/runner.mjs
```
