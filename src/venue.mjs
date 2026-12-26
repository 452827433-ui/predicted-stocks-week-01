// IPv4-first predicted.gg REST client with idempotent mf1.<commit8>.<n> tagging,
// disk-persisted monotonic sequence counter, startup reconciliation, and safe precision rounding.
import dns from 'node:dns';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ASSET_CLASS, DEFAULT_API_URL, SYMBOL_QTY_STEP, TIME_IN_FORCE } from './config.mjs';

dns.setDefaultResultOrder('ipv4first');

const COMMIT8_RE = /^[0-9a-f]{8}$/i;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function roundQtyDown(symbol, qty) {
  const step = SYMBOL_QTY_STEP.get(symbol) ?? 1e-6;
  if (!(qty > 0)) return '0';
  if (step >= 1) {
    return String(Math.floor(qty / step) * step);
  }
  const decimals = Math.max(0, Math.round(-Math.log10(step)));
  const floored = Math.floor(qty / step) * step;
  return floored.toFixed(decimals);
}

export class PredictedVenue {
  constructor({ apiUrl = DEFAULT_API_URL, apiKey, commit8, seqPath }) {
    if (!apiKey || !apiKey.trim()) throw new Error('Missing CT_API_KEY');
    if (commit8 && !COMMIT8_RE.test(commit8)) {
      throw new Error(`Invalid RACE_COMMIT8 "${commit8}": expected 8 hex chars`);
    }
    this.baseUrl = apiUrl.replace(/\/+$/, '');
    this.apiKey = apiKey.trim();
    this.commit8 = (commit8 || '00000000').toLowerCase();
    this.seqPath = seqPath;
    this.seq = this.#loadSeq();
  }

  #loadSeq() {
    if (!this.seqPath || !existsSync(this.seqPath)) return 0;
    try {
      const data = JSON.parse(readFileSync(this.seqPath, 'utf8'));
      const n = Number(data?.seq ?? 0);
      return Number.isInteger(n) && n >= 0 ? n : 0;
    } catch {
      return 0;
    }
  }

  #saveSeq(n) {
    if (!this.seqPath) return;
    mkdirSync(dirname(this.seqPath), { recursive: true });
    writeFileSync(this.seqPath, `${JSON.stringify({ commit8: this.commit8, seq: n, updatedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8');
  }

  async request(path, init = {}, maxRetries = 3) {
    const url = `${this.baseUrl}${path}`;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const res = await fetch(url, {
          ...init,
          headers: {
            accept: 'application/json',
            authorization: `Bearer ${this.apiKey}`,
            ...(init.body ? { 'content-type': 'application/json' } : {}),
            ...(init.headers || {}),
          },
          signal: AbortSignal.timeout(30000),
        });
        const text = await res.text();
        if (res.status === 429 || res.status === 503 || res.status === 502) {
          if (attempt < maxRetries) {
            const retryAfterSec = Number(res.headers.get('retry-after') || 0);
            const waitMs = Math.max(retryAfterSec * 1000, 1500 * (2 ** attempt));
            await sleep(Math.min(waitMs, 15000));
            continue;
          }
        }
        if (!res.ok) {
          const err = new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
          err.status = res.status;
          err.body = text;
          throw err;
        }
        return JSON.parse(text);
      } catch (err) {
        if (attempt < maxRetries && !err.status) {
          await sleep(1500 * (2 ** attempt));
          continue;
        }
        throw err;
      }
    }
  }

  async getClock() {
    return this.request('/v1/clock');
  }

  async getAccount() {
    return this.request('/v1/account');
  }

  async getPositionsMap() {
    const doc = await this.request('/v1/positions');
    const out = new Map();
    for (const p of doc?.items ?? []) {
      const qty = Number(p.qty ?? 0);
      if (qty === 0) continue;
      out.set(String(p.symbol).toUpperCase(), {
        symbol: String(p.symbol).toUpperCase(),
        qty,
        avgPrice: Number(p.avg_entry_price ?? p.avg_cost ?? p.cost_basis ?? 0),
        markPrice: p.mark_price != null ? Number(p.mark_price) : null,
      });
    }
    return out;
  }

  /** Advance local sequence counter past any existing mf1.<commit8>.<n> orders on server. */
  async reconcileSequence() {
    const doc = await this.request('/v1/orders?status=all&limit=500');
    const prefix = `mf1.${this.commit8}.`;
    let maxSeen = this.seq;
    for (const o of doc?.items ?? []) {
      const cid = String(o.client_order_id || '');
      if (cid.startsWith(prefix)) {
        const n = Number(cid.slice(prefix.length));
        if (Number.isInteger(n) && n > maxSeen) maxSeen = n;
      }
    }
    if (maxSeen > this.seq) {
      this.seq = maxSeen;
      this.#saveSeq(this.seq);
    }
    return { seq: this.seq, totalOrders: (doc?.items ?? []).length };
  }

  nextClientOrderId() {
    if (!COMMIT8_RE.test(this.commit8) || this.commit8 === '00000000') {
      throw new Error('Refusing live order without valid 8-hex RACE_COMMIT8');
    }
    this.seq += 1;
    this.#saveSeq(this.seq);
    return `mf1.${this.commit8}.${this.seq}`;
  }

  async submitStockOrder({ symbol, side, notional = null, qty = null, type = 'market', reduceOnly = false }) {
    const clientOrderId = this.nextClientOrderId();
    const payload = {
      client_order_id: clientOrderId,
      symbol,
      asset_class: ASSET_CLASS,
      side,
      type,
      time_in_force: TIME_IN_FORCE,
    };
    if (reduceOnly) payload.position_effect = 'close';
    if (notional !== null) {
      payload.notional = Number(notional).toFixed(2);
    } else if (qty !== null) {
      const rounded = roundQtyDown(symbol, Number(qty));
      if (!(Number(rounded) > 0)) return { skipped: true, reason: 'qty_below_step' };
      payload.qty = rounded;
    } else {
      throw new Error('Order requires either notional or qty');
    }
    const accepted = await this.request('/v1/orders', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return {
      skipped: false,
      clientOrderId,
      order: accepted.order,
      receipt: accepted.receipt,
    };
  }
}
