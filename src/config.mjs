// Verified universe pairs, session windows, and MPPM(gamma=10) risk parameters.
// Every symbol below was verified active on predicted.gg (asset_class="stock").

export const COMPETITION_SLUG = 'predicted-stocks-week-01';
export const DEFAULT_API_URL = 'https://api.predicted.gg';
export const ASSET_CLASS = 'stock';
export const TIME_IN_FORCE = 'day';

// Market regime anchors used to confirm broad intraday direction (not traded directly unless ranked)
export const REGIME_ANCHORS = ['SPY', 'QQQ', 'IWM'];

// Bull/inverse leveraged pairs: always go LONG the winning leg (zero short-borrow friction).
// qtyStep reflects verified instrument qty_increment on predicted.gg (MSTU/NVDX require whole shares).
export const TRADE_PAIRS = [
  { id: 'nasdaq3x', anchor: 'QQQ', bull: 'TQQQ', bear: 'SQQQ', bullStep: 1e-6, bearStep: 1e-6, effLev: 3, weightCap: 0.45 },
  { id: 'semi3x',   anchor: 'SOXL', bull: 'SOXL', bear: 'SOXS', bullStep: 1e-6, bearStep: 1e-6, effLev: 3, weightCap: 0.38 },
  { id: 'sp3x',     anchor: 'SPY', bull: 'UPRO', bear: 'SPXU', bullStep: 1e-6, bearStep: 1e-6, effLev: 3, weightCap: 0.50 },
  { id: 'russell3x',anchor: 'IWM', bull: 'TNA',  bear: 'TZA',  bullStep: 1e-6, bearStep: 1e-6, effLev: 3, weightCap: 0.35 },
  { id: 'nvda2x',   anchor: 'NVDA', bull: 'NVDL', bear: 'NVD',  bullStep: 1e-6, bearStep: 1e-6, effLev: 2, weightCap: 0.35 },
  { id: 'tsla2x',   anchor: 'TSLA', bull: 'TSLL', bear: 'TSLQ', bullStep: 1e-6, bearStep: 1e-6, effLev: 2, weightCap: 0.30 },
  { id: 'mstr2x',   anchor: 'MSTR', bull: 'MSTU', bear: 'MSTZ', bullStep: 1,    bearStep: 1e-6, effLev: 2, weightCap: 0.25 },
  { id: 'bio3x',    anchor: 'LABU', bull: 'LABU', bear: 'LABD', bullStep: 1e-6, bearStep: 1e-6, effLev: 3, weightCap: 0.25 },
];

export const ALL_SYMBOLS = Array.from(new Set([
  ...REGIME_ANCHORS,
  ...TRADE_PAIRS.flatMap((p) => [p.anchor, p.bull, p.bear]),
]));

export const NASDAQ_ASSET_CLASS = new Map([
  ['SPY', 'etf'], ['QQQ', 'etf'], ['IWM', 'etf'],
  ['TQQQ', 'etf'], ['SQQQ', 'etf'], ['SOXL', 'etf'], ['SOXS', 'etf'],
  ['UPRO', 'etf'], ['SPXU', 'etf'], ['TNA', 'etf'], ['TZA', 'etf'],
  ['NVDL', 'etf'], ['NVD', 'etf'], ['TSLL', 'etf'], ['TSLQ', 'etf'],
  ['MSTU', 'etf'], ['MSTZ', 'etf'], ['LABU', 'etf'], ['LABD', 'etf'],
  ['NVDA', 'stocks'], ['TSLA', 'stocks'], ['MSTR', 'stocks'],
]);

export const SYMBOL_QTY_STEP = new Map();
for (const sym of ALL_SYMBOLS) SYMBOL_QTY_STEP.set(sym, 1e-6);
for (const p of TRADE_PAIRS) {
  SYMBOL_QTY_STEP.set(p.bull, p.bullStep);
  SYMBOL_QTY_STEP.set(p.bear, p.bearStep);
}

// NYSE Regular Session times in America/New_York minutes since midnight
export const SESSION = {
  openMin: 9 * 60 + 30,       // 09:30 ET
  orbEndMin: 9 * 60 + 45,     // 09:45 ET (15-min opening range warmup)
  noNewEntryMin: 15 * 60 + 35,// 15:35 ET (stop opening new positions)
  flattenMin: 15 * 60 + 50,   // 15:50 ET (hard EOD flatten, zero overnight gap risk)
  closeMin: 16 * 60,          // 16:00 ET
};

// Risk & MPPM(gamma=10) protection parameters
export const RISK = {
  pollIntervalSec: 45,            // Live monitoring cadence during NYSE session
  maxConcurrentPositions: 3,      // Diversify across top 1-3 aligned signals
  maxTotalGrossFrac: 1.15,        // Uses modest fraction of 2x buying power to avoid margin risk
  maxPerPositionFrac: 0.45,       // Hard cap per ticker before vol scaling
  targetDailyVolPerPos: 0.014,    // Target ~1.4% equity daily vol contribution per slot
  minOrderNotional: 1500,         // Skip dust rebalances
  maxOrderNotional: 45000,        // Gentle cap vs 1-min volume_cap
  maxDailyLossFrac: -0.0085,      // Hard daily drawdown stop (-0.85% from session open equity)
  maxPositionStopPct: -0.016,     // Initial per-position hard stop (-1.6% from entry price)
  breakevenTriggerPct: 0.0085,    // Move stop to +0.15% after +0.85% favorable move
  breakevenLockPct: 0.0015,
  trailTriggerPct: 0.015,         // Activate trailing stop after +1.5% favorable move
  trailGivebackFrac: 0.38,        // Give back at most 38% of peak position gain
  minBreakoutScore: 0.0030,       // Minimum normalized breakout/momentum strength to enter
  minRegimeConfirm: 0.0012,       // Anchor basket must lean with the trade direction
  emaFastAlpha: 0.35,             // Fast intraday EMA (~5-min smoothing at 45s ticks)
  emaSlowAlpha: 0.08,             // Slow intraday EMA (~20-min smoothing at 45s ticks)
  cooldownTicksAfterExit: 6,      // Wait ~4.5 min before re-entering same pair after stop
  minReentryEdgeBoost: 1.25,      // Demand slightly stronger signal after a stop-out
  // Daily trailing profit ratchet: once dayReturn >= peak, lock floor >= lock
  profitRatchetTiers: [
    { peak: 0.14, lock: 0.115 },
    { peak: 0.10, lock: 0.080 },
    { peak: 0.07, lock: 0.054 },
    { peak: 0.045, lock: 0.032 },
    { peak: 0.025, lock: 0.015 },
    { peak: 0.013, lock: 0.004 },
  ],
  // Ensure we comfortably exceed min_fills (10) & >=80% tagged orders across 3 sessions
  minDailyTargetFills: 4,
};
