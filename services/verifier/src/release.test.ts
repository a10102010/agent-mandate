/**
 * Ledger release tests (append-only ledger_entries) — require a running Postgres.
 * Skip gracefully if DATABASE_URL is not reachable.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import {
  generateEd25519KeyPair, issueMandate, signCart, attestOrder, hashCanonicalHex, type Order,
} from 'agent-mandate-sdk';
import { PgStore } from './pg-store.js';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://mandate:mandate@localhost:5432/mandate';
let pool: pg.Pool;
let store: PgStore;
let pgAvailable = false;

const principalKp = generateEd25519KeyPair();
const agentKp = generateEd25519KeyPair();
const merchantKp = generateEd25519KeyPair();
const now = Math.floor(Date.now() / 1000);

async function payload(mandateId: string, total: number, maxTotal = 1000) {
  const signedMandate = await issueMandate({
    mandate: {
      mandateId,
      principal: { scheme: 'ed25519', pubkey: principalKp.pubkey },
      agent: { id: 'rel-agent', scheme: 'ed25519', pubkey: agentKp.pubkey },
      constraints: { currency: 'EUR', maxTotal, maxPerOrder: 500, categories: ['api_credits'], merchants: ['north7.ai'] },
      validFrom: now - 60, validUntil: now + 86400,
      policy: { liabilityModel: 'mandate-scope-v1', disputeWindowSec: 604800 },
    },
    principalKeyPair: principalKp,
  });
  const order: Order = {
    orderId: `ord-${Math.random().toString(36).slice(2)}`, merchant: 'north7.ai', currency: 'EUR',
    items: [{ sku: 'credits-100', category: 'api_credits', unitPrice: 100, qty: total / 100 }], total, createdAt: now,
  };
  const signedOrder = await signCart(order, merchantKp);
  const signedAttestation = await attestOrder({
    agentKeyPair: agentKp, agentId: 'rel-agent', modelVersion: 'test-v1', mandateHash: signedMandate.mandateHash,
    order, traceHash: hashCanonicalHex({ r: Math.random() }), timestamp: now,
  });
  return { signedMandate, signedOrder, signedAttestation };
}

before(async () => {
  pool = new pg.Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 2000 });
  try {
    await pool.query('SELECT 1');
    await pool.query(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
    pgAvailable = true;
    store = new PgStore(pool);
    await store.addMerchantKey('north7.ai', merchantKp.pubkey);
  } catch {
    pgAvailable = false;
  }
});

after(async () => { await pool?.end(); });

describe('ledger release (append-only)', () => {
  it('APPROVE writes a RESERVE entry; spent equals sum of entries', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const id = `rel-${Math.random().toString(36).slice(2)}`;
    const p = await payload(id, 300);
    const r = await store.verifyAndRecord(p.signedMandate, p.signedOrder, p.signedAttestation, now);
    assert.equal(r.result.decision, 'APPROVE');
    assert.ok(r.verdictTs, 'verdictTs returned');
    const l = (await store.getLedger(id))!;
    assert.equal(l.spent, 300);
    assert.equal(l.entries.length, 1);
    assert.equal(l.entries[0].kind, 'RESERVE');
    assert.equal(l.entriesSum, l.spent);
  });

  it('RELEASE_PAYMENT_FAILED restores budget, is idempotent, never over-releases', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const id = `rel-${Math.random().toString(36).slice(2)}`;
    const p = await payload(id, 300);
    const r = await store.verifyAndRecord(p.signedMandate, p.signedOrder, p.signedAttestation, now);
    const a = await store.releaseReservation(r.verdictId, 'RELEASE_PAYMENT_FAILED', 'pi_x');
    assert.equal(a.released, 300);
    assert.equal(a.spent, 0);
    const b = await store.releaseReservation(r.verdictId, 'RELEASE_PAYMENT_FAILED', 'pi_x');
    assert.equal(b.idempotent, true);
    assert.equal(b.released, 0);
    const c = await store.releaseReservation(r.verdictId, 'RELEASE_REFUND', 'ch_x');
    assert.equal(c.released, 0, 'nothing left to release');
    const l = (await store.getLedger(id))!;
    assert.equal(l.spent, 0);
    assert.equal(l.entriesSum, 0);
    assert.deepEqual(l.entries.map(e => e.kind), ['RESERVE', 'RELEASE_PAYMENT_FAILED']);
  });

  it('partial refunds are separate entries capped at the reservation', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const id = `rel-${Math.random().toString(36).slice(2)}`;
    const p = await payload(id, 400);
    const r = await store.verifyAndRecord(p.signedMandate, p.signedOrder, p.signedAttestation, now);
    assert.equal((await store.releaseReservation(r.verdictId, 'RELEASE_REFUND', 're_1', 100)).released, 100);
    assert.equal((await store.releaseReservation(r.verdictId, 'RELEASE_REFUND', 're_2', 999)).released, 300);
    const l = (await store.getLedger(id))!;
    assert.equal(l.spent, 0);
    assert.equal(l.entries.length, 3);
  });

  it('release of a REJECT verdict fails (no reservation)', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const id = `rel-${Math.random().toString(36).slice(2)}`;
    const p = await payload(id, 800); // over maxPerOrder 500
    const r = await store.verifyAndRecord(p.signedMandate, p.signedOrder, p.signedAttestation, now);
    assert.equal(r.result.decision, 'REJECT');
    await assert.rejects(store.releaseReservation(r.verdictId, 'RELEASE_REFUND', 'x'), /No reservation/);
  });
});
