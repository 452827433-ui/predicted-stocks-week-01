// Multi-source free US equities quote and intraday chart provider (Node 22 stdlib only).
// Primary: CNBC real-time batch quotes (all symbols in a single HTTP request).
// Fallback: Nasdaq public info/chart/historical API.
import dns from 'node:dns';
import { NASDAQ_ASSET_CLASS } from './config.mjs';

dns.setDefaultResultOrder('ipv4first');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function parseNum(raw) {
  if (raw === null || raw === undefined) return NaN;
  const cleaned = String(raw).replace(/[$,%\s]/g, '').trim();
  if (!cleaned || cleaned === 'N/A' || cleaned === '--') return NaN;
  const v = Number(cleaned);
  return Number.isFinite(v) ? v : NaN;
}

function normalizeCnbcRow(row, nowMs) {
  const sym = String(row.symbol || '').trim().toUpperCase();
  const last = parseNum(row.last);
  const open = parseNum(row.open);
  const high = parseNum(row.high);
  const low = parseNum(row.low);
  const prevClose = parseNum(row.previous_day_closing);
  const volume = parseNum(row.volume);
  const extLast = parseNum(row.ExtendedMktQuote?.last);
  if (!sym || !(last > 0)) return null;
  return {
    symbol: sym,
    last,
    open: open > 0 ? open : last,
    high: high > 0 ? high : last,
    low: low > 0 ? low : last,
    prevClose: prevClose > 0 ? prevClose : last,
    volume: Number.isFinite(volume) && volume >= 0 ? volume : 0,
    extLast: extLast > 0 ? extLast : last,
    status: String(row.curmktstatus || ''),
    lastTime: String(row.last_time || ''),
    source: 'cnbc',
    fetchedAt: nowMs,
  };
}

export async function fetchCnbcBatch(symbols, timeoutMs = 12000) {
  const joined = symbols.join('|');
  const url =
    `https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol` +
    `?symbols=${encodeURIComponent(joined)}&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json`;
  const res = await fetch(url, {
    headers: {
      'user-agent': UA,
      accept: 'application/json, text/plain, */*',
      referer: 'https://www.cnbc.com/',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`CNBC HTTP ${res.status}`);
  const text = await res.text();
  if (!text.trim().startsWith('{')) throw new Error('CNBC returned non-JSON payload');
  const doc = JSON.parse(text);
  const rawList = doc?.FormattedQuoteResult?.FormattedQuote;
  const rows = Array.isArray(rawList) ? rawList : rawList ? [rawList] : [];
  const nowMs = Date.now();
  const out = new Map();
  for (const row of rows) {
    const q = normalizeCnbcRow(row, nowMs);
    if (q) out.set(q.symbol, q);
  }
  return out;
}

export async function fetchNasdaqQuote(symbol, timeoutMs = 10000) {
  const assetClass = NASDAQ_ASSET_CLASS.get(symbol) ?? 'etf';
  const url = `https://api.nasdaq.com/api/quote/${encodeURIComponent(symbol)}/info?assetclass=${assetClass}`;
  const res = await fetch(url, {
    headers: {
      'user-agent': UA,
      accept: 'application/json, text/plain, */*',
      origin: 'https://www.nasdaq.com',
      referer: 'https://www.nasdaq.com/',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`Nasdaq info HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  const p = doc?.data?.primaryData;
  const last = parseNum(p?.lastSalePrice);
  const netChange = parseNum(p?.netChange);
  const volume = parseNum(p?.volume);
  if (!(last > 0)) throw new Error(`Nasdaq missing price for ${symbol}`);
  const prevClose = Number.isFinite(netChange) ? Math.max(0.01, last - netChange) : last;
  return {
    symbol,
    last,
    open: last,
    high: last,
    low: last,
    prevClose,
    volume: Number.isFinite(volume) && volume >= 0 ? volume : 0,
    extLast: last,
    status: String(doc?.data?.marketStatus || ''),
    lastTime: String(p?.lastTradeTimestamp || ''),
    source: 'nasdaq',
    fetchedAt: Date.now(),
  };
}

/** Fetch intraday 1-minute chart points from Nasdaq for opening-range recovery after restarts. */
export async function fetchNasdaqIntradayChart(symbol, timeoutMs = 12000) {
  const assetClass = NASDAQ_ASSET_CLASS.get(symbol) ?? 'etf';
  const url = `https://api.nasdaq.com/api/quote/${encodeURIComponent(symbol)}/chart?assetclass=${assetClass}`;
  const res = await fetch(url, {
    headers: {
      'user-agent': UA,
      accept: 'application/json, text/plain, */*',
      origin: 'https://www.nasdaq.com',
      referer: 'https://www.nasdaq.com/',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`Nasdaq chart HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  const raw = doc?.data?.chart ?? [];
  return raw
    .map((pt) => ({ tMs: Number(pt.x), price: parseNum(pt.y), label: String(pt.z?.dateTime || '') }))
    .filter((pt) => Number.isFinite(pt.tMs) && pt.price > 0);
}

/** Fetch recent daily range percentages from Nasdaq historical table to seed ATR/volatility scaling. */
export async function fetchDailyRangeVol(symbol, lookbackDays = 10, timeoutMs = 12000) {
  const assetClass = NASDAQ_ASSET_CLASS.get(symbol) ?? 'etf';
  const from = new Date(Date.now() - lookbackDays * 2 * 86_400_000).toISOString().slice(0, 10);
  const url = `https://api.nasdaq.com/api/quote/${encodeURIComponent(symbol)}/historical?assetclass=${assetClass}&fromdate=${from}&limit=${lookbackDays}`;
  const res = await fetch(url, {
    headers: {
      'user-agent': UA,
      accept: 'application/json, text/plain, */*',
      origin: 'https://www.nasdaq.com',
      referer: 'https://www.nasdaq.com/',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return null;
  const doc = await res.json();
  const rows = doc?.data?.tradesTable?.rows ?? [];
  const ranges = [];
  for (const r of rows) {
    const hi = parseNum(r.high);
    const lo = parseNum(r.low);
    const cl = parseNum(r.close);
    if (hi > 0 && lo > 0 && cl > 0 && hi >= lo) ranges.push((hi - lo) / cl);
  }
  if (!ranges.length) return null;
  return ranges.reduce((a, b) => a + b, 0) / ranges.length;
}

/** Fetch quotes for all symbols with CNBC primary and Nasdaq per-symbol fallback for missing tickers. */
export async function fetchAllQuotes(symbols) {
  let quotes = new Map();
  let primaryErr = null;
  try {
    quotes = await fetchCnbcBatch(symbols);
  } catch (err) {
    primaryErr = err;
  }
  const missing = symbols.filter((s) => !quotes.has(s));
  if (missing.length > 0) {
    const batch = await Promise.allSettled(missing.map((s) => fetchNasdaqQuote(s)));
    for (let i = 0; i < missing.length; i++) {
      if (batch[i].status === 'fulfilled') quotes.set(missing[i], batch[i].value);
    }
  }
  return { quotes, primaryErr, missing: symbols.filter((s) => !quotes.has(s)) };
}
