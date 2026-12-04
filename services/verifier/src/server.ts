/**
 * Mandate Clearing Verifier Service
 *
 * POST /verify — atomic verify-and-record (lock → verify → write)
 * POST /mandates/:mandateId/revoke — revoke a mandate (principal-signed)
 * GET /verifier/pubkey — return verifier's Ed25519 public key
 * GET /verdicts/:id — retrieve a verdict
 * GET /agents/:pubkey/reputation — agent reputation (30d)
 */

import express from 'express';
import pg from 'pg';
import { verifyOrder, InMemoryNonceRegistry, pubkeyFromBase58, type VerifierState } from 'agent-mandate-sdk';
import { PgStore } from './pg-store.js';
import { PreloadedNonceRegistry } from './pg-nonce.js';
import { mandateMiddleware } from './middleware.js';
import { readFileSync } from 'node:fs';
import { isDemoRequest, demoPolicyError, demoRateLimited } from './demo-policy.js';

/** Keys that must never sign again (public list, see docs/SECURITY.md). */
export interface RevokedKey { pubkey: string; compromisedSince: string; revokedAt: string; reason?: string }
export const REVOKED_KEYS: RevokedKey[] = JSON.parse(readFileSync(new URL('./revoked-keys.json', import.meta.url), 'utf8'));

/**
 * In-memory fallback (no Postgres) is DEV ONLY: no shared budget across instances,
 * nothing persisted. Production default: Postgres required, otherwise 503.
 */
export function inMemoryFallbackAllowed(): boolean {
  return process.env.VERIFIER_DEV_INMEMORY === '1';
}

const app = express();
app.use(express.json({ limit: '1mb' }));

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://mandate:mandate@localhost:5432/mandate';
const pool = new pg.Pool({ connectionString: DATABASE_URL });
const store = new PgStore(pool);

{
  const current = store.getVerifierPubkey();
  if (current && REVOKED_KEYS.some(k => k.pubkey === current)) {
    throw new Error(`Refusing to start: VERIFIER_SECRET_KEY belongs to revoked pubkey ${current}`);
  }
}

// In-memory fallback for unit tests without Postgres
const inMemoryStates = new Map<string, VerifierState>();
const inMemoryNonce = new InMemoryNonceRegistry();
const inMemoryMerchants = new Map<string, Set<string>>(); // DEV only

app.post('/verify', async (req, res) => {
  const tHandler = performance.now();
  try {
    const { signedMandate, signedOrder, signedAttestation } = req.body;
    if (!signedMandate || !signedOrder || !signedAttestation) {
      return res.status(400).json({ error: 'Missing signedMandate, signedOrder, or signedAttestation' });
    }

    const now = Math.floor(Date.now() / 1000);

    // Public live demo: extra policy, own rate limit, verdict stored as test
    const demo = isDemoRequest(signedMandate, signedOrder);
    if (demo) {
      const ip = String(req.headers['x-real-ip'] ?? req.socket.remoteAddress ?? 'unknown');
      if (demoRateLimited(ip)) return res.status(429).json({ error: 'DEMO_RATE_LIMITED', detail: 'Too many demo requests from this IP, try again in a minute' });
      const policyError = demoPolicyError(signedMandate, now);
      if (policyError) return res.status(400).json({ error: 'DEMO_POLICY', detail: policyError });
    }

    // Try Postgres (atomic verifyAndRecord)
    try {
      const { verdictId, result, verdictSignature, verifierPubkey, verdictTs, timings } = await store.verifyAndRecord(
        signedMandate, signedOrder, signedAttestation, now, { test: demo },
      );
      return res.status(result.decision === 'APPROVE' ? 200 : 402).json({ verdictId, ...result, verdictSignature, verifierPubkey, verdictTs, ...(demo ? { test: true } : {}), timings: timings && { ...timings, handler: Math.round((performance.now() - tHandler) * 100) / 100 } });
    } catch (dbErr) {
      // Postgres unreachable: fail closed unless the explicit DEV flag is set.
      if (!inMemoryFallbackAllowed()) {
        return res.status(503).json({ error: 'VERIFIER_DB_UNAVAILABLE', detail: (dbErr as Error).message });
      }
      // DEV fallback: in-memory (unit tests without Postgres)
      const mandateId = signedMandate.mandate.mandateId;
      const state = inMemoryStates.get(mandateId) ?? { spent: 0, orders: 0 };
      const nonce = new PreloadedNonceRegistry();
      if (inMemoryNonce.has(signedAttestation.attestationHash)) {
        nonce.load([signedAttestation.attestationHash]);
      }

      const result = verifyOrder({
        signedMandate, order: signedOrder, signedAttestation,
        state, nonceRegistry: nonce, now,
        merchantKeys: [...(inMemoryMerchants.get(signedOrder.merchant) ?? [])],
      });

      if (result.decision === 'APPROVE') {
        const cur = inMemoryStates.get(mandateId) ?? { spent: 0, orders: 0 };
        inMemoryStates.set(mandateId, { spent: cur.spent + signedOrder.total, orders: cur.orders + 1 });
        inMemoryNonce.add(result.attestationHash);
      }
      return res.status(result.decision === 'APPROVE' ? 200 : 402).json(result);
    }
  } catch (err) {
    res.status(500).json({ error: 'Verification failed', detail: (err as Error).message });
  }
});

app.post('/mandates/:mandateId/revoke', async (req, res) => {
  try {
    const { mandateId } = req.params;
    const { mandateHash, signature, principalPubkey, ts } = req.body;

    if (!mandateHash || !signature) {
      return res.status(400).json({ error: 'Missing mandateHash or signature' });
    }
    if (!principalPubkey) {
      return res.status(400).json({ error: 'Missing principalPubkey' });
    }
    if (!ts) {
      return res.status(400).json({ error: 'Missing ts (timestamp)' });
    }

    const result = await store.revokeMandate(mandateId, principalPubkey, signature, mandateHash, ts);
    res.json(result);
  } catch (err) {
    const msg = (err as Error).message;
    if (msg === 'Invalid signature') return res.status(401).json({ error: msg });
    if (msg === 'Principal pubkey mismatch') return res.status(403).json({ error: msg });
    if (msg === 'Already revoked') return res.status(409).json({ error: msg });
    if (msg === 'Mandate not found') return res.status(404).json({ error: msg });
    res.status(500).json({ error: msg });
  }
});

/**
 * Merchant-only endpoints (shared secret MERCHANT_API_KEY, header X-Merchant-Key).
 * Disabled (503) when MERCHANT_API_KEY is not set.
 */
function requireMerchant(req: express.Request, res: express.Response): boolean {
  const key = process.env.MERCHANT_API_KEY;
  if (!key) { res.status(503).json({ error: 'Merchant API disabled' }); return false; }
  if (req.headers['x-merchant-key'] !== key) { res.status(401).json({ error: 'Invalid merchant key' }); return false; }
  return true;
}

/** POST /verdicts/:id/release — book back a reservation after PSP decline or refund */
app.post('/verdicts/:id/release', async (req, res) => {
  if (!requireMerchant(req, res)) return;
  const { kind, ref, amount } = req.body ?? {};
  if (kind !== 'RELEASE_PAYMENT_FAILED' && kind !== 'RELEASE_REFUND') return res.status(400).json({ error: 'Invalid kind' });
  if (typeof ref !== 'string' || !ref) return res.status(400).json({ error: 'Missing ref' });
  if (amount !== undefined && (!Number.isSafeInteger(amount) || amount < 0)) return res.status(400).json({ error: 'Invalid amount' });
  try {
    res.json(await store.releaseReservation(Number(req.params.id), kind, ref, amount));
  } catch (err) {
    const msg = (err as Error).message;
    res.status(msg === 'No reservation for verdict' ? 404 : 500).json({ error: msg });
  }
});

/** GET /mandates/:mandateId/ledger — spent counter plus append-only entries */
app.get('/mandates/:mandateId/ledger', async (req, res) => {
  if (!requireMerchant(req, res)) return;
  try {
    const l = await store.getLedger(req.params.mandateId);
    if (!l) return res.status(404).json({ error: 'Mandate not found' });
    res.json(l);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

/**
 * GET /verifier/pubkey — current signing key plus revoked keys.
 * `pubkey` is kept as an alias of `current` for existing clients.
 */
app.get('/verifier/pubkey', (_req, res) => {
  const current = store.getVerifierPubkey();
  if (!current) return res.status(404).json({ error: 'No verifier key configured', revoked: REVOKED_KEYS });
  res.json({ current, scheme: 'ed25519', pubkey: current, revoked: REVOKED_KEYS });
});

// ── Merchant registry (admin: header X-Admin-Key = ADMIN_API_KEY; disabled if unset) ──
function requireAdmin(req: express.Request, res: express.Response): boolean {
  const key = process.env.ADMIN_API_KEY;
  if (!key) { res.status(503).json({ error: 'Admin API disabled' }); return false; }
  if (req.headers['x-admin-key'] !== key) { res.status(401).json({ error: 'Invalid admin key' }); return false; }
  return true;
}

/** POST /merchants — register a cart-signing key { merchantId, pubkey } */
app.post('/merchants', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const { merchantId, pubkey } = req.body ?? {};
  if (typeof merchantId !== 'string' || !merchantId || typeof pubkey !== 'string') return res.status(400).json({ error: 'Missing merchantId or pubkey' });
  try {
    if (pubkeyFromBase58(pubkey).length !== 32) throw new Error();
  } catch { return res.status(400).json({ error: 'pubkey must be a base58 Ed25519 key' }); }
  try {
    res.json(await store.addMerchantKey(merchantId, pubkey));
  } catch (err) {
    const msg = (err as Error).message;
    if (msg.startsWith('Key was revoked')) return res.status(409).json({ error: msg });
    if (!inMemoryFallbackAllowed()) return res.status(503).json({ error: 'VERIFIER_DB_UNAVAILABLE' });
    const set = inMemoryMerchants.get(merchantId) ?? new Set<string>();
    set.add(pubkey); inMemoryMerchants.set(merchantId, set);
    res.json({ merchantId, pubkey, created: true, devInMemory: true });
  }
});

/** POST /merchants/:merchantId/keys/:pubkey/revoke */
app.post('/merchants/:merchantId/keys/:pubkey/revoke', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    res.json(await store.revokeMerchantKey(req.params.merchantId, req.params.pubkey));
  } catch (err) {
    const msg = (err as Error).message;
    if (msg.startsWith('Merchant key not found')) return res.status(404).json({ error: msg });
    if (!inMemoryFallbackAllowed()) return res.status(503).json({ error: 'VERIFIER_DB_UNAVAILABLE' });
    inMemoryMerchants.get(req.params.merchantId)?.delete(req.params.pubkey);
    res.json({ revokedAt: new Date().toISOString(), devInMemory: true });
  }
});

/** GET /merchants/:merchantId — public list of keys (active and revoked) */
app.get('/merchants/:merchantId', async (req, res) => {
  try {
    res.json({ merchantId: req.params.merchantId, keys: await store.listMerchantKeys(req.params.merchantId) });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.get('/verdicts/:id', async (req, res) => {
  try {
    const verdict = await store.getVerdict(Number(req.params.id));
    if (!verdict) return res.status(404).json({ error: 'Verdict not found' });
    res.json(verdict);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.get('/agents/:pubkey/reputation', async (req, res) => {
  try {
    const rep = await store.getReputation(req.params.pubkey);
    res.json({ agentPubkey: req.params.pubkey, ...rep, period: '30d' });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'mandate-verifier' }));

/** GET /stats — public stats */
app.get("/stats", async (_req, res) => {
  try {
    const stats = await store.getStats(REVOKED_KEYS.map(k => k.pubkey));
    res.json({ ...stats, service: "mandate-clearing", uptime: process.uptime() });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

/** GET /verdicts — public list (last 100, no trace content) */
app.get("/verdicts", async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string) || 100, 100);
    const verdicts = await store.listVerdicts(limit);
    res.json({ verdicts, count: verdicts.length });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

export { mandateMiddleware, store, app };

const PORT = parseInt(process.env.PORT ?? '3200');

if (process.argv[1] === import.meta.url.replace('file://','')) {
  app.listen(PORT, () => console.log(`[verifier] Mandate verifier on :${PORT}`));
}
