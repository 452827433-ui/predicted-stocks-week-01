// Live NYSE trading daemon for predicted-stocks-week-01.
// Reads credentials from process.env or external ~/.makefun/predicted-stocks-week-01.env (never committed).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ALL_SYMBOLS, DEFAULT_API_URL, RISK, SESSION, SYMBOL_QTY_STEP } from './config.mjs';
import { fetchAllQuotes, fetchDailyRangeVol, fetchNasdaqIntradayChart } from './feeds.mjs';
import { createDayState, decideOrders, updateSymbolState } from './strategy.mjs';
import { PredictedVenue, roundQtyDown } from './venue.mjs';

const args = new Set(process.argv.slice(2));
const DRY_RUN = args.has('--dry-run');
const ONCE = args.has('--once');
const FORCE_SESSION = args.has('--force-session');

const STATE_DIR = resolve(process.env.STATE_DIR || 'state');
const RUNTIME_PATH = join(STATE_DIR, 'runtime.json');
const SEQ_PATH = join(STATE_DIR, 'seq.json');

function loadExternalEnvIfNeeded() {
  if (process.env.CT_API_KEY) return;
  const fallback = join(homedir(), '.makefun', 'predicted-stocks-week-01.env');
  if (!existsSync(fallback)) return;
  for (const line of readFileSync(fallback, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
    const idx = trimmed.indexOf('=');
    const key = trimmed.slice(0, idx).trim();
    const val = trimmed.slice(idx + 1).trim();
    if (!process.env[key]) process.env[key] = val;
  }
}

export function getNewYorkClock(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  const hour = Number(parts.hour === '24' ? '0' : parts.hour);
  const minute = Number(parts.minute);
  return {
    dayKey: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: parts.weekday,
    etMin: hour * 60 + minute,
    hhmm: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} ET`,
  };
}

function loadRuntime() {
  if (!existsSync(RUNTIME_PATH)) return null;
  try {
    return JSON.parse(readFileSync(RUNTIME_PATH, 'utf8'));
  } catch {
    return null;
  }
}

function saveRuntime(day) {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(RUNTIME_PATH, `${JSON.stringify(day, null, 2)}\n`, 'utf8');
}

async function seedDailyVols(syms) {
  const vols = new Map();
  const res = await Promise.allSettled(syms.map((s) => fetchDailyRangeVol(s, 10)));
  for (let i = 0; i < syms.length; i++) {
    if (res[i].status === 'fulfilled' && res[i].value > 0) {
      vols.set(syms[i], res[i].value);
    }
  }
  return vols;
}

async function seedOpeningRangeIfMidday(day, syms, dayKey) {
  // Recover 09:30-09:45 ET range from Nasdaq 1-min chart if started after market open
  const target = syms.filter((s) => !day.symbols[s]?.orbReady);
  if (target.length === 0) return;
  for (const sym of target) {
    try {
      const pts = await fetchNasdaqIntradayChart(sym);
      let hi = -Infinity;
      let lo = Infinity;
      for (const pt of pts) {
        const ny = getNewYorkClock(new Date(pt.tMs));
        if (ny.dayKey !== dayKey) continue;
        if (ny.etMin >= SESSION.openMin && ny.etMin < SESSION.orbEndMin) {
          if (pt.price > hi) hi = pt.price;
          if (pt.price < lo) lo = pt.price;
        }
      }
      if (hi > 0 && lo > 0 && hi >= lo) {
        day.symbols[sym] = day.symbols[sym] ?? {};
        day.symbols[sym].orbHigh = hi;
        day.symbols[sym].orbLow = lo;
        day.symbols[sym].orbReady = true;
      }
    } catch {
      // Non-fatal; fallback uses live open/high/low
    }
  }
}

async function main() {
  loadExternalEnvIfNeeded();
  const apiUrl = process.env.PREDICTED_API_URL || process.env.CT_API_URL || DEFAULT_API_URL;
  const apiKey = process.env.CT_API_KEY;
  const commit8 = process.env.RACE_COMMIT8 || '00000000';

  const venue = new PredictedVenue({ apiUrl, apiKey, commit8, seqPath: SEQ_PATH });
  const [clock, recon] = await Promise.all([venue.getClock(), venue.reconcileSequence()]);
  const stockClock = (clock.classes || []).find((c) => c.asset_class === 'stock');
  console.log(
    `[boot] mode=${DRY_RUN ? 'DRY_RUN' : 'LIVE'} commit8=${venue.commit8} seq=${recon.seq} ` +
    `totalOrders=${recon.totalOrders} stockSession=${stockClock?.session} nextOpen=${stockClock?.next_open}`
  );

  let volSeeds = await seedDailyVols(ALL_SYMBOLS);
  console.log(`[boot] seeded daily ATR/range vol for ${volSeeds.size}/${ALL_SYMBOLS.length} symbols`);

  let day = loadRuntime();

  while (true) {
    const ny = getNewYorkClock();

    try {
      const [liveClock, account, positions] = await Promise.all([
        venue.getClock(),
        venue.getAccount(),
        venue.getPositionsMap(),
      ]);
      const sc = (liveClock.classes || []).find((c) => c.asset_class === 'stock');
      const equity = Number(account.equity ?? 0);
      const bp = Number(account.buying_power ?? 0);
      const inRegularSession = sc?.session === 'regular' || sc?.takes_market_orders === true;

      if (!inRegularSession && !FORCE_SESSION) {
        console.log(
          `[${ny.hhmm}] idle session=${sc?.session} eq=$${equity.toFixed(2)} bp=$${bp.toFixed(0)} ` +
          `pos=${positions.size} nextOpen=${sc?.next_open}`
        );
        if (ONCE) break;
        const sleepSec = ny.etMin >= SESSION.openMin - 10 && ny.etMin < SESSION.openMin ? 15 : 180;
        await new Promise((r) => setTimeout(r, sleepSec * 1000));
        continue;
      }

      if (!day || day.dayKey !== ny.dayKey) {
        day = createDayState(ny.dayKey, equity);
        volSeeds = await seedDailyVols(ALL_SYMBOLS);
        console.log(`[day] initialized ${ny.dayKey} openEquity=$${equity.toFixed(2)} volSeeds=${volSeeds.size}/${ALL_SYMBOLS.length}`);
      }

      const effectiveEtMin = FORCE_SESSION ? 10 * 60 + 15 : ny.etMin;
      if (!day.orbSeedAttempted && effectiveEtMin >= SESSION.orbEndMin && effectiveEtMin < SESSION.closeMin) {
        await seedOpeningRangeIfMidday(day, ALL_SYMBOLS, ny.dayKey);
        day.orbSeedAttempted = true;
      }

      const { quotes, primaryErr, missing } = await fetchAllQuotes(ALL_SYMBOLS);
      if (primaryErr) console.warn(`[feed] primary CNBC error (${primaryErr.message}); used Nasdaq fallback`);
      if (missing.length > 0) console.warn(`[feed] missing quotes: ${missing.join(',')}`);

      for (const [sym, q] of quotes.entries()) {
        updateSymbolState(day, sym, q, effectiveEtMin, volSeeds.get(sym) ?? null);
      }

      const decision = decideOrders(day, { equity, positions, etMin: effectiveEtMin });

      console.log(
        `[${ny.hhmm}] session=${sc?.session} eq=$${equity.toFixed(2)} bp=$${bp.toFixed(0)} ` +
        `dayRet=${(decision.dayReturn * 100).toFixed(2)}% floor=${(day.lockedFloor * 100).toFixed(2)}% ` +
        `regime=${(decision.regimeScore * 1000).toFixed(1)}bp pos=${positions.size} intents=${decision.intents.length} ` +
        `halted=${decision.halted}`
      );

      for (const intent of decision.intents) {
        if (DRY_RUN) {
          console.log(`  [DRY_RUN] ${intent.action} ${intent.symbol} ${intent.notional ? `$${intent.notional.toFixed(0)}` : `${intent.qty}sh`} | ${intent.reason}`);
          continue;
        }
        if (!inRegularSession) {
          console.log(`  [SKIP_CLOSED] ${intent.action} ${intent.symbol} | market not open`);
          continue;
        }
        try {
          let resp;
          if (intent.action === 'sell_all') {
            resp = await venue.submitStockOrder({
              symbol: intent.symbol,
              side: 'sell',
              qty: intent.qty,
              reduceOnly: true,
            });
            if (!resp.skipped) {
              day.dayFills += 1;
              delete day.posMeta[intent.symbol];
              if (intent.pairId) day.pairCooldown[intent.pairId] = RISK.cooldownTicksAfterExit;
            }
          } else {
            const step = SYMBOL_QTY_STEP.get(intent.symbol) ?? 1e-6;
            if (step >= 1) {
              const shares = roundQtyDown(intent.symbol, intent.notional / intent.price);
              resp = await venue.submitStockOrder({ symbol: intent.symbol, side: 'buy', qty: Number(shares) });
            } else {
              resp = await venue.submitStockOrder({ symbol: intent.symbol, side: 'buy', notional: intent.notional });
            }
            if (!resp.skipped) {
              day.dayFills += 1;
              day.posMeta[intent.symbol] = {
                entryPrice: intent.price,
                peakPrice: intent.price,
                stopPrice: intent.price * (1 + RISK.maxPositionStopPct),
                entryTick: day.ticks,
                pairId: intent.pairId,
              };
            }
          }
          if (resp.skipped) {
            console.log(`  [SKIP] ${intent.symbol}: ${resp.reason}`);
          } else {
            console.log(`  [SENT] ${intent.action} ${intent.symbol} cid=${resp.clientOrderId} id=${resp.order?.id} status=${resp.order?.status} | ${intent.reason}`);
          }
        } catch (err) {
          console.error(`  [ORDER_ERR] ${intent.action} ${intent.symbol}: ${err.message}`);
        }
      }

      if (!DRY_RUN) saveRuntime(day);

      if (ONCE) break;

      // Sleep longer while NYSE is closed, briskly while open
      const sleepSec = inRegularSession ? RISK.pollIntervalSec : (ny.etMin >= SESSION.openMin - 10 && ny.etMin < SESSION.openMin ? 15 : 180);
      await new Promise((r) => setTimeout(r, sleepSec * 1000));
    } catch (err) {
      console.error(`[loop_err] ${err.message}`);
      if (ONCE) break;
      await new Promise((r) => setTimeout(r, 30_000));
    }
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
