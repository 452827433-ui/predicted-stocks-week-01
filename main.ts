// Sandbox entrypoint for predicted-stocks-week-01 (Node 22, stdlib only).
// Runs offline in a network-isolated container and copies /bot/PREDICTED.json -> /output/PREDICTED.json.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MAX_BIND_BYTES = 16_384;
const NONCE_RE = /^mf1:[a-z2-7]{40}$/;

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const srcPath = join(BOT_DIR, 'PREDICTED.json');
const dstPath = join(OUTPUT_DIR, 'PREDICTED.json');

const buf = readFileSync(srcPath);
if (buf.byteLength === 0 || buf.byteLength > MAX_BIND_BYTES) {
  throw new Error(`Invalid PREDICTED.json size: ${buf.byteLength} bytes`);
}
const parsed = JSON.parse(buf.toString('utf8'));
if (!parsed || typeof parsed !== 'object' || !parsed.order || !parsed.receipt) {
  throw new Error('Invalid PREDICTED.json: missing order or receipt');
}
if (!parsed.handle && !parsed.receipt.agent_id) {
  throw new Error('Invalid PREDICTED.json: missing handle and receipt.agent_id');
}
if (!NONCE_RE.test(String(parsed.order.client_order_id ?? ''))) {
  throw new Error('Invalid PREDICTED.json: client_order_id does not match bind nonce format');
}
if (typeof parsed.receipt.signature !== 'string' || parsed.receipt.signature.length === 0) {
  throw new Error('Invalid PREDICTED.json: missing receipt.signature');
}

mkdirSync(OUTPUT_DIR, { recursive: true });
writeFileSync(dstPath, buf);

