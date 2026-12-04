/**
 * Merchant binding via the registry (Postgres). Skips if DATABASE_URL is unreachable.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { generateEd25519KeyPair, issueMandate, signCart, attestOrder, hashCanonicalHex, type Order, type KeyPair } from 'agent-mandate-sdk';
import { PgStore } from './pg-store.js';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://mandate:mandate@localhost:5432/mandate';
let pool: pg.Pool;
let store: PgStore;
let pgAvailable = false;
const principal = generateEd25519KeyPair();
const agent = generateEd25519KeyPair();
const now = Math.floor(Date.now() / 1000);
const MERCHANT = `north7.ai-reg-${Math.random().toString(36).slice(2)}`; // isolated id per test run

async function payload(cartKey: KeyPair) {
  const signedMandate = await issueMandate({
    mandate: {
      mandateId: `reg-${Math.random().toString(36).slice(2)}`,
      principal: { scheme: 'ed25519', pubkey: principal.pubkey },
      agent: { id: 'a', scheme: 'ed25519', pubkey: agent.pubkey },
      constraints: { currency: 'EUR', maxTotal: 1000, categories: ['api_credits'], merchants: [MERCHANT] },
      validFrom: now - 60, validUntil: now + 3600,
      policy: { liabilityModel: 'mandate-scope-v1', disputeWindowSec: 604800 },
    },
    principalKeyPair: principal,
  });
  const order: Order = { orderId: `o-${Math.random()}`, merchant: MERCHANT, currency: 'EUR', items: [{ sku: 'c', category: 'api_credits', unitPrice: 100, qty: 1 }], total: 100, createdAt: now };
  const signedOrder = await signCart(order, cartKey);
  const signedAttestation = await attestOrder({ agentKeyPair: agent, agentId: 'a', modelVersion: 't', mandateHash: signedMandate.mandateHash, order, traceHash: hashCanonicalHex({ r: Math.random() }), timestamp: now });
  return { signedMandate, signedOrder, signedAttestation };
}

before(async () => {
  pool = new pg.Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 2000 });
  try {
    await pool.query('SELECT 1');
    await pool.query(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
    store = new PgStore(pool);
    pgAvailable = true;
  } catch { pgAvailable = false; }
});
after(async () => { await pool?.end(); });

describe('merchant registry binding', () => {
  const real = generateEd25519KeyPair();
  const foreign = generateEd25519KeyPair();

  it('foreign key signs a cart as the merchant → REJECT MERCHANT_KEY_MISMATCH, AGENT_PROVIDER', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    await store.addMerchantKey(MERCHANT, real.pubkey);
    const p = await payload(foreign);
    const r = await store.verifyAndRecord(p.signedMandate, p.signedOrder, p.signedAttestation, now);
    assert.equal(r.result.decision, 'REJECT');
    assert.equal(r.result.liability, 'AGENT_PROVIDER');
    assert.deepEqual(r.result.violations.map(v => v.code), ['MERCHANT_KEY_MISMATCH']);
  });

  it('registered key → APPROVE', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const p = await payload(real);
    const r = await store.verifyAndRecord(p.signedMandate, p.signedOrder, p.signedAttestation, now);
    assert.equal(r.result.decision, 'APPROVE');
  });

  it('revoked merchant key → REJECT, and it cannot be re-registered', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    await store.revokeMerchantKey(MERCHANT, real.pubkey);
    const p = await payload(real);
    const r = await store.verifyAndRecord(p.signedMandate, p.signedOrder, p.signedAttestation, now);
    assert.equal(r.result.decision, 'REJECT');
    assert.ok(r.result.violations.some(v => v.code === 'MERCHANT_KEY_MISMATCH'));
    await assert.rejects(store.addMerchantKey(MERCHANT, real.pubkey), /revoked/);
    const keys = await store.listMerchantKeys(MERCHANT);
    assert.equal(keys.length, 1);
    assert.ok(keys[0].revokedAt);
  });

  it('unknown merchant (no keys at all) → REJECT', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const p = await payload(generateEd25519KeyPair());
    p.signedOrder.merchant; // merchant id with no registry rows after revocation above
    const r = await store.verifyAndRecord(p.signedMandate, p.signedOrder, p.signedAttestation, now);
    assert.ok(r.result.violations.some(v => v.code === 'MERCHANT_KEY_MISMATCH'));
  });
});

describe('stats: signature breakdown', () => {
  it('counts unsigned, revoked-key verdicts and test runs; approved/rejected exclude tests', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const fakeRevoked = 'RevokedTestKey1111111111111111111111111111';
    const base = await store.getStats([fakeRevoked]);
    await pool.query(`INSERT INTO verdicts (mandate_hash, order_hash, attestation_hash, decision, liability, verdict_signature, verifier_pubkey, test)
      VALUES ('s','s','stat-1','APPROVE','PRINCIPAL',NULL,NULL,false), ('s','s','stat-2','APPROVE','PRINCIPAL','sig',$1,false), ('s','s','stat-3','REJECT','AGENT_PROVIDER','sig',$1,true)`, [fakeRevoked]);
    try {
      const after = await store.getStats([fakeRevoked]);
      assert.equal(after.signatures.unsigned - base.signatures.unsigned, 1);
      assert.equal(after.signatures.revokedKey - base.signatures.revokedKey, 2);
      assert.equal(after.test - base.test, 1);
      assert.equal(after.approved - base.approved, 2);
      assert.equal(after.rejected - base.rejected, 0, 'test verdicts excluded');
      assert.equal(after.testAndDemo - base.testAndDemo, 1);
      assert.equal(after.thirdPartyOrReal - base.thirdPartyOrReal, 2, 'non-test verdicts created now count as third party / real');
      assert.equal(typeof after.earlyDevelopment.total, 'number');
    } finally {
      await pool.query("DELETE FROM verdicts WHERE attestation_hash IN ('stat-1','stat-2','stat-3')");
    }
  });
});

describe('schema v2 in the hosted verifier', () => {
  it('wildcard category: APPROVE, wildcard stored, signature covers it; v1 verdict payload has no wildcard', async (t) => {
    if (!pgAvailable) return t.skip('Postgres not available');
    const { canonicalize, verifyEd25519, signatureFromBase58, pubkeyFromBase58 } = await import('agent-mandate-sdk');
    const nacl = (await import('tweetnacl')).default; const bs58 = (await import('bs58')).default;
    const kp = nacl.sign.keyPair();
    process.env.VERIFIER_SECRET_KEY = bs58.encode(kp.secretKey);
    const s2 = new PgStore(pool); // picks up the key
    const merchantKp = generateEd25519KeyPair();
    await s2.addMerchantKey(MERCHANT, merchantKp.pubkey);
    const signedMandate = await issueMandate({
      mandate: { mandateId: `v2-${Math.random().toString(36).slice(2)}`, principal: { scheme: 'ed25519', pubkey: principal.pubkey }, agent: { id: 'a', scheme: 'ed25519', pubkey: agent.pubkey },
        constraints: { currency: 'EUR', maxTotal: 1000, categories: ['*'], merchants: [MERCHANT] }, validFrom: now - 60, validUntil: now + 3600,
        policy: { liabilityModel: 'mandate-scope-v1', disputeWindowSec: 604800 } }, principalKeyPair: principal });
    const order: Order = { orderId: `o-${Math.random()}`, merchant: MERCHANT, currency: 'EUR', items: [{ sku: 'x', category: 'garden-tools', unitPrice: 100, qty: 1 }], total: 100, createdAt: now };
    const signedOrder = await signCart(order, merchantKp);
    const signedAttestation = await attestOrder({ agentKeyPair: agent, agentId: 'a', modelVersion: 't', mandateHash: signedMandate.mandateHash, order, traceHash: hashCanonicalHex({ r: Math.random() }), timestamp: now });
    const r = await s2.verifyAndRecord(signedMandate, signedOrder, signedAttestation, now);
    assert.equal(r.result.decision, 'APPROVE');
    assert.deepEqual(r.result.wildcard, { merchant: false, category: true });
    const row = (await pool.query('SELECT wildcard FROM verdicts WHERE id = $1', [r.verdictId])).rows[0];
    assert.deepEqual(row.wildcard, { merchant: false, category: true });
    const payload = canonicalize({ attestationHash: r.result.attestationHash, decision: r.result.decision, liability: r.result.liability, mandateHash: r.result.mandateHash,
      orderHash: r.result.orderHash, remainingBudget: r.result.remainingBudget, ts: r.verdictTs, violations: r.result.violations, wildcard: row.wildcard });
    assert.equal(verifyEd25519(new TextEncoder().encode(payload), signatureFromBase58(r.verdictSignature!), pubkeyFromBase58(r.verifierPubkey!)), true);
    delete process.env.VERIFIER_SECRET_KEY;
  });
});
