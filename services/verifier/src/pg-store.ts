import type { Pool, PoolClient } from 'pg';
import {
  verifyOrder,
  canonicalize,
  signEd25519,
  signatureToBase58,
  pubkeyFromBase58,
  verifyEd25519,
  signatureFromBase58,
  type SignedMandate,
  type SignedOrder,
  type SignedAttestation,
  type VerifyResult,
  type VerifierState,
} from 'agent-mandate-sdk';
import { PreloadedNonceRegistry } from './pg-nonce.js';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

export interface VerifyAndRecordResult {
  verdictId: number;
  result: VerifyResult;
  verdictSignature?: string;
  verifierPubkey?: string;
  /** ISO timestamp that is part of the signed verdict payload */
  verdictTs?: string;
  /** Phase timings in ms (not signed): connect, lockRead (BEGIN + ledger upsert + SELECT FOR UPDATE incl. lock wait),
   *  read (nonce + merchant keys), verify (verifyOrder: all signature checks), sign (verdict signature), write (inserts/updates + COMMIT) */
  timings?: { connect: number; lockRead: number; read: number; verify: number; sign: number; write: number; total: number };
}

export type ReleaseKind = 'RELEASE_PAYMENT_FAILED' | 'RELEASE_REFUND';

export interface ReleaseResult {
  verdictId: number;
  mandateId: string;
  kind: ReleaseKind;
  released: number;      // amount released by this call (0 if idempotent repeat or nothing left)
  idempotent: boolean;   // true if this (verdict, kind, ref) was already booked
  spent: number;         // ledger.spent after the call
}

function loadVerifierKeyPair(): { secretKey: Uint8Array; pubkey: string } | null {
  const envKey = process.env.VERIFIER_SECRET_KEY;
  if (!envKey) return null;
  const secretKey = bs58.decode(envKey);
  const kp = nacl.sign.keyPair.fromSecretKey(secretKey);
  return { secretKey: kp.secretKey, pubkey: bs58.encode(kp.publicKey) };
}

function signVerdict(result: VerifyResult, ts: string, verifierKp: { secretKey: Uint8Array; pubkey: string }): string {
  const payload = canonicalize({
    attestationHash: result.attestationHash,
    decision: result.decision,
    liability: result.liability,
    mandateHash: result.mandateHash,
    orderHash: result.orderHash,
    remainingBudget: result.remainingBudget,
    ts,
    violations: result.violations,
    // v2 only; undefined for v1 → omitted by canonicalize, so v1 verdict bytes are unchanged
    wildcard: result.wildcard,
  });
  const message = new TextEncoder().encode(payload);
  const sig = signEd25519(message, verifierKp.secretKey);
  return signatureToBase58(sig);
}

const INSERT_VERDICT = `INSERT INTO verdicts (mandate_hash, order_hash, attestation_hash, trace_hash, decision, liability, violations, remaining_budget, agent_pubkey, verdict_signature, verifier_pubkey, verdict_ts, wildcard, test)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`;

export class PgStore {
  pool: Pool;
  private verifierKp = loadVerifierKeyPair();

  /** Sign and insert a verdict row. Works with a transaction client or the pool. */
  private async insertVerdict(
    q: Pick<PoolClient, 'query'>,
    result: VerifyResult,
    traceHash: string,
    agentPubkey: string,
    test = false,
  ): Promise<{ verdictId: number; verdictSignature?: string; verdictTs: string; signMs: number }> {
    const ts = new Date().toISOString();
    const t0 = performance.now();
    const verdictSig = this.verifierKp ? signVerdict(result, ts, this.verifierKp) : null;
    const signMs = performance.now() - t0;
    const res = await q.query(INSERT_VERDICT, [
      result.mandateHash, result.orderHash, result.attestationHash, traceHash, result.decision, result.liability,
      JSON.stringify(result.violations), result.remainingBudget, agentPubkey, verdictSig, this.verifierKp?.pubkey ?? null, ts,
      result.wildcard ? JSON.stringify(result.wildcard) : null, test,
    ]);
    return { verdictId: res.rows[0].id, verdictSignature: verdictSig ?? undefined, verdictTs: ts, signMs };
  }

  constructor(pool: Pool) {
    this.pool = pool;
  }

  getVerifierPubkey(): string | null {
    return this.verifierKp?.pubkey ?? null;
  }

  async verifyAndRecord(
    signedMandate: SignedMandate,
    signedOrder: SignedOrder,
    signedAttestation: SignedAttestation,
    now: number,
    /** test: mark the verdict as a test/demo verdict (excluded from public counts) */
    opts: { test?: boolean } = {},
  ): Promise<VerifyAndRecordResult> {
    const test = opts.test === true;
    const mandateId = signedMandate.mandate.mandateId;
    const attestationHash = signedAttestation.attestationHash;
    const agentPubkey = signedAttestation.attestation.agentPubkey;
    const traceHash = signedAttestation.attestation.traceHash;
    const principalPubkey = signedMandate.mandate.principal.pubkey;

    const tStart = performance.now();
    const client: PoolClient = await this.pool.connect();
    const tConnected = performance.now();
    try {
      await client.query('BEGIN');
      await client.query(
        'INSERT INTO ledger (mandate_id, principal_pubkey) VALUES ($1, $2) ON CONFLICT (mandate_id) DO UPDATE SET principal_pubkey = COALESCE(ledger.principal_pubkey, $2)',
        [mandateId, principalPubkey],
      );
      const ledgerRes = await client.query('SELECT spent, orders, revoked_at FROM ledger WHERE mandate_id = $1 FOR UPDATE', [mandateId]);
      const tLocked = performance.now();

      // Check revocation
      if (ledgerRes.rows[0].revoked_at) {
        const revokeResult: VerifyResult = {
          decision: 'REJECT', liability: 'AGENT_PROVIDER',
          violations: [{ code: 'MANDATE_REVOKED', detail: `Mandate revoked at ${ledgerRes.rows[0].revoked_at.toISOString()}` }],
          mandateHash: signedMandate.mandateHash, orderHash: '', attestationHash, remainingBudget: 0,
        };
        const v = await this.insertVerdict(client, revokeResult, traceHash, agentPubkey, test);
        await client.query('COMMIT');
        return { ...v, result: revokeResult, verifierPubkey: this.verifierKp?.pubkey };
      }

      const state: VerifierState = { spent: Number(ledgerRes.rows[0].spent), orders: ledgerRes.rows[0].orders };
      const nonceRes = await client.query('SELECT 1 FROM nonces WHERE attestation_hash = $1', [attestationHash]);
      const nonceRegistry = new PreloadedNonceRegistry();
      if (nonceRes.rowCount! > 0) nonceRegistry.load([attestationHash]);

      const merchantKeys = await this.activeMerchantKeys(client, signedOrder.merchant);
      const tRead = performance.now();
      const result = verifyOrder({ signedMandate, order: signedOrder, signedAttestation, state, nonceRegistry, now, merchantKeys });
      const tVerified = performance.now();

      const v = await this.insertVerdict(client, result, traceHash, agentPubkey, test);

      if (result.decision === 'APPROVE') {
        await client.query('UPDATE ledger SET spent = spent + $2, orders = orders + 1 WHERE mandate_id = $1', [mandateId, signedOrder.total]);
        await client.query(
          "INSERT INTO ledger_entries (mandate_id, verdict_id, kind, amount, ref) VALUES ($1, $2, 'RESERVE', $3, '')",
          [mandateId, v.verdictId, signedOrder.total],
        );
        await client.query('INSERT INTO nonces (attestation_hash, mandate_id) VALUES ($1, $2)', [attestationHash, mandateId]);
      }

      await client.query('COMMIT');
      const tEnd = performance.now();
      const r1 = (x: number) => Math.round(x * 100) / 100;
      const timings = {
        connect: r1(tConnected - tStart), lockRead: r1(tLocked - tConnected), read: r1(tRead - tLocked), verify: r1(tVerified - tRead),
        sign: r1(v.signMs), write: r1(tEnd - tVerified - v.signMs), total: r1(tEnd - tStart),
      };
      const { signMs, ...vv } = v; void signMs;
      return { ...vv, result, verifierPubkey: this.verifierKp?.pubkey, timings };
    } catch (err) {
      await client.query('ROLLBACK');
      const pgErr = err as { code?: string; constraint?: string };
      if (pgErr.code === '23505' && pgErr.constraint === 'nonces_pkey') {
        const replayResult: VerifyResult = {
          decision: 'REJECT', liability: 'AGENT_PROVIDER',
          violations: [{ code: 'ATTESTATION_REPLAYED', detail: 'Concurrent replay detected by nonce constraint' }],
          mandateHash: signedMandate.mandateHash, orderHash: '', attestationHash, remainingBudget: 0,
        };
        const v = await this.insertVerdict(this.pool, replayResult, traceHash, agentPubkey, test);
        return { ...v, result: replayResult, verifierPubkey: this.verifierKp?.pubkey };
      }
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Release (part of) a reservation after the PSP did not collect the money:
   * RELEASE_PAYMENT_FAILED (decline) or RELEASE_REFUND (refund). Append-only:
   * writes a negative ledger_entries row and lowers ledger.spent in the same
   * transaction. Idempotent per (verdictId, kind, ref). The total released for a
   * verdict never exceeds its RESERVE amount.
   */
  async releaseReservation(verdictId: number, kind: ReleaseKind, ref: string, amount?: number): Promise<ReleaseResult> {
    if (kind !== 'RELEASE_PAYMENT_FAILED' && kind !== 'RELEASE_REFUND') throw new Error('Invalid kind');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const resv = await client.query(
        "SELECT mandate_id, amount FROM ledger_entries WHERE verdict_id = $1 AND kind = 'RESERVE'", [verdictId]);
      if (resv.rowCount === 0) throw new Error('No reservation for verdict');
      const mandateId: string = resv.rows[0].mandate_id;
      const reserved = Number(resv.rows[0].amount);
      const led = await client.query('SELECT spent FROM ledger WHERE mandate_id = $1 FOR UPDATE', [mandateId]);

      const dup = await client.query(
        'SELECT 1 FROM ledger_entries WHERE verdict_id = $1 AND kind = $2 AND ref = $3', [verdictId, kind, ref]);
      if (dup.rowCount! > 0) {
        await client.query('COMMIT');
        return { verdictId, mandateId, kind, released: 0, idempotent: true, spent: Number(led.rows[0].spent) };
      }
      const rel = await client.query(
        "SELECT COALESCE(SUM(-amount), 0) AS released FROM ledger_entries WHERE verdict_id = $1 AND kind <> 'RESERVE'", [verdictId]);
      const left = reserved - Number(rel.rows[0].released);
      const want = amount === undefined ? left : Math.min(Math.max(0, Math.floor(amount)), left);
      if (want <= 0) {
        await client.query('COMMIT');
        return { verdictId, mandateId, kind, released: 0, idempotent: false, spent: Number(led.rows[0].spent) };
      }
      await client.query(
        'INSERT INTO ledger_entries (mandate_id, verdict_id, kind, amount, ref) VALUES ($1, $2, $3, $4, $5)',
        [mandateId, verdictId, kind, -want, ref]);
      const upd = await client.query('UPDATE ledger SET spent = spent - $2 WHERE mandate_id = $1 RETURNING spent', [mandateId, want]);
      await client.query('COMMIT');
      return { verdictId, mandateId, kind, released: want, idempotent: false, spent: Number(upd.rows[0].spent) };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getLedger(mandateId: string): Promise<{ spent: number; orders: number; revokedAt: string | null; entries: Array<Record<string, unknown>>; entriesSum: number } | null> {
    const l = await this.pool.query('SELECT spent, orders, revoked_at FROM ledger WHERE mandate_id = $1', [mandateId]);
    if (l.rowCount === 0) return null;
    const e = await this.pool.query(
      'SELECT id, verdict_id, kind, amount, ref, created_at FROM ledger_entries WHERE mandate_id = $1 ORDER BY id', [mandateId]);
    const entries = e.rows.map(r => ({ ...r, amount: Number(r.amount) }));
    return {
      spent: Number(l.rows[0].spent), orders: l.rows[0].orders,
      revokedAt: l.rows[0].revoked_at ? l.rows[0].revoked_at.toISOString() : null,
      entries, entriesSum: entries.reduce((s, r) => s + (r.amount as number), 0),
    };
  }

  // ── Merchant registry ──

  async activeMerchantKeys(q: Pick<PoolClient, 'query'>, merchantId: string): Promise<string[]> {
    const r = await q.query('SELECT pubkey FROM merchants WHERE merchant_id = $1 AND revoked_at IS NULL', [merchantId]);
    return r.rows.map(x => x.pubkey);
  }

  async addMerchantKey(merchantId: string, pubkey: string): Promise<{ merchantId: string; pubkey: string; addedAt: string; created: boolean }> {
    const r = await this.pool.query(
      `INSERT INTO merchants (merchant_id, pubkey) VALUES ($1, $2) ON CONFLICT (merchant_id, pubkey) DO NOTHING RETURNING added_at`,
      [merchantId, pubkey]);
    if (r.rowCount) return { merchantId, pubkey, addedAt: r.rows[0].added_at.toISOString(), created: true };
    const e = await this.pool.query('SELECT added_at, revoked_at FROM merchants WHERE merchant_id = $1 AND pubkey = $2', [merchantId, pubkey]);
    if (e.rows[0].revoked_at) throw new Error('Key was revoked; register a new key');
    return { merchantId, pubkey, addedAt: e.rows[0].added_at.toISOString(), created: false };
  }

  async revokeMerchantKey(merchantId: string, pubkey: string): Promise<{ revokedAt: string }> {
    const r = await this.pool.query(
      'UPDATE merchants SET revoked_at = now() WHERE merchant_id = $1 AND pubkey = $2 AND revoked_at IS NULL RETURNING revoked_at',
      [merchantId, pubkey]);
    if (!r.rowCount) throw new Error('Merchant key not found or already revoked');
    return { revokedAt: r.rows[0].revoked_at.toISOString() };
  }

  async listMerchantKeys(merchantId: string): Promise<Array<{ pubkey: string; addedAt: string; revokedAt: string | null }>> {
    const r = await this.pool.query('SELECT pubkey, added_at, revoked_at FROM merchants WHERE merchant_id = $1 ORDER BY added_at', [merchantId]);
    return r.rows.map(x => ({ pubkey: x.pubkey, addedAt: x.added_at.toISOString(), revokedAt: x.revoked_at ? x.revoked_at.toISOString() : null }));
  }

  async revokeMandate(mandateId: string, principalPubkey: string, signature: string, mandateHash: string, ts: number): Promise<{ revoked: boolean; revokedAt: string }> {
    // Look up stored principal pubkey
    const ledgerRes = await this.pool.query('SELECT principal_pubkey, revoked_at FROM ledger WHERE mandate_id = $1', [mandateId]);
    if (ledgerRes.rowCount === 0) throw new Error('Mandate not found');
    if (ledgerRes.rows[0].revoked_at) throw new Error('Already revoked');

    const storedPubkey = ledgerRes.rows[0].principal_pubkey;
    if (storedPubkey && storedPubkey !== principalPubkey) {
      throw new Error('Principal pubkey mismatch');
    }

    // Verify Ed25519 signature over canonicalized revocation payload
    const message = new TextEncoder().encode(canonicalize({ action: 'revoke', mandateHash, mandateId, ts }));
    const sigBytes = signatureFromBase58(signature);
    const pubBytes = pubkeyFromBase58(principalPubkey);
    const valid = verifyEd25519(message, sigBytes, pubBytes);
    if (!valid) {
      throw new Error('Invalid signature');
    }

    const res = await this.pool.query(
      'UPDATE ledger SET revoked_at = now() WHERE mandate_id = $1 AND revoked_at IS NULL RETURNING revoked_at',
      [mandateId],
    );
    if (res.rowCount === 0) throw new Error('Already revoked');
    return { revoked: true, revokedAt: res.rows[0].revoked_at.toISOString() };
  }

  async getVerdict(id: number): Promise<Record<string, unknown> | null> {
    const res = await this.pool.query('SELECT * FROM verdicts WHERE id = $1', [id]);
    return res.rowCount ? res.rows[0] : null;
  }

  async getReputation(agentPubkey: string): Promise<{ approved: number; rejected: number }> {
    const res = await this.pool.query(
      `SELECT COUNT(*) FILTER (WHERE decision = 'APPROVE') AS approved, COUNT(*) FILTER (WHERE decision = 'REJECT') AS rejected
       FROM verdicts WHERE agent_pubkey = $1 AND created_at > now() - interval '30 days'`,
      [agentPubkey],
    );
    return { approved: Number(res.rows[0].approved), rejected: Number(res.rows[0].rejected) };
  }

  async getState(mandateId: string): Promise<VerifierState> {
    const res = await this.pool.query('SELECT spent, orders FROM ledger WHERE mandate_id = $1', [mandateId]);
    if (res.rowCount === 0) return { spent: 0, orders: 0 };
    return { spent: Number(res.rows[0].spent), orders: res.rows[0].orders };
  }

  async hasNonce(hash: string): Promise<boolean> {
    const res = await this.pool.query('SELECT 1 FROM nonces WHERE attestation_hash = $1', [hash]);
    return res.rowCount! > 0;
  }

  /**
   * Public counts. `signatures` splits all verdicts by how they are signed:
   * unsigned (before verdict signing existed), revokedKey (signed with a key in
   * revoked-keys.json), currentKey, otherKey. `test` = verdicts marked as test runs;
   * approved/rejected exclude them.
   */
  async getStats(revokedPubkeys: string[] = []): Promise<{
    earlyDevelopment: { total: number; approved: number; rejected: number; unsigned: number; revokedKey: number; from: string | null; to: string | null; note: string };
    testAndDemo: number; thirdPartyOrReal: number;
    mandates: number; verdicts: number; approved: number; rejected: number; test: number;
    signatures: { unsigned: number; revokedKey: number; currentKey: number; otherKey: number };
  }> {
    const current = this.verifierKp?.pubkey ?? '';
    const [vRes, lRes] = await Promise.all([
      this.pool.query(
        `SELECT COUNT(*) AS total,
                COUNT(*) FILTER (WHERE decision = 'APPROVE' AND NOT test) AS approved,
                COUNT(*) FILTER (WHERE decision = 'REJECT' AND NOT test) AS rejected,
                COUNT(*) FILTER (WHERE test) AS test,
                COUNT(*) FILTER (WHERE verdict_signature IS NULL) AS unsigned,
                COUNT(*) FILTER (WHERE verdict_signature IS NOT NULL AND verifier_pubkey = ANY($1::text[])) AS revoked_key,
                COUNT(*) FILTER (WHERE verdict_signature IS NOT NULL AND verifier_pubkey = $2) AS current_key,
                COUNT(*) FILTER (WHERE verdict_signature IS NOT NULL AND verifier_pubkey <> $2 AND NOT (verifier_pubkey = ANY($1::text[]))) AS other_key
         FROM verdicts`, [revokedPubkeys, current]),
      this.pool.query('SELECT COUNT(*) AS total FROM ledger'),
    ]);
    const r = vRes.rows[0];
    // Provenance split: early development verdicts (generated by us before the test flag existed),
    // test/demo verdicts, and everything else (third parties or real payments).
    const cutoff = process.env.EARLY_DEV_CUTOFF ?? '2026-12-04T00:00:00Z';
    const p = (await this.pool.query(
      `SELECT COUNT(*) FILTER (WHERE NOT test AND created_at < $1) AS early,
              COUNT(*) FILTER (WHERE NOT test AND created_at < $1 AND decision = 'APPROVE') AS early_approved,
              COUNT(*) FILTER (WHERE NOT test AND created_at < $1 AND decision = 'REJECT') AS early_rejected,
              COUNT(*) FILTER (WHERE NOT test AND created_at < $1 AND verdict_signature IS NULL) AS early_unsigned,
              COUNT(*) FILTER (WHERE NOT test AND created_at < $1 AND verdict_signature IS NOT NULL AND verifier_pubkey = ANY($2::text[])) AS early_revoked,
              MIN(created_at) FILTER (WHERE NOT test AND created_at < $1) AS early_from,
              MAX(created_at) FILTER (WHERE NOT test AND created_at < $1) AS early_to,
              COUNT(*) FILTER (WHERE test) AS test_demo,
              COUNT(*) FILTER (WHERE NOT test AND created_at >= $1) AS third_party
       FROM verdicts`, [cutoff, revokedPubkeys])).rows[0];
    return {
      earlyDevelopment: {
        total: Number(p.early), approved: Number(p.early_approved), rejected: Number(p.early_rejected),
        unsigned: Number(p.early_unsigned), revokedKey: Number(p.early_revoked),
        from: p.early_from ? p.early_from.toISOString().slice(0, 10) : null, to: p.early_to ? p.early_to.toISOString().slice(0, 10) : null,
        note: 'generated by the Fivefield team during development, before the test flag existed',
      },
      testAndDemo: Number(p.test_demo),
      thirdPartyOrReal: Number(p.third_party),
      mandates: Number(lRes.rows[0].total), verdicts: Number(r.total), approved: Number(r.approved), rejected: Number(r.rejected), test: Number(r.test),
      signatures: { unsigned: Number(r.unsigned), revokedKey: Number(r.revoked_key), currentKey: Number(r.current_key), otherKey: Number(r.other_key) },
    };
  }

  async listVerdicts(limit: number = 100): Promise<Array<Record<string, unknown>>> {
    const res = await this.pool.query(
      `SELECT id, mandate_hash, order_hash, attestation_hash, agent_pubkey, decision, liability, violations, remaining_budget, verdict_signature, verifier_pubkey, verdict_ts, wildcard, created_at
       FROM verdicts ORDER BY id DESC LIMIT $1`, [limit]);
    return res.rows;
  }
}
