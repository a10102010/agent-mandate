/**
 * Stripe checkout behind the Fivefield verifier — CI tests with a FAKE Stripe client.
 * Real verifier (in-process, Postgres). Skips if Postgres is unreachable.
 * The real Stripe sandbox run is manual: apps/live-test/stripe-run.ts.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import Stripe from 'stripe';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { generateEd25519KeyPair } from 'agent-mandate-sdk';
import { assertTestKey, createTestStripe } from './stripe-guard.js';
import { createStripeShopApp, ensureStripeSchema, type StripeLike } from './stripe-app.js';
import { makeMandate, attest, checkoutHeaders, revocationBody } from './agent-helpers.js';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://mandate:mandate@localhost:5432/mandate';
const WHSEC = 'whsec_test_ci';
const MERCHANT_API_KEY = 'ci-merchant-key';
const ADMIN_API_KEY = 'ci-admin-key';
const realWebhooks = new Stripe('sk_test_ci_dummy').webhooks;

// ── Fake Stripe ──
class FakeStripe implements StripeLike {
  calls: Array<{ params: any; opts: any }> = [];
  byKey = new Map<string, any>();
  declinePm = new Set<string>(['pm_declined']);
  paymentIntents = {
    create: async (params: any, opts: any) => {
      this.calls.push({ params, opts });
      if (opts?.idempotencyKey && this.byKey.has(opts.idempotencyKey)) return this.byKey.get(opts.idempotencyKey);
      const pi = { id: `pi_fake_${Math.random().toString(36).slice(2)}`, object: 'payment_intent', livemode: false, amount: params.amount, currency: params.currency, metadata: params.metadata, status: 'succeeded' };
      if (this.declinePm.has(params.payment_method)) {
        const err: any = new Error('Your card was declined.');
        err.type = 'StripeCardError'; err.code = 'card_declined'; err.decline_code = 'generic_decline';
        err.payment_intent = { ...pi, status: 'requires_payment_method' };
        throw err;
      }
      if (opts?.idempotencyKey) this.byKey.set(opts.idempotencyKey, pi);
      return pi;
    },
  };
}

let pool: pg.Pool;
let pgAvailable = false;
let verifierServer: any, verifierUrl = '';
const servers: any[] = [];

const principal = generateEd25519KeyPair();
const agent = generateEd25519KeyPair();
const buyers = { default: { customer: 'cus_ok', paymentMethod: 'pm_ok' }, declined: { customer: 'cus_dec', paymentMethod: 'pm_declined' } };

function listen(app: any): Promise<string> {
  return new Promise(r => { const s = app.listen(0, '127.0.0.1', () => { servers.push(s); r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`); }); });
}

async function shop(opts: { mode?: any; failMode?: any; verifierUrl?: string; merchantId?: string; maxOrderAmount?: number } = {}) {
  const stripe = new FakeStripe();
  const merchantKey = generateEd25519KeyPair();
  const reg = await fetch(`${verifierUrl}/merchants`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN_API_KEY }, body: JSON.stringify({ merchantId: opts.merchantId ?? 'north7.ai', pubkey: merchantKey.pubkey }) });
  if (reg.status !== 200) throw new Error(`merchant registration failed ${reg.status}`);
  const app = createStripeShopApp({
    stripe, webhooks: realWebhooks as any, webhookSecret: WHSEC, pool,
    merchantId: opts.merchantId ?? 'north7.ai', merchantKey,
    verifierUrl: opts.verifierUrl ?? verifierUrl, merchantApiKey: MERCHANT_API_KEY, buyers,
    mode: opts.mode, failMode: opts.failMode, maxOrderAmount: opts.maxOrderAmount, verifierTimeoutMs: 1500, log: () => {},
  });
  return { stripe, url: await listen(app) };
}

async function order(url: string, items: Array<{ sku: string; qty: number }>) {
  const r = await fetch(`${url}/cart`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ orderId: `o-${Math.random().toString(36).slice(2)}`, items }) });
  return (await r.json() as any).signedOrder;
}

async function checkout(url: string, m: any, o: any, buyer = 'default', att?: any) {
  const a = att ?? await attest(m, o, agent);
  const r = await fetch(`${url}/checkout/agent`, { method: 'POST', headers: checkoutHeaders(m, a), body: JSON.stringify({ order: o, buyer }) });
  return { status: r.status, body: await r.json() as any, att: a };
}

const mid = () => `ci-${Math.random().toString(36).slice(2)}`;

async function ledger(mandateId: string) {
  const r = await fetch(`${verifierUrl}/mandates/${mandateId}/ledger`, { headers: { 'x-merchant-key': MERCHANT_API_KEY } });
  return r.json() as any;
}

async function webhook(url: string, event: any, secret = WHSEC) {
  const payload = JSON.stringify(event);
  const header = realWebhooks.generateTestHeaderString({ payload, secret });
  const r = await fetch(`${url}/stripe/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': header }, body: payload });
  return { status: r.status, body: await r.json() as any };
}

before(async () => {
  pool = new pg.Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 2000 });
  try {
    await pool.query('SELECT 1');
    pgAvailable = true;
  } catch { return; }
  await pool.query(readFileSync(new URL('../../../services/verifier/src/schema.sql', import.meta.url), 'utf8'));
  await ensureStripeSchema(pool, readFileSync(new URL('./stripe-schema.sql', import.meta.url), 'utf8'));
  process.env.DATABASE_URL = DATABASE_URL;
  process.env.MERCHANT_API_KEY = MERCHANT_API_KEY;
  process.env.ADMIN_API_KEY = ADMIN_API_KEY;
  delete process.env.VERIFIER_DEV_INMEMORY;
  process.env.VERIFIER_SECRET_KEY = bs58.encode(nacl.sign.keyPair().secretKey);
  const v = await import('../../../services/verifier/src/server.js');
  verifierUrl = await listen(v.app);
  verifierServer = servers[servers.length - 1];
});

after(async () => {
  for (const s of servers) s.close();
  await pool?.end();
  setTimeout(() => process.exit(0), 200).unref();
});

describe('stripe guard', () => {
  it('rejects live and missing keys, accepts test keys', () => {
    assert.throws(() => assertTestKey('sk_live_abc'), /live/);
    assert.throws(() => assertTestKey('rk_live_abc'), /live/);
    assert.throws(() => assertTestKey(undefined), /missing/);
    assert.throws(() => assertTestKey('pk_test_abc'), /sk_test_/);
    assert.throws(() => createTestStripe('sk_live_abc'), /live/);
    assert.equal(assertTestKey('sk_test_abc'), 'sk_test_abc');
  });
  it('FAIL_MODE=open is refused outside shadow mode', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    await assert.rejects(shop({ failMode: 'open' }), /only allowed in shadow/);
  });
});

describe('enforce mode (fake Stripe)', () => {
  it('A: in scope → APPROVE, one PaymentIntent with idempotencyKey = attestationHash and metadata', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const s = await shop();
    const id = mid();
    const m = await makeMandate({ mandateId: id, principal, agent });
    const o = await order(s.url, [{ sku: 'credits-100', qty: 3 }]);
    const r = await checkout(s.url, m, o);
    assert.equal(r.status, 200);
    assert.equal(r.body.decision, 'APPROVE');
    assert.equal(r.body.remainingBudget, 700);
    assert.equal(s.stripe.calls.length, 1);
    const c = s.stripe.calls[0];
    assert.equal(c.opts.idempotencyKey, r.att.attestationHash);
    assert.equal(c.params.amount, 300);
    assert.equal(c.params.currency, 'eur');
    assert.equal(c.params.off_session, true);
    assert.equal(c.params.confirm, true);
    assert.deepEqual(c.params.automatic_payment_methods, { enabled: true, allow_redirects: 'never' });
    for (const k of ['mandateHash', 'attestationHash', 'verdictId', 'verifierPubkey', 'liabilityModel']) assert.ok(c.params.metadata[k], `metadata.${k}`);
    assert.equal(c.params.metadata.verdictId, String(r.body.verdictId));
    assert.ok(r.body.verdictSignature && r.body.verdictTs);
  });

  it('B/C/D: over limit, wrong category, wrong merchant → 402, no Stripe call', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const s = await shop();
    const other = await shop({ merchantId: 'gadgets.example' });
    const m = await makeMandate({ mandateId: mid(), principal, agent });
    const b = await checkout(s.url, m, await order(s.url, [{ sku: 'credits-100', qty: 8 }]));
    const c = await checkout(s.url, m, await order(s.url, [{ sku: 'usb-key', qty: 1 }]));
    const d = await checkout(other.url, m, await order(other.url, [{ sku: 'credits-100', qty: 1 }]));
    assert.equal(b.status, 402); assert.ok(b.body.violations.some((v: any) => v.code === 'ORDER_LIMIT_EXCEEDED'));
    assert.equal(c.status, 402); assert.ok(c.body.violations.some((v: any) => v.code === 'CATEGORY_NOT_ALLOWED'));
    assert.equal(d.status, 402); assert.ok(d.body.violations.some((v: any) => v.code === 'MERCHANT_NOT_ALLOWED'));
    for (const r of [b, c, d]) { assert.equal(r.body.decision, 'REJECT'); assert.ok(r.body.verdictId && r.body.verdictSignature && r.body.liability); }
    assert.equal(s.stripe.calls.length + other.stripe.calls.length, 0);
  });

  it('E: replay of the same attestation → ATTESTATION_REPLAYED, still exactly one Stripe call', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const s = await shop();
    const m = await makeMandate({ mandateId: mid(), principal, agent });
    const o = await order(s.url, [{ sku: 'credits-100', qty: 3 }]);
    const a = await checkout(s.url, m, o);
    const e = await checkout(s.url, m, o, 'default', a.att);
    assert.equal(e.status, 402);
    assert.ok(e.body.violations.some((v: any) => v.code === 'ATTESTATION_REPLAYED'));
    assert.equal(s.stripe.calls.length, 1);
  });

  it('F: 5 parallel orders à 300 at budget 700 → exactly 2 APPROVE, 2 PaymentIntents', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const s = await shop();
    const m = await makeMandate({ mandateId: mid(), principal, agent });
    const orders = await Promise.all([1, 2, 3, 4, 5].map(() => order(s.url, [{ sku: 'credits-100', qty: 3 }])));
    // pre-spend 300 so 700 remain
    await checkout(s.url, m, await order(s.url, [{ sku: 'credits-100', qty: 3 }]));
    const rs = await Promise.all(orders.map(o => checkout(s.url, m, o)));
    assert.equal(rs.filter(r => r.body.decision === 'APPROVE').length, 2);
    assert.equal(rs.filter(r => r.body.violations?.some((v: any) => v.code === 'BUDGET_EXCEEDED')).length, 3);
    assert.equal(s.stripe.calls.length, 3); // 1 pre-spend + 2
  });

  it('G/H: revoked and expired mandates → REJECT, no Stripe call', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const s = await shop();
    const m = await makeMandate({ mandateId: mid(), principal, agent });
    await checkout(s.url, m, await order(s.url, [{ sku: 'credits-100', qty: 1 }]));
    const rv = await fetch(`${verifierUrl}/mandates/${m.mandate.mandateId}/revoke`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(revocationBody(m, principal)) });
    assert.equal(rv.status, 200);
    const g = await checkout(s.url, m, await order(s.url, [{ sku: 'credits-100', qty: 1 }]));
    assert.ok(g.body.violations.some((v: any) => v.code === 'MANDATE_REVOKED'));
    const now = Math.floor(Date.now() / 1000);
    const exp = await makeMandate({ mandateId: mid(), principal, agent, validFrom: now - 7200, validUntil: now - 3600 });
    const h = await checkout(s.url, exp, await order(s.url, [{ sku: 'credits-100', qty: 1 }]));
    assert.ok(h.body.violations.some((v: any) => v.code === 'MANDATE_EXPIRED'));
    assert.equal(s.stripe.calls.length, 1);
  });

  it('I: card declined → reservation booked back as its own ledger entry, budget unchanged', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const s = await shop();
    const m = await makeMandate({ mandateId: mid(), principal, agent });
    const r = await checkout(s.url, m, await order(s.url, [{ sku: 'credits-100', qty: 3 }]), 'declined');
    assert.equal(r.status, 402);
    assert.equal(r.body.decision, 'APPROVE');
    assert.equal(r.body.payment.status, 'failed');
    const l = await ledger(m.mandate.mandateId);
    assert.equal(l.spent, 0);
    assert.deepEqual(l.entries.map((e: any) => e.kind), ['RESERVE', 'RELEASE_PAYMENT_FAILED']);
    assert.equal(l.entriesSum, l.spent);
    // The later payment_failed webhook must not book back a second time.
    const w = await webhook(s.url, { id: `evt_${mid()}`, type: 'payment_intent.payment_failed', livemode: false, created: 1, data: { object: { id: r.body.payment.paymentIntentId, amount: 300, metadata: { verdictId: String(r.body.verdictId) } } } });
    assert.equal(w.status, 200);
    assert.equal(w.body.verdictId, r.body.verdictId);
    assert.equal((await ledger(m.mandate.mandateId)).entries.length, 2);
  });

  it('L: verifier unreachable, fail-closed → 503, no Stripe call', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const s = await shop({ verifierUrl: 'http://127.0.0.1:1' });
    const m = await makeMandate({ mandateId: mid(), principal, agent });
    const r = await checkout(s.url, m, await order(s.url, [{ sku: 'credits-100', qty: 1 }]));
    assert.equal(r.status, 503);
    assert.equal(r.body.error, 'VERIFIER_UNAVAILABLE');
    assert.equal(s.stripe.calls.length, 0);
  });

  it('rejects carts not signed by this merchant before calling the verifier', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const s = await shop();
    const other = await shop();
    const m = await makeMandate({ mandateId: mid(), principal, agent });
    const r = await checkout(s.url, m, await order(other.url, [{ sku: 'credits-100', qty: 1 }]));
    assert.equal(r.status, 400);
    assert.equal(s.stripe.calls.length, 0);
  });
});

describe('webhooks', () => {
  it('J: charge.refunded is mapped to the verdict, books RELEASE_REFUND once (duplicate delivery ignored)', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const s = await shop();
    const m = await makeMandate({ mandateId: mid(), principal, agent });
    const a = await checkout(s.url, m, await order(s.url, [{ sku: 'credits-100', qty: 3 }]));
    const piId = a.body.payment.paymentIntentId;
    const evt = { id: `evt_${mid()}`, type: 'charge.refunded', livemode: false, created: 1, data: { object: { id: `ch_${mid()}`, payment_intent: piId, amount_refunded: 300, metadata: {} } } };
    const w1 = await webhook(s.url, evt);
    assert.equal(w1.status, 200);
    assert.equal(w1.body.verdictId, a.body.verdictId);
    assert.equal(w1.body.ledgerAction, 'RELEASE_REFUND');
    const w2 = await webhook(s.url, evt);
    assert.equal(w2.body.duplicate, true);
    const l = await ledger(m.mandate.mandateId);
    assert.equal(l.spent, 0);
    assert.deepEqual(l.entries.map((e: any) => e.kind), ['RESERVE', 'RELEASE_REFUND']);
    const row = await pool.query('SELECT verdict_id FROM stripe_events WHERE event_id = $1', [evt.id]);
    assert.equal(row.rows[0].verdict_id, a.body.verdictId);
  });

  it('K: charge.dispute.created is stored with the verdict, no ledger change', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const s = await shop();
    const m = await makeMandate({ mandateId: mid(), principal, agent });
    const a = await checkout(s.url, m, await order(s.url, [{ sku: 'credits-100', qty: 2 }]));
    const w = await webhook(s.url, { id: `evt_${mid()}`, type: 'charge.dispute.created', livemode: false, created: 1, data: { object: { id: `dp_${mid()}`, payment_intent: a.body.payment.paymentIntentId, amount: 200 } } });
    assert.equal(w.body.verdictId, a.body.verdictId);
    assert.equal(w.body.ledgerAction, 'none');
    assert.equal((await ledger(m.mandate.mandateId)).spent, 200);
  });

  it('rejects bad signatures and livemode events', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const s = await shop();
    const bad = await webhook(s.url, { id: 'evt_x', type: 'charge.refunded', livemode: false, data: { object: {} } }, 'whsec_wrong');
    assert.equal(bad.status, 400);
    const live = await webhook(s.url, { id: 'evt_y', type: 'charge.refunded', livemode: true, data: { object: {} } });
    assert.equal(live.status, 400);
  });
});

describe('shadow / fail-open / off', () => {
  it('M: shadow mode charges out-of-scope orders and reports the verdict', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const s = await shop({ mode: 'shadow' });
    const m = await makeMandate({ mandateId: mid(), principal, agent });
    const r = await checkout(s.url, m, await order(s.url, [{ sku: 'usb-key', qty: 1 }]));
    assert.equal(r.status, 200);
    assert.equal(r.body.decision, 'REJECT');
    assert.equal(s.stripe.calls[0].params.metadata.verdict, 'REJECT');
    assert.equal(s.stripe.calls[0].params.metadata.mode, 'shadow');
  });

  it('L-open: shadow + FAIL_MODE=open → PaymentIntent with metadata.verdict = unavailable', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const s = await shop({ mode: 'shadow', failMode: 'open', verifierUrl: 'http://127.0.0.1:1' });
    const m = await makeMandate({ mandateId: mid(), principal, agent });
    const r = await checkout(s.url, m, await order(s.url, [{ sku: 'credits-100', qty: 1 }]));
    assert.equal(r.status, 200);
    assert.equal(s.stripe.calls[0].params.metadata.verdict, 'unavailable');
    assert.equal(s.stripe.calls[0].params.metadata.verdictId, undefined);
  });

  it('off (baseline): only the static shop limit applies', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const s = await shop({ mode: 'off', maxOrderAmount: 500 });
    const m = await makeMandate({ mandateId: mid(), principal, agent });
    const over = await checkout(s.url, m, await order(s.url, [{ sku: 'credits-100', qty: 8 }]));
    const hw = await checkout(s.url, m, await order(s.url, [{ sku: 'usb-key', qty: 1 }]));
    assert.equal(over.status, 402);
    assert.equal(hw.status, 200, 'category is invisible to the shop limit');
    assert.equal(s.stripe.calls.length, 1);
  });

  it('ledger invariant: spent equals the sum of entries for every mandate touched', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const r = await pool.query(`SELECT l.mandate_id FROM ledger l
      LEFT JOIN (SELECT mandate_id, SUM(amount) s FROM ledger_entries GROUP BY mandate_id) e USING (mandate_id)
      WHERE l.mandate_id LIKE 'ci-%' AND l.spent <> COALESCE(e.s, 0)`);
    assert.equal(r.rowCount, 0, `mismatch: ${r.rows.map(x => x.mandate_id).join(',')}`);
  });
});
void verifierServer;
