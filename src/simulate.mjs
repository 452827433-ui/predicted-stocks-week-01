// Offline MPPM(gamma=10) calculator and multi-regime intraday stress-test simulator.
import { RISK, SESSION } from './config.mjs';
import { createDayState, decideOrders, updateSymbolState } from './strategy.mjs';

const RF_DAILY = 0.00016984127; // Matches predicted.gg window snapshot rf per NYSE trading day

export function computeMPPM(dailyReturns, gamma = 10, rf = RF_DAILY) {
  const T = dailyReturns.length;
  if (T === 0) return 0;
  let sumG = 0;
  for (const r of dailyReturns) {
    if (1 + r <= 0) return -100;
    sumG += ((1 + r) / (1 + rf)) ** (1 - gamma);
  }
  return (252 / (1 - gamma)) * Math.log(sumG / T);
}

// Deterministic LCG PRNG for reproducible offline scenario checks
function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function simulateDay(name, seed, driftPerTick, volPerTick, flipAt = null) {
  const rng = makeRng(seed);
  const startEq = 100_000;
  let cash = startEq;
  const positions = new Map(); // sym -> { qty, avgPrice, markPrice }
  const day = createDayState('2026-12-28', startEq);

  const pairs = [
    ['SPY', 740, 1], ['QQQ', 680, 1], ['IWM', 235, 1],
    ['TQQQ', 54, 3], ['SQQQ', 38, -3],
    ['UPRO', 100, 3], ['SPXU', 20, -3],
    ['TNA', 45, 3], ['TZA', 18, -3],
    ['SOXL', 39, 3], ['SOXS', 37, -3],
    ['NVDL', 65, 2], ['NVD', 12, -2], ['NVDA', 142, 1],
    ['TSLL', 22, 2], ['TSLQ', 19, -2], ['TSLA', 380, 1],
    ['MSTU', 15, 2], ['MSTZ', 8, -2], ['MSTR', 310, 1],
    ['LABU', 110, 3], ['LABD', 7, -3],
  ];
  const px = new Map(pairs.map(([s, p]) => [s, p]));
  const openPx = new Map(pairs.map(([s, p]) => [s, p]));
  const hiPx = new Map(pairs.map(([s, p]) => [s, p]));
  const loPx = new Map(pairs.map(([s, p]) => [s, p]));
  const mult = new Map(pairs.map(([s, , m]) => [s, m]));

  let fills = 0;
  let peakEq = startEq;
  let maxDd = 0;
  let stepIdx = 0;

  // Simulate 1-minute steps across full NYSE session (09:30 -> 15:58 ET = 388 ticks)
  for (let etMin = SESSION.openMin; etMin <= SESSION.closeMin - 2; etMin += 1) {
    stepIdx += 1;
    const activeDrift = flipAt && stepIdx >= flipAt ? -driftPerTick * 1.4 : driftPerTick;
    const u = (rng() + rng() - 1) * volPerTick;
    const baseRet = activeDrift + u;

    for (const [sym] of pairs) {
      const m = mult.get(sym);
      const idio = (rng() + rng() - 1) * volPerTick * 0.18 * Math.abs(m);
      const next = Math.max(0.5, px.get(sym) * (1 + m * baseRet + idio));
      px.set(sym, next);
      hiPx.set(sym, Math.max(hiPx.get(sym), next));
      loPx.set(sym, Math.min(loPx.get(sym), next));
      updateSymbolState(day, sym, {
        symbol: sym, last: next, open: openPx.get(sym), high: hiPx.get(sym), low: loPx.get(sym),
        prevClose: openPx.get(sym), volume: stepIdx * 10000,
      }, etMin, 0.03 * Math.abs(m));
    }

    let equity = cash;
    for (const [sym, p] of positions.entries()) {
      p.markPrice = px.get(sym);
      equity += p.qty * p.markPrice;
    }
    peakEq = Math.max(peakEq, equity);
    maxDd = Math.max(maxDd, (peakEq - equity) / peakEq);

    const { intents } = decideOrders(day, { equity, positions, etMin });
    for (const intent of intents) {
      const fillPx = px.get(intent.symbol);
      const feeBps = 0.00015; // realistic slippage + SEC/TAF proxy
      if (intent.action === 'sell_all') {
        const pos = positions.get(intent.symbol);
        if (!pos) continue;
        cash += pos.qty * fillPx * (1 - feeBps);
        positions.delete(intent.symbol);
        delete day.posMeta[intent.symbol];
        day.dayFills += 1;
        if (intent.pairId) day.pairCooldown[intent.pairId] = RISK.cooldownTicksAfterExit;
        fills += 1;
      } else {
        const spend = Math.min(intent.notional, cash + equity); // within 2x buying power
        if (!(spend > 0)) continue;
        const qty = (spend * (1 - feeBps)) / fillPx;
        cash -= spend;
        positions.set(intent.symbol, { qty, avgPrice: fillPx, markPrice: fillPx });
        day.posMeta[intent.symbol] = {
          entryPrice: fillPx,
          peakPrice: fillPx,
          stopPrice: fillPx * (1 + RISK.maxPositionStopPct),
          entryTick: day.ticks,
          pairId: intent.pairId,
        };
        day.dayFills += 1;
        fills += 1;
      }
    }
  }

  let endEq = cash;
  for (const [sym, p] of positions.entries()) endEq += p.qty * px.get(sym);
  const ret = (endEq - startEq) / startEq;
  return { name, ret, fills, maxDd, halted: day.haltedForDay, haltReason: day.haltReason, openPosEnd: positions.size };
}

// Verify exact MPPM math reference cases first
console.log('=== MPPM(gamma=10) Benchmark Table (2 flat prior days + 3 active days) ===');
for (const daily of [0, 0.015, 0.025, 0.04, 0.06, 0.08]) {
  const rs = [0, 0, daily, daily, daily];
  const tot = rs.reduce((a, r) => a * (1 + r), 1) - 1;
  console.log(`  +${(daily * 100).toFixed(1)}%/d x3 -> total=+${(tot * 100).toFixed(2)}% | MPPM(10)=${computeMPPM(rs, 10).toFixed(3)} | MPPM(3)=${computeMPPM(rs, 3).toFixed(3)}`);
}

console.log('\n=== Multi-Regime Intraday Stress Simulation ===');
const scenarios = [
  simulateDay('Trend Up (+1.8% SPY)', 101, 0.000048, 0.00035, null),
  simulateDay('Trend Down (-1.9% SPY)', 202, -0.000050, 0.00038, null),
  simulateDay('Choppy Range', 303, 0.000002, 0.00045, null),
  simulateDay('Trend Up -> Crash Reversal', 404, 0.000055, 0.00035, 190),
];
for (const s of scenarios) {
  console.log(
    `  ${s.name.padEnd(28)} | ret=${s.ret >= 0 ? '+' : ''}${(s.ret * 100).toFixed(2)}% | ` +
    `fills=${String(s.fills).padStart(2)} | mdd=${(s.maxDd * 100).toFixed(2)}% | openEnd=${s.openPosEnd} | ` +
    `${s.halted ? s.haltReason : 'ok'}`
  );
}
const weekSample = [0, 0, scenarios[0].ret, scenarios[2].ret, scenarios[1].ret];
console.log(`\nSample 5-day week [0, 0, up, chop, down]: MPPM(10)=${computeMPPM(weekSample, 10).toFixed(3)}`);
const badWeek = [0, 0, scenarios[0].ret, scenarios[3].ret, scenarios[1].ret];
console.log(`Sample 5-day week [0, 0, up, reversal, down]: MPPM(10)=${computeMPPM(badWeek, 10).toFixed(3)}`);
