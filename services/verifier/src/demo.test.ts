/**
 * Live-demo policy on POST /verify (Postgres). Skips if DATABASE_URL is unreachable.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { generateEd25519KeyPair, issueMandate, signCart, attestOrder, hashCanonicalHex, type Order } from 'agent-mandate-sdk';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://mandate:mandate@localhost:5432/mandate';
let pool: pg.Pool, url = '', server: any, pgAvailable = false;
const principal = generateEd25519KeyPair(), agent = generateEd25519KeyPair();
const demoKey = generateEd25519KeyPair(), otherKey = generateEd25519KeyPair();
const now = () => Math.floor(Date.now() / 1000);

async function mandate(o: { validSec?: number; merchants?: string[]; maxTotal?: number } = {}) {
  const t = now();
  return issueMandate({ principalKeyPair: principal, mandate: {
    mandateId: `demo-t-${Math.random().toString(36).slice(2)}`, principal: { scheme: 'ed25519', pubkey: principal.pubkey },
    agent: { id: 'a', scheme: 'ed25519', pubkey: agent.pubkey },
    constraints: { currency: 'EUR', maxTotal: o.maxTotal ?? 5000, categories: ['api_credits'], merchants: o.merchants ?? ['demo.fivefield'] },
    validFrom: t - 5, validUntil: t - 5 + (o.validSec ?? 300), policy: { liabilityModel: 'mandate-scope-v1', disputeWindowSec: 0 } } });
}
async function verify(m: any, merchant = 'demo.fivefield', amount = 1500, ip = '203.0.113.7') {
  const order: Order = { orderId: `o-${Math.random()}`, merchant, currency: 'EUR', items: [{ sku: 'credits', category: 'api_credits', unitPrice: amount, qty: 1 }], total: amount, createdAt: now() };
  const signedOrder = await signCart(order, merchant === 'demo.fivefield' ? demoKey : otherKey);
  const signedAttestation = await attestOrder({ agentKeyPair: agent, agentId: 'a', modelVersion: 't', mandateHash: m.mandateHash, order, traceHash: hashCanonicalHex({ r: Math.random() }), timestamp: now() });
  const r = await fetch(`${url}/verify`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': ip }, body: JSON.stringify({ signedMandate: m, signedOrder, signedAttestation }) });
  return { status: r.status, body: await r.json() as any };
}

before(async () => {
  pool = new pg.Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 2000 });
  try { await pool.query('SELECT 1'); await pool.query(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8')); pgAvailable = true; } catch { return; }
  process.env.DATABASE_URL = DATABASE_URL;
  process.env.DEMO_RATE_PER_MINUTE = '5';
  process.env.VERIFIER_SECRET_KEY = bs58.encode(nacl.sign.keyPair().secretKey);
  delete process.env.VERIFIER_DEV_INMEMORY;
  const { PgStore } = await import('./pg-store.js');
  const st = new PgStore(pool);
  await st.addMerchantKey('demo.fivefield', demoKey.pubkey);
  await st.addMerchantKey('demo-other.fivefield', otherKey.pubkey);
  const { app } = await import('./server.js');
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => { url = `http://127.0.0.1:${server.address().port}`; r(); }); });
});
after(async () => { server?.close(); await pool?.end(); });

describe('live demo policy', () => {
  it('in-scope demo order → APPROVE, verdict stored with test = true', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const r = await verify(await mandate(), 'demo.fivefield', 1500, '203.0.113.1');
    assert.equal(r.status, 200);
    assert.equal(r.body.decision, 'APPROVE');
    assert.equal(r.body.test, true);
    const row = (await pool.query('SELECT test FROM verdicts WHERE id = $1', [r.body.verdictId])).rows[0];
    assert.equal(row.test, true);
  });
  it('wrong merchant (demo-other) → REJECT MERCHANT_NOT_ALLOWED, stored as test', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const r = await verify(await mandate(), 'demo-other.fivefield', 1500, '203.0.113.2');
    assert.equal(r.status, 402);
    assert.ok(r.body.violations.some((v: any) => v.code === 'MERCHANT_NOT_ALLOWED'));
    assert.equal((await pool.query('SELECT test FROM verdicts WHERE id = $1', [r.body.verdictId])).rows[0].test, true);
  });
  it('demo mandate valid > 10 minutes → 400 DEMO_POLICY, no verdict', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const before = Number((await pool.query('SELECT COUNT(*) c FROM verdicts')).rows[0].c);
    const r = await verify(await mandate({ validSec: 3600 }), 'demo.fivefield', 1500, '203.0.113.3');
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'DEMO_POLICY');
    assert.equal(Number((await pool.query('SELECT COUNT(*) c FROM verdicts')).rows[0].c), before);
  });
  it('demo mandate not restricted to demo.fivefield → 400', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const r = await verify(await mandate({ merchants: ['demo.fivefield', 'north7.ai'] }), 'demo.fivefield', 1500, '203.0.113.4');
    assert.equal(r.status, 400);
    const r2 = await verify(await mandate({ merchants: ['*'] }), 'demo.fivefield', 1500, '203.0.113.4');
    assert.equal(r2.status, 400);
  });
  it('per-IP demo rate limit → 429', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const m = await mandate({ maxTotal: 100000 });
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) statuses.push((await verify(m, 'demo.fivefield', 100, '203.0.113.99')).status);
    assert.deepEqual(statuses.slice(0, 5), [200, 200, 200, 200, 200]);
    assert.ok(statuses.slice(5).every((s) => s === 429));
  });
});
