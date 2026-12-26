// Pure intraday momentum, opening-range breakout, volatility-scaled sizing, and MPPM(gamma=10) risk engine.
import { REGIME_ANCHORS, RISK, SESSION, TRADE_PAIRS } from './config.mjs';

export function createDayState(dayKey, openEquity) {
  return {
    dayKey,
    openEquity,
    dayPeakReturn: 0,
    lockedFloor: RISK.maxDailyLossFrac,
    haltedForDay: false,
    haltReason: null,
    orbSeedAttempted: false,
    dayFills: 0,
    ticks: 0,
    symbols: {},     // sym -> { orbHigh, orbLow, orbReady, emaFast, emaSlow, vwapNum, vwapDen, lastVol, lastPrice, openPrice, dailyVol }
    pairCooldown: {},// pairId -> ticks remaining
    posMeta: {},     // sym -> { entryPrice, peakPrice, stopPrice, entryTick, pairId, dir }
  };
}

export function updateSymbolState(day, sym, q, etMin, seededDailyVol = null) {
  const quoteIsToday = typeof q.lastTime === 'string' && q.lastTime.includes(day.dayKey);
  const safeOpen = quoteIsToday && q.open > 0 ? q.open : q.last;
  let s = day.symbols[sym];
  if (!s || !(s.emaFast > 0)) {
    const preOrbReady = Boolean(s?.orbReady);
    const preOrbHigh = s?.orbHigh > 0 ? s.orbHigh : q.last;
    const preOrbLow = s?.orbLow > 0 ? s.orbLow : q.last;
    s = {
      orbHigh: preOrbReady ? preOrbHigh : q.last,
      orbLow: preOrbReady ? preOrbLow : q.last,
      orbReady: preOrbReady || etMin >= SESSION.orbEndMin,
      emaFast: q.last,
      emaSlow: q.last,
      vwapNum: q.last,
      vwapDen: 1,
      lastVol: q.volume,
      lastPrice: q.last,
      openPrice: safeOpen,
      dailyVol: seededDailyVol ?? 0.025,
    };
    day.symbols[sym] = s;
    return s;
  }

  if (quoteIsToday && q.open > 0 && !(s.openPrice > 0)) s.openPrice = q.open;
  if (etMin < SESSION.orbEndMin) {
    // Track opening range strictly from live ticks so prior-day CNBC high/low never pollutes ORB
    s.orbHigh = Math.max(s.orbHigh, q.last);
    s.orbLow = Math.min(s.orbLow, q.last);
  } else {
    s.orbReady = true;
    // If booted mid-day without chart seed, ensure ORB stays well-formed
    if (!(s.orbHigh >= s.orbLow && s.orbLow > 0)) {
      s.orbHigh = Math.max(s.openPrice || q.last, q.last);
      s.orbLow = Math.min(s.openPrice || q.last, q.last);
    }
  }

  s.emaFast = RISK.emaFastAlpha * q.last + (1 - RISK.emaFastAlpha) * s.emaFast;
  s.emaSlow = RISK.emaSlowAlpha * q.last + (1 - RISK.emaSlowAlpha) * s.emaSlow;

  const dv = q.volume > s.lastVol ? q.volume - s.lastVol : 0;
  const weight = dv > 0 ? Math.min(dv, 5_000_000) : 1;
  s.vwapNum += q.last * weight;
  s.vwapDen += weight;
  s.lastVol = q.volume;
  s.lastPrice = q.last;
  if (seededDailyVol && seededDailyVol > 0) s.dailyVol = seededDailyVol;
  return s;
}

export function getVwap(s) {
  return s && s.vwapDen > 0 ? s.vwapNum / s.vwapDen : s?.lastPrice ?? 0;
}

/** Compute daily drawdown floor + trailing profit ratchet floor from day high-water mark. */
export function updateDailyRatchet(day, equity) {
  if (!(day.openEquity > 0) || !(equity > 0)) return { dayReturn: 0, triggered: false };
  const dayReturn = (equity - day.openEquity) / day.openEquity;
  if (dayReturn > day.dayPeakReturn) day.dayPeakReturn = dayReturn;

  let floor = RISK.maxDailyLossFrac;
  for (const tier of RISK.profitRatchetTiers) {
    if (day.dayPeakReturn >= tier.peak) {
      floor = Math.max(floor, tier.lock);
      break;
    }
  }
  day.lockedFloor = Math.max(day.lockedFloor, floor);

  if (!day.haltedForDay && dayReturn <= day.lockedFloor) {
    day.haltedForDay = true;
    day.haltReason = day.lockedFloor > 0
      ? `profit_ratchet_locked (${(dayReturn * 100).toFixed(2)}% <= ${(day.lockedFloor * 100).toFixed(2)}%, peak=${(day.dayPeakReturn * 100).toFixed(2)}%)`
      : `daily_loss_floor (${(dayReturn * 100).toFixed(2)}% <= ${(day.lockedFloor * 100).toFixed(2)}%)`;
    return { dayReturn, triggered: true };
  }
  return { dayReturn, triggered: false };
}

/** Broad market regime score from SPY, QQQ, IWM (positive = risk-on, negative = risk-off). */
export function computeMarketRegime(day) {
  let sum = 0;
  let count = 0;
  for (const sym of REGIME_ANCHORS) {
    const s = day.symbols[sym];
    if (!s || !(s.openPrice > 0) || !(s.lastPrice > 0)) continue;
    const fromOpen = (s.lastPrice - s.openPrice) / s.openPrice;
    const emaSlope = (s.emaFast - s.emaSlow) / Math.max(s.emaSlow, 1e-6);
    const vwapDev = (s.lastPrice - getVwap(s)) / Math.max(getVwap(s), 1e-6);
    sum += 0.45 * fromOpen + 0.35 * emaSlope + 0.20 * vwapDev;
    count += 1;
  }
  return count > 0 ? sum / count : 0;
}

/** Score a single pair leg (bull or bear ETF) on breakout, trend alignment, and intraday momentum. */
function scorePairSide(day, pair, side, regimeScore) {
  const sym = side === 'bull' ? pair.bull : pair.bear;
  const s = day.symbols[sym];
  const anchor = day.symbols[pair.anchor];
  if (!s || !(s.lastPrice > 0) || !s.orbReady) return null;

  const dir = side === 'bull' ? 1 : -1;
  // Regime alignment gate: do not enter bull legs in strong downtrends or bear legs in strong uptrends
  if (dir * regimeScore < RISK.minRegimeConfirm) return null;

  const vwap = getVwap(s);
  const fromOpen = (s.lastPrice - s.openPrice) / Math.max(s.openPrice, 1e-6);
  const emaGap = (s.emaFast - s.emaSlow) / Math.max(s.emaSlow, 1e-6);
  const vwapGap = (s.lastPrice - vwap) / Math.max(vwap, 1e-6);
  const orbBreak = s.lastPrice > s.orbHigh
    ? (s.lastPrice - s.orbHigh) / Math.max(s.orbHigh, 1e-6)
    : -0.002;

  // Reject exhausted spike entries far beyond 1.6x typical daily vol
  if (fromOpen > Math.max(0.06, 1.6 * s.dailyVol)) return null;
  // Require price above slow EMA and VWAP
  if (emaGap <= 0 || vwapGap <= 0) return null;

  // Optional anchor confirmation (prevents trading noisy inverse spread glitches)
  let anchorAgree = 0;
  if (anchor && anchor.openPrice > 0) {
    const aMove = (anchor.lastPrice - anchor.openPrice) / anchor.openPrice;
    const expectedSign = pair.anchor === sym ? 1 : dir;
    anchorAgree = expectedSign * aMove > 0 ? 0.0015 : -0.002;
  }

  const rawScore = 0.35 * orbBreak + 0.30 * emaGap + 0.25 * vwapGap + 0.10 * fromOpen + anchorAgree;
  // Volatility-normalized conviction
  const normVol = Math.max(0.015, s.dailyVol);
  const score = rawScore / (normVol / 0.03);
  if (score < RISK.minBreakoutScore) return null;

  return {
    pairId: pair.id,
    symbol: sym,
    side,
    dir,
    price: s.lastPrice,
    score,
    dailyVol: normVol,
    weightCap: pair.weightCap,
    emaGap,
    vwapGap,
    fromOpen,
  };
}

/** Update per-position trailing stops and emit exit orders for stopped or invalidated holdings. */
function evaluateExits(day, positions, etMin, forceFlattenReason) {
  const exits = [];
  for (const [sym, pos] of positions.entries()) {
    const qty = Number(pos.qty ?? 0);
    if (!(qty > 0)) {
      delete day.posMeta[sym];
      continue;
    }
    const s = day.symbols[sym];
    const price = s?.lastPrice > 0 ? s.lastPrice : Number(pos.markPrice ?? 0);
    if (!(price > 0)) continue;

    if (forceFlattenReason) {
      exits.push({ symbol: sym, action: 'sell_all', qty, price, reason: forceFlattenReason });
      continue;
    }

    let meta = day.posMeta[sym];
    if (!meta) {
      const avg = Number(pos.avgPrice ?? price);
      const entryPrice = avg > 0 ? avg : price;
      meta = {
        entryPrice,
        peakPrice: Math.max(entryPrice, price),
        stopPrice: entryPrice * (1 + RISK.maxPositionStopPct),
        entryTick: day.ticks,
        pairId: TRADE_PAIRS.find((p) => p.bull === sym || p.bear === sym)?.id ?? sym,
      };
      day.posMeta[sym] = meta;
    }

    if (price > meta.peakPrice) meta.peakPrice = price;
    const gainPct = (price - meta.entryPrice) / meta.entryPrice;
    const peakGainPct = (meta.peakPrice - meta.entryPrice) / meta.entryPrice;

    // Breakeven promotion
    if (peakGainPct >= RISK.breakevenTriggerPct) {
      meta.stopPrice = Math.max(meta.stopPrice, meta.entryPrice * (1 + RISK.breakevenLockPct));
    }
    // Trailing profit stop
    if (peakGainPct >= RISK.trailTriggerPct) {
      const keepFrac = 1 - RISK.trailGivebackFrac;
      const trailLevel = meta.entryPrice * (1 + peakGainPct * keepFrac);
      meta.stopPrice = Math.max(meta.stopPrice, trailLevel);
    }

    // Hard stop / trailing stop exit
    if (price <= meta.stopPrice) {
      exits.push({
        symbol: sym,
        action: 'sell_all',
        qty,
        price,
        pairId: meta.pairId,
        reason: `stop_hit (gain=${(gainPct * 100).toFixed(2)}%, peak=${(peakGainPct * 100).toFixed(2)}%, stop=${meta.stopPrice.toFixed(2)})`,
      });
      continue;
    }

    // Momentum reversal exit after minimum holding period (~3 min)
    if (s && day.ticks - meta.entryTick >= 4) {
      const vwap = getVwap(s);
      const emaFlip = s.emaFast < s.emaSlow * 0.9985;
      const vwapBreak = s.lastPrice < vwap * 0.996;
      if (emaFlip && vwapBreak && gainPct < 0.006) {
        exits.push({
          symbol: sym,
          action: 'sell_all',
          qty,
          price,
          pairId: meta.pairId,
          reason: `trend_reversal (gain=${(gainPct * 100).toFixed(2)}%)`,
        });
      }
    }
  }
  return exits;
}

/** Main decision function returning { intents, regimeScore, dayReturn, candidates }. */
export function decideOrders(day, { equity, positions, etMin }) {
  day.ticks += 1;
  for (const id of Object.keys(day.pairCooldown)) {
    day.pairCooldown[id] = Math.max(0, day.pairCooldown[id] - 1);
    if (day.pairCooldown[id] === 0) delete day.pairCooldown[id];
  }

  const { dayReturn } = updateDailyRatchet(day, equity);
  const regimeScore = computeMarketRegime(day);

  // Hard flatten conditions: EOD or daily floor / profit ratchet hit
  let flattenReason = null;
  if (etMin >= SESSION.flattenMin) flattenReason = 'eod_flatten';
  else if (day.haltedForDay) flattenReason = day.haltReason || 'daily_halt';

  const exits = evaluateExits(day, positions, etMin, flattenReason);
  if (flattenReason) {
    return { intents: exits, regimeScore, dayReturn, candidates: [], halted: true };
  }

  // No new entries during opening range warmup or last 25 min of session
  if (etMin < SESSION.orbEndMin || etMin >= SESSION.noNewEntryMin) {
    return { intents: exits, regimeScore, dayReturn, candidates: [], halted: false };
  }

  const exitingSyms = new Set(exits.map((e) => e.symbol));
  const activeSyms = new Set();
  const activePairs = new Set();
  let currentGross = 0;
  for (const [sym, pos] of positions.entries()) {
    const qty = Number(pos.qty ?? 0);
    if (!(qty > 0) || exitingSyms.has(sym)) continue;
    const p = day.symbols[sym]?.lastPrice || Number(pos.markPrice ?? 0);
    currentGross += qty * p;
    activeSyms.add(sym);
    const pair = TRADE_PAIRS.find((pr) => pr.bull === sym || pr.bear === sym);
    if (pair) activePairs.add(pair.id);
  }

  // Rank all valid bull/bear pair legs
  const candidates = [];
  for (const pair of TRADE_PAIRS) {
    if (activePairs.has(pair.id)) continue;
    if ((day.pairCooldown[pair.id] ?? 0) > 0) continue;
    const bull = scorePairSide(day, pair, 'bull', regimeScore);
    const bear = scorePairSide(day, pair, 'bear', regimeScore);
    if (bull && (!bear || bull.score >= bear.score)) candidates.push(bull);
    else if (bear) candidates.push(bear);
  }
  candidates.sort((a, b) => b.score - a.score);

  const intents = [...exits];
  let slotsLeft = RISK.maxConcurrentPositions - activeSyms.size;
  let budgetLeft = equity * RISK.maxTotalGrossFrac - currentGross;

  for (const c of candidates) {
    if (slotsLeft <= 0 || budgetLeft < RISK.minOrderNotional) break;
    // Inverse-volatility sizing capped by pair cap and global limits
    const volFrac = RISK.targetDailyVolPerPos / c.dailyVol;
    const rawFrac = Math.min(c.weightCap, RISK.maxPerPositionFrac, volFrac);
    const notional = Math.min(budgetLeft, RISK.maxOrderNotional, equity * rawFrac);
    if (notional < RISK.minOrderNotional) continue;
    intents.push({
      symbol: c.symbol,
      action: 'buy',
      notional,
      price: c.price,
      pairId: c.pairId,
      score: c.score,
      reason: `orb_mom (${c.side}, score=${(c.score * 1000).toFixed(2)}bp, reg=${(regimeScore * 1000).toFixed(1)}bp)`,
    });
    budgetLeft -= notional;
    slotsLeft -= 1;
  }

  // Gentle minimum-fill safeguard: if late afternoon and almost no fills yet, take one modest aligned SPY/QQQ probe
  const lateSession = etMin >= 14 * 60 && etMin < SESSION.noNewEntryMin;
  if (lateSession && activeSyms.size === 0 && intents.length === 0 && day.dayFills < RISK.minDailyTargetFills) {
    const dirSide = regimeScore >= 0 ? 'bull' : 'bear';
    const pair = TRADE_PAIRS[2]; // SPY 3x pair (UPRO/SPXU)
    const sym = dirSide === 'bull' ? pair.bull : pair.bear;
    const s = day.symbols[sym];
    if (s && s.lastPrice > 0 && (day.pairCooldown[pair.id] ?? 0) === 0) {
      const probeNotional = Math.min(10000, equity * 0.10);
      intents.push({
        symbol: sym,
        action: 'buy',
        notional: probeNotional,
        price: s.lastPrice,
        pairId: pair.id,
        score: 0.001,
        reason: `fill_pace_probe (${dirSide}, fills=${day.dayFills})`,
      });
    }
  }

  return { intents, regimeScore, dayReturn, candidates, halted: false };
}
