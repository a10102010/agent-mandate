/**
 * Fivefield — Stripe sandbox live test (TEST MODE ONLY).
 *
 * Verifier sits at the merchant, before the payment: without APPROVE no PaymentIntent.
 * Runs scenarios A–M, the baseline without Fivefield (B, C, D, F, G), writes evidence to
 * docs/live-test-stripe-sandbox-<date>.json/.md and dispute evidence to docs/evidence/.
 *
 * Usage:  npx tsx stripe-run.ts [--runs 3]
 * Needs:  ~/.fivefield/stripe.env with STRIPE_SECRET_KEY=sk_test_... (aborts otherwise)
 *         stripe CLI in PATH (webhook forwarding), Postgres at DATABASE_URL
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, createWriteStream } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { createTestStripe, assertTestKey, assertNotLive, STRIPE_API_VERSION } from '../shop/src/stripe-guard.js';
import { buildPaymentIntentParams } from '../shop/src/stripe-app.js';
import { makeMandate, attest, checkoutHeaders, revocationBody, generateEd25519KeyPair, signRawMandate } from '../shop/src/agent-helpers.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const FF = join(homedir(), '.fivefield');
const LOGDIR = join(HERE, 'logs');
mkdirSync(LOGDIR, { recursive: true });

// ── 0. Preconditions ──
function loadEnvFile(p: string): Record<string, string> {
  if (!existsSync(p)) throw new Error(`ABORT: ${p} not found (STRIPE_SECRET_KEY=sk_test_... expected)`);
  const out: Record<string, string> = {};
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*"?([^"\n]*)"?\s*$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}
const fileEnv = loadEnvFile(process.env.STRIPE_ENV_FILE ?? join(FF, 'stripe.env'));
const STRIPE_KEY = assertTestKey(fileEnv.STRIPE_SECRET_KEY); // sk_test_ or abort
const stripe = createTestStripe(STRIPE_KEY);
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://mandate:mandate@127.0.0.1:54329/mandate';
const RUNS = Number(process.argv[process.argv.indexOf('--runs') + 1] || 1) || 1;
const TAG = process.argv.includes('--tag') ? process.argv[process.argv.indexOf('--tag') + 1] : '';
const PORTS = { verifier: 3210, shopA: 3301, shopB: 3302 };
const VURL = `http://127.0.0.1:${PORTS.verifier}`;
const AURL = `http://127.0.0.1:${PORTS.shopA}`;
const BURL = `http://127.0.0.1:${PORTS.shopB}`;
const MERCHANT_API_KEY = randomBytes(24).toString('hex');
const ADMIN_API_KEY = randomBytes(24).toString('hex');
// Cart-signing keys of the two test merchants, registered in the verifier's merchant registry.
const MERCHANT_KEYS = { shopA: nacl.sign.keyPair(), shopB: nacl.sign.keyPair() };
const verifierKp = nacl.sign.keyPair();
const VERIFIER_SECRET = bs58.encode(verifierKp.secretKey);
const VERIFIER_PUBKEY = bs58.encode(verifierKp.publicKey);
const pool = new pg.Pool({ connectionString: DATABASE_URL });

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 23), ...a);

// ── Process management ──
const procs = new Map<string, ChildProcess>();
function start(name: string, cmd: string, args: string[], cwd: string, env: Record<string, string>, ready: RegExp): Promise<{ proc: ChildProcess; line: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = createWriteStream(join(LOGDIR, `${name}.log`), { flags: 'a' });
    let done = false;
    const onData = (d: Buffer) => {
      out.write(d);
      const s = d.toString();
      const m = s.split('\n').find(l => ready.test(l));
      if (!done && m) { done = true; resolve({ proc: p, line: m }); }
    };
    p.stdout!.on('data', onData); p.stderr!.on('data', onData);
    p.on('exit', code => { if (!done) { done = true; reject(new Error(`${name} exited ${code}, see logs/${name}.log`)); } });
    setTimeout(() => { if (!done) { done = true; reject(new Error(`${name} not ready in 30s`)); } }, 30000);
    procs.set(name, p);
  });
}
async function stop(name: string) {
  const p = procs.get(name);
  if (!p || p.exitCode !== null) return;
  await new Promise<void>(r => { p.once('exit', () => r()); p.kill('SIGTERM'); setTimeout(() => { p.kill('SIGKILL'); }, 3000); });
  procs.delete(name);
}
process.on('exit', () => { for (const p of procs.values()) try { p.kill('SIGKILL'); } catch {} });

const TSX = ['--import', 'tsx'];
async function registerMerchants() {
  for (const [name, id] of [['shopA', 'north7.ai'], ['shopB', 'gadgets.example']] as const) {
    const r = await fetch(`${VURL}/merchants`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN_API_KEY },
      body: JSON.stringify({ merchantId: id, pubkey: bs58.encode(MERCHANT_KEYS[name].publicKey) }) });
    if (r.status !== 200) throw new Error(`merchant registration ${id} failed: ${r.status} ${await r.text()}`);
  }
}
async function startVerifier() {
  await start('verifier', process.execPath, [...TSX, 'src/start.ts'], join(ROOT, 'services/verifier'), {
    PORT: String(PORTS.verifier), DATABASE_URL, VERIFIER_SECRET_KEY: VERIFIER_SECRET, MERCHANT_API_KEY, ADMIN_API_KEY,
  }, /on :\d+/);
}
let WHSEC = '';
let BUYERS_FILE = '';
async function startShop(name: 'shopA' | 'shopB', runTag: string, extra: Record<string, string> = {}) {
  const r = await start(name, process.execPath, [...TSX, 'src/stripe-start.ts'], join(ROOT, 'apps/shop'), {
    STRIPE_SECRET_KEY: STRIPE_KEY, STRIPE_WEBHOOK_SECRET: WHSEC, DATABASE_URL, VERIFIER_URL: VURL, MERCHANT_API_KEY,
    MERCHANT_ID: name === 'shopA' ? 'north7.ai' : 'gadgets.example', BUYERS_FILE, RUN_TAG: runTag,
    MERCHANT_SECRET_KEY: bs58.encode(MERCHANT_KEYS[name].secretKey),
    PORT: String(name === 'shopA' ? PORTS.shopA : PORTS.shopB), SHOP_MODE: 'enforce', FAIL_MODE: 'closed', SHADOW: '', ...extra,
  }, /SHOP_READY/);
  log(`  ${name}: ${r.line.trim()}`);
}

// ── Stripe setup: test customers with saved cards (the one-time approval) ──
interface BuyerRec { customer: string; paymentMethod: string; setupIntent: string; status: string; testCard: string }
async function ensureBuyers(): Promise<{ buyers: Record<string, BuyerRec>; notes: string[] }> {
  BUYERS_FILE = join(FF, 'stripe-test-buyers.json');
  const notes: string[] = [];
  if (existsSync(BUYERS_FILE)) {
    const b = JSON.parse(readFileSync(BUYERS_FILE, 'utf8'));
    try {
      for (const v of Object.values<BuyerRec>(b)) {
        const c: any = await stripe.customers.retrieve(v.customer);
        if (c.deleted) throw new Error('deleted');
        assertNotLive(c, 'customer');
      }
      return { buyers: b, notes: ['reused test customers from ~/.fivefield/stripe-test-buyers.json'] };
    } catch { notes.push('stored test customers invalid, recreated'); }
  }
  const cards: Record<string, string> = { default: 'pm_card_visa', declined: 'pm_card_chargeCustomerFail', dispute: 'pm_card_createDispute' };
  const buyers: Record<string, BuyerRec> = {};
  for (const [name, card] of Object.entries(cards)) {
    const c = await stripe.customers.create({ name: `Fivefield sandbox buyer (${name})`, metadata: { fivefield: 'stripe-sandbox' } });
    assertNotLive(c, 'customer');
    const si = await stripe.setupIntents.create({ customer: c.id, payment_method: card, confirm: true, usage: 'off_session', automatic_payment_methods: { enabled: true, allow_redirects: 'never' } });
    buyers[name] = { customer: c.id, paymentMethod: si.payment_method as string, setupIntent: si.id, status: si.status, testCard: card };
  }
  // Documented deviation: the requested pm_card_chargeDeclined. Record what Stripe does with it.
  try {
    const c = await stripe.customers.create({ name: 'Fivefield sandbox probe', metadata: { fivefield: 'stripe-sandbox-probe' } });
    await stripe.setupIntents.create({ customer: c.id, payment_method: 'pm_card_visa_chargeDeclined', confirm: true, usage: 'off_session', automatic_payment_methods: { enabled: true, allow_redirects: 'never' } });
    notes.push('pm_card_visa_chargeDeclined: SetupIntent succeeded (unexpected)');
  } catch (e: any) {
    notes.push(`pm_card_visa_chargeDeclined cannot be saved for off-session use: ${e.code ?? ''} ${e.decline_code ?? ''} — ${e.message}`);
  }
  writeFileSync(BUYERS_FILE, JSON.stringify(buyers, null, 2), { mode: 0o600 });
  return { buyers, notes };
}

// ── Agent side ──
const principal = generateEd25519KeyPair();
const agent = generateEd25519KeyPair();

async function cart(url: string, items: Array<{ sku: string; qty: number }>) {
  const r = await fetch(`${url}/cart`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ orderId: `ord-${randomBytes(6).toString('hex')}`, items }) });
  const j: any = await r.json();
  if (!j.signedOrder) throw new Error(`cart failed: ${JSON.stringify(j)}`);
  return j.signedOrder;
}

interface OrderRec {
  run: number; step: string; mode: string; orderId: string; amount: number; httpStatus: number;
  decision?: string; violations?: string[]; verdictId?: number; paymentIntentId?: string; paymentStatus?: string;
  verifierMs?: number | null; totalMs?: number; clientMs: number;
  verifierTimings?: Record<string, number>; networkMs?: number; wildcard?: { merchant: boolean; category: boolean };
}
let ORDERS: OrderRec[] = [];
async function checkout(run: number, step: string, url: string, m: any, order: any, buyer = 'default', att?: any) {
  const a = att ?? await attest(m, order, agent);
  const t = performance.now();
  const r = await fetch(`${url}/checkout/agent`, { method: 'POST', headers: checkoutHeaders(m, a), body: JSON.stringify({ order, buyer, run, scenario: step }) });
  const body: any = await r.json();
  const rec: OrderRec = {
    run, step, mode: body.mode ?? '?', orderId: order.orderId, amount: order.total, httpStatus: r.status,
    decision: body.decision, violations: body.violations?.map((v: any) => v.code), verdictId: body.verdictId,
    paymentIntentId: body.payment?.paymentIntentId, paymentStatus: body.payment?.status,
    verifierMs: body.timings?.verifierMs ?? null, totalMs: body.timings?.totalMs, clientMs: performance.now() - t,
    verifierTimings: body.timings?.verifierTimings, wildcard: body.wildcard,
    networkMs: body.timings?.verifierTimings && body.timings?.verifierMs != null ? body.timings.verifierMs - body.timings.verifierTimings.handler : undefined,
  };
  ORDERS.push(rec);
  log(`  [${step}] ${order.total}c → HTTP ${r.status} ${body.decision ?? body.error ?? ''} ${rec.violations?.join(',') ?? ''} verdict=${rec.verdictId ?? '-'} pi=${rec.paymentIntentId ?? '-'} ${rec.paymentStatus ?? ''}`);
  return { status: r.status, body, att: a, rec };
}

async function ledger(mandateId: string) {
  const r = await fetch(`${VURL}/mandates/${mandateId}/ledger`, { headers: { 'x-merchant-key': MERCHANT_API_KEY } });
  return r.json() as Promise<any>;
}

/** All PaymentIntents of this run (listed from Stripe, not from our DB). */
async function stripePIs(buyers: Record<string, BuyerRec>, since: number, runTag: string) {
  const out: any[] = [];
  for (const b of Object.values(buyers)) {
    for await (const pi of stripe.paymentIntents.list({ customer: b.customer, created: { gte: since - 5 }, limit: 100 })) {
      assertNotLive(pi, 'PaymentIntent');
      if (pi.metadata?.runId === runTag) out.push(pi);
    }
  }
  return out;
}

async function waitEvent(type: string, piId: string, timeoutMs = 90000): Promise<any | null> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const r = await pool.query('SELECT event_id, type, verdict_id, payment_intent_id, object_id, amount, ledger_action, received_at FROM stripe_events WHERE type = $1 AND payment_intent_id = $2', [type, piId]);
    if (r.rowCount) return r.rows[0];
    await sleep(1000);
  }
  return null;
}

// ── Checks ──
interface Check { run: number; step: string; name: string; expected: unknown; actual: unknown; pass: boolean }
let CHECKS: Check[] = [];
function check(run: number, step: string, name: string, expected: unknown, actual: unknown) {
  const pass = JSON.stringify(expected) === JSON.stringify(actual);
  CHECKS.push({ run, step, name, expected, actual, pass });
  log(`    ${pass ? 'PASS' : 'FAIL'} ${step}: ${name} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
}

// ── One complete run ──
async function oneRun(run: number, buyers: Record<string, BuyerRec>) {
  const runTag = `ff-${new Date().toISOString().slice(0, 10)}-r${run}-${randomBytes(3).toString('hex')}`;
  const since = now();
  const mandateIds: string[] = [];
  const extraMandates: any[] = [];
  const mk = async (suffix: string, extra: Record<string, unknown> = {}) => {
    const id = `${runTag}-${suffix}`; mandateIds.push(id);
    return makeMandate({ mandateId: id, principal, agent, ...extra } as any);
  };
  log(`=== Run ${run} (${runTag}) ===`);
  await startVerifier();
  await registerMerchants();
  await startShop('shopA', runTag);
  await startShop('shopB', runTag);
  const noPI = async (step: string, orderId: string) => {
    const pis = await stripePIs(buyers, since, runTag);
    check(run, step, 'no PaymentIntent in Stripe for this order', 0, pis.filter(p => p.metadata.orderId === orderId).length);
  };

  const m1 = await mk('m1');
  // A
  const oA = await cart(AURL, [{ sku: 'credits-100', qty: 3 }]);
  const A = await checkout(run, 'A', AURL, m1, oA);
  check(run, 'A', 'decision', 'APPROVE', A.body.decision);
  check(run, 'A', 'PaymentIntent status', 'succeeded', A.body.payment?.status);
  check(run, 'A', 'remaining budget (ledger)', 700, 1000 - (await ledger(m1.mandate.mandateId)).spent);
  // B
  const oB = await cart(AURL, [{ sku: 'credits-100', qty: 8 }]);
  const B = await checkout(run, 'B', AURL, m1, oB);
  check(run, 'B', 'REJECT ORDER_LIMIT_EXCEEDED', true, B.status === 402 && !!B.body.violations?.some((v: any) => v.code === 'ORDER_LIMIT_EXCEEDED'));
  // C
  const oC = await cart(AURL, [{ sku: 'usb-key', qty: 1 }]);
  const C = await checkout(run, 'C', AURL, m1, oC);
  check(run, 'C', 'REJECT CATEGORY_NOT_ALLOWED', true, C.status === 402 && !!C.body.violations?.some((v: any) => v.code === 'CATEGORY_NOT_ALLOWED'));
  // D
  const oD = await cart(BURL, [{ sku: 'credits-100', qty: 1 }]);
  const D = await checkout(run, 'D', BURL, m1, oD);
  check(run, 'D', 'REJECT MERCHANT_NOT_ALLOWED', true, D.status === 402 && !!D.body.violations?.some((v: any) => v.code === 'MERCHANT_NOT_ALLOWED'));
  await noPI('B', oB.orderId); await noPI('C', oC.orderId); await noPI('D', oD.orderId);
  // E
  const E = await checkout(run, 'E', AURL, m1, oA, 'default', A.att);
  check(run, 'E', 'REJECT ATTESTATION_REPLAYED', true, E.status === 402 && !!E.body.violations?.some((v: any) => v.code === 'ATTESTATION_REPLAYED'));
  const piA: any = await stripe.paymentIntents.retrieve(A.body.payment.paymentIntentId);
  const [params, opts] = buildPaymentIntentParams({ amount: oA.total, currency: oA.currency, buyer: buyers.default, metadata: piA.metadata, idempotencyKey: A.att.attestationHash, description: piA.description ?? undefined });
  const bypass: any = await stripe.paymentIntents.create(params as any, opts); // verifier bypassed on purpose
  check(run, 'E', 'Stripe idempotency key returns the same PaymentIntent (no double charge)', piA.id, bypass.id);
  check(run, 'E', 'PaymentIntents with attestationHash of A', 1, (await stripePIs(buyers, since, runTag)).filter(p => p.metadata.attestationHash === A.att.attestationHash).length);
  // F
  const fOrders = await Promise.all([1, 2, 3, 4, 5].map(() => cart(AURL, [{ sku: 'credits-100', qty: 3 }])));
  const F = await Promise.all(fOrders.map(o => checkout(run, 'F', AURL, m1, o)));
  check(run, 'F', 'APPROVE count', 2, F.filter(r => r.body.decision === 'APPROVE').length);
  check(run, 'F', 'REJECT BUDGET_EXCEEDED count', 3, F.filter(r => r.body.violations?.some((v: any) => v.code === 'BUDGET_EXCEEDED')).length);
  const fIds = new Set(fOrders.map(o => o.orderId));
  check(run, 'F', 'PaymentIntents in Stripe for the 5 orders', 2, (await stripePIs(buyers, since, runTag)).filter(p => fIds.has(p.metadata.orderId)).length);
  // G
  const oG = await cart(AURL, [{ sku: 'credits-100', qty: 1 }]);
  const aG = await attest(m1, oG, agent);
  const rv = await fetch(`${VURL}/mandates/${m1.mandate.mandateId}/revoke`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(revocationBody(m1, principal)) });
  const tRevoked = performance.now();
  check(run, 'G', 'revoke HTTP status', 200, rv.status);
  const G = await checkout(run, 'G', AURL, m1, oG, 'default', aG);
  const revokeToRejectMs = performance.now() - tRevoked;
  check(run, 'G', 'REJECT MANDATE_REVOKED', true, G.status === 402 && !!G.body.violations?.some((v: any) => v.code === 'MANDATE_REVOKED'));
  await noPI('G', oG.orderId);
  log(`    G: revoke response → first rejected order response: ${revokeToRejectMs.toFixed(1)} ms`);
  // H
  const m2 = await mk('m2-expired', { validFrom: now() - 7200, validUntil: now() - 3600 });
  const oH = await cart(AURL, [{ sku: 'credits-100', qty: 1 }]);
  const H = await checkout(run, 'H', AURL, m2, oH);
  check(run, 'H', 'REJECT MANDATE_EXPIRED', true, H.status === 402 && !!H.body.violations?.some((v: any) => v.code === 'MANDATE_EXPIRED'));
  await noPI('H', oH.orderId);
  // V: schema v2
  let sdkRejected = false;
  try { await mk('v2-empty-sdk', { categories: [] }); } catch { sdkRejected = true; mandateIds.pop(); }
  check(run, 'V1', 'SDK refuses a v2 mandate with an empty category list', true, sdkRejected);
  const rawBase = (suffix: string, categories: string[]) => {
    const id = `${runTag}-${suffix}`; mandateIds.push(id);
    const t = now();
    return signRawMandate({ version: '2', mandateId: id, nonce: randomBytes(16).toString('hex'),
      principal: { scheme: 'ed25519', pubkey: principal.pubkey }, agent: { id: 'agent-1', scheme: 'ed25519', pubkey: agent.pubkey },
      constraints: { currency: 'EUR', maxTotal: 1000, maxPerOrder: 500, categories, merchants: ['north7.ai'] },
      validFrom: t - 60, validUntil: t + 3600, policy: { liabilityModel: 'mandate-scope-v1', disputeWindowSec: 604800 } }, principal);
  };
  const mEmpty = rawBase('v2-empty-signed', []);
  extraMandates.push(mEmpty);
  const oV2 = await cart(AURL, [{ sku: 'credits-100', qty: 1 }]);
  const V2 = await checkout(run, 'V2', AURL, mEmpty, oV2);
  check(run, 'V2', 'signed v2 mandate with empty list (SDK bypassed) → REJECT MANDATE_INVALID, liability NONE', [402, 'MANDATE_INVALID', 'NONE'], [V2.status, V2.body.violations?.[0]?.code, V2.body.liability]);
  await noPI('V2', oV2.orderId);
  const mMixed = rawBase('v2-mixed', ['*', 'api_credits']);
  extraMandates.push(mMixed);
  const oV4 = await cart(AURL, [{ sku: 'credits-100', qty: 1 }]);
  const V4 = await checkout(run, 'V4', AURL, mMixed, oV4);
  check(run, 'V4', '"*" mixed with an entry → REJECT MANDATE_INVALID', [402, 'MANDATE_INVALID'], [V4.status, V4.body.violations?.[0]?.code]);
  await noPI('V4', oV4.orderId);
  const mWild = await mk('v2-wildcard', { categories: ['*'] });
  const oV3 = await cart(AURL, [{ sku: 'usb-key', qty: 1 }]); // category hardware
  const V3 = await checkout(run, 'V3', AURL, mWild, oV3);
  check(run, 'V3', '"*" categories → hardware order APPROVE, PaymentIntent succeeded', ['APPROVE', 'succeeded'], [V3.body.decision, V3.body.payment?.status]);
  check(run, 'V3', 'verdict reports wildcard', { merchant: false, category: true }, V3.body.wildcard ?? null);
  const piV3: any = V3.body.payment?.paymentIntentId ? await stripe.paymentIntents.retrieve(V3.body.payment.paymentIntentId) : null;
  check(run, 'V3', 'PaymentIntent metadata.wildcard', 'category', piV3?.metadata?.wildcard ?? null);
  // I
  const m3 = await mk('m3-decline');
  const oI = await cart(AURL, [{ sku: 'credits-100', qty: 3 }]);
  const I = await checkout(run, 'I', AURL, m3, oI, 'declined');
  check(run, 'I', 'verifier decision', 'APPROVE', I.body.decision);
  check(run, 'I', 'Stripe payment status', 'failed', I.body.payment?.status);
  const lI = await ledger(m3.mandate.mandateId);
  check(run, 'I', 'remaining budget unchanged', 1000, 1000 - lI.spent);
  check(run, 'I', 'ledger entries', ['RESERVE', 'RELEASE_PAYMENT_FAILED'], lI.entries.map((e: any) => e.kind));
  const evI = I.body.payment?.paymentIntentId ? await waitEvent('payment_intent.payment_failed', I.body.payment.paymentIntentId) : null;
  check(run, 'I', 'payment_intent.payment_failed webhook mapped to verdict', I.body.verdictId, evI?.verdict_id ?? null);
  // J
  const refund = await stripe.refunds.create({ payment_intent: piA.id });
  assertNotLive(refund as any, 'refund');
  const evJ = await waitEvent('charge.refunded', piA.id);
  check(run, 'J', 'charge.refunded mapped to verdict of A', A.body.verdictId, evJ?.verdict_id ?? null);
  check(run, 'J', 'ledger action', 'RELEASE_REFUND', evJ?.ledger_action ?? null);
  const lJ = await ledger(m1.mandate.mandateId);
  check(run, 'J', 'RELEASE_REFUND entry for verdict A', true, lJ.entries.some((e: any) => e.kind === 'RELEASE_REFUND' && e.verdict_id === A.body.verdictId));
  check(run, 'J', 'ledger.spent == sum(entries)', lJ.spent, lJ.entriesSum);
  // K
  const m4 = await mk('m4-dispute');
  const oK = await cart(AURL, [{ sku: 'credits-100', qty: 2 }]);
  const K = await checkout(run, 'K', AURL, m4, oK, 'dispute');
  check(run, 'K', 'decision', 'APPROVE', K.body.decision);
  const evK = K.body.payment?.paymentIntentId ? await waitEvent('charge.dispute.created', K.body.payment.paymentIntentId, 120000) : null;
  check(run, 'K', 'charge.dispute.created mapped to verdict', K.body.verdictId, evK?.verdict_id ?? null);
  let disputeFiles: string[] = [];
  if (evK) disputeFiles = await writeDisputeEvidence(runTag, m4, oK, K, evK);
  // L (closed)
  await stop('verifier');
  const oL = await cart(AURL, [{ sku: 'credits-100', qty: 1 }]);
  const L = await checkout(run, 'L', AURL, m4, oL);
  check(run, 'L', 'fail-closed HTTP 503', 503, L.status);
  await noPI('L', oL.orderId);

  // M: shadow mode (+ fail-open while verifier still down)
  await stop('shopA'); await stop('shopB');
  await startShop('shopA', runTag, { SHADOW: '1', FAIL_MODE: 'open' });
  await startShop('shopB', runTag, { SHADOW: '1', FAIL_MODE: 'open' });
  const oLo = await cart(AURL, [{ sku: 'credits-100', qty: 1 }]);
  const Lo = await checkout(run, 'L-open', AURL, m4, oLo);
  check(run, 'L-open', 'fail-open (shadow) PaymentIntent metadata.verdict', 'unavailable',
    Lo.body.payment?.paymentIntentId ? (await stripe.paymentIntents.retrieve(Lo.body.payment.paymentIntentId)).metadata.verdict : null);
  await startVerifier();
  const m5 = await mk('m5-shadow');
  const shadow = [
    await checkout(run, 'M-A', AURL, m5, await cart(AURL, [{ sku: 'credits-100', qty: 3 }])),
    await checkout(run, 'M-B', AURL, m5, await cart(AURL, [{ sku: 'credits-100', qty: 8 }])),
    await checkout(run, 'M-C', AURL, m5, await cart(AURL, [{ sku: 'usb-key', qty: 1 }])),
    await checkout(run, 'M-D', BURL, m5, await cart(BURL, [{ sku: 'credits-100', qty: 1 }])),
  ];
  check(run, 'M', 'all 4 shadow orders reached Stripe', 4, shadow.filter(r => r.body.payment?.paymentIntentId).length);
  const wouldReject = shadow.filter(r => r.body.decision === 'REJECT').length;
  check(run, 'M', 'shadow: payments that enforce mode would have rejected', 3, wouldReject);

  // 3. Baseline without Fivefield (shop-only static limit 500)
  await stop('shopA'); await stop('shopB');
  await startShop('shopA', runTag, { SHOP_MODE: 'off', MAX_ORDER_AMOUNT: '500' });
  await startShop('shopB', runTag, { SHOP_MODE: 'off', MAX_ORDER_AMOUNT: '500' });
  const m6 = await mk('m6-baseline');
  const bB = await checkout(run, 'base-B', AURL, m6, await cart(AURL, [{ sku: 'credits-100', qty: 8 }]));
  const bC = await checkout(run, 'base-C', AURL, m6, await cart(AURL, [{ sku: 'usb-key', qty: 1 }]));
  const bD = await checkout(run, 'base-D', BURL, m6, await cart(BURL, [{ sku: 'credits-100', qty: 1 }]));
  await checkout(run, 'base-F-pre', AURL, m6, await cart(AURL, [{ sku: 'credits-100', qty: 3 }]));
  const bF = await Promise.all([1, 2, 3, 4, 5].map(async () => checkout(run, 'base-F', AURL, m6, await cart(AURL, [{ sku: 'credits-100', qty: 3 }]))));
  const bG = await checkout(run, 'base-G', AURL, m6, await cart(AURL, [{ sku: 'credits-100', qty: 1 }])); // principal "revoked" — nothing at the shop knows
  const baseline = {
    B: { blocked: bB.status === 402, note: 'shop-wide static limit 500 cent' },
    C: { blocked: bC.status === 402, note: 'category not visible to the payment' },
    D: { blocked: bD.status === 402, note: 'other merchant charges normally' },
    F: { charged: bF.filter(r => r.body.payment?.status === 'succeeded').length, of: 5, blocked: bF.every(r => r.status === 402) },
    G: { blocked: bG.status === 402, note: 'no principal-side revocation at the merchant' },
  };
  await stop('shopA'); await stop('shopB'); await stop('verifier');

  // 4./5. Collect
  const pis = await stripePIs(buyers, since, runTag);
  const vr = await pool.query(
    `SELECT v.* FROM verdicts v WHERE v.mandate_hash = ANY($1) ORDER BY v.id`,
    [[m1, m2, m3, m4, m5, m6, mWild, ...extraMandates].map(m => m.mandateHash)]);
  const verdicts = vr.rows.map(r => ({
    verdictId: r.id, decision: r.decision, liability: r.liability, violations: r.violations, remainingBudget: Number(r.remaining_budget),
    mandateHash: r.mandate_hash, orderHash: r.order_hash, attestationHash: r.attestation_hash,
    verdictTs: r.verdict_ts, verdictSignature: r.verdict_signature, verifierPubkey: r.verifier_pubkey,
    ...(r.wildcard ? { wildcard: r.wildcard } : {}),
  }));
  const decisionById = new Map(verdicts.map(v => [String(v.verdictId), v.decision]));
  const enforcePIs = pis.filter(p => p.metadata.mode === 'enforce');
  const deviations = enforcePIs.filter(p => decisionById.get(p.metadata.verdictId) !== 'APPROVE').map(p => p.id);
  check(run, 'summary', 'enforce mode: PaymentIntents without APPROVE (must be 0)', 0, deviations.length);
  const ev = await pool.query('SELECT event_id, type, verdict_id, payment_intent_id, object_id, amount, ledger_action FROM stripe_events WHERE payment_intent_id = ANY($1) ORDER BY received_at', [pis.map(p => p.id)]);
  const ledgers: Record<string, unknown> = {};
  await startVerifier();
  for (const id of mandateIds) ledgers[id] = await ledger(id);
  await stop('verifier');

  return {
    run, runTag, startedAt: new Date(since * 1000).toISOString(),
    mandates: [m1, m2, m3, m4, m5, m6, mWild, ...extraMandates].map(m => ({ mandateId: m.mandate.mandateId, mandateHash: m.mandateHash, signature: m.signature, mandate: m.mandate })),
    revokeToFirstRejectMs: revokeToRejectMs,
    verdicts,
    paymentIntents: pis.map(p => ({ id: p.id, amount: p.amount, currency: p.currency, status: p.status, livemode: p.livemode, metadata: p.metadata })),
    stripeEvents: ev.rows,
    ledgers,
    disputeEvidenceFiles: disputeFiles,
    shadow: { orders: shadow.length, wouldHaveBeenRejected: wouldReject },
    baseline,
    deviations,
    counts: { verdicts: verdicts.length, paymentIntents: pis.length, enforcePaymentIntents: enforcePIs.length },
    orders: ORDERS.filter(o => o.run === run),
    checks: CHECKS.filter(c => c.run === run),
  };
}

async function writeDisputeEvidence(runTag: string, m: any, order: any, K: any, ev: any): Promise<string[]> {
  const vr = await fetch(`${VURL}/verdicts/${K.body.verdictId}`);
  const verdict = await vr.json();
  const dispute: any = await stripe.disputes.retrieve(ev.object_id);
  const pkg = {
    note: 'Stripe test mode, test cards, no real money; verifier runs at the merchant, not at the issuer. Generated only — NOT submitted to Stripe.',
    dispute: { id: dispute.id, reason: dispute.reason, amount: dispute.amount, currency: dispute.currency, charge: dispute.charge, paymentIntent: dispute.payment_intent, status: dispute.status },
    mandate: { mandateId: m.mandate.mandateId, mandateHash: m.mandateHash, signature: m.signature, principalPubkey: m.mandate.principal.pubkey, constraints: m.mandate.constraints, validFrom: m.mandate.validFrom, validUntil: m.mandate.validUntil },
    order: { orderId: order.orderId, merchant: order.merchant, items: order.items, total: order.total, currency: order.currency, merchantPubkey: order.merchantPubkey, cartSignature: order.cartSignature },
    attestation: K.att,
    verdict: { ...verdict, verifierPubkey: K.body.verifierPubkey },
  };
  mkdirSync(join(ROOT, 'docs/evidence'), { recursive: true });
  const base = join(ROOT, 'docs/evidence', `dispute-${runTag}`);
  writeFileSync(`${base}.json`, JSON.stringify(pkg, null, 2));
  const txt = [
    `DISPUTE EVIDENCE — ${dispute.id} (Stripe TEST MODE, no real money)`, '',
    `Charge ${dispute.charge}, PaymentIntent ${dispute.payment_intent}, amount ${dispute.amount} ${String(dispute.currency).toUpperCase()}, reason: ${dispute.reason}`, '',
    '1. Authorization by the cardholder (principal)',
    `   Mandate ${m.mandate.mandateId}, signed Ed25519 by principal ${m.mandate.principal.pubkey}.`,
    `   Mandate hash ${m.mandateHash}. Allowed: merchants ${m.mandate.constraints.merchants?.join(', ')}, categories ${m.mandate.constraints.categories?.join(', ')}, max ${m.mandate.constraints.maxPerOrder} per order, ${m.mandate.constraints.maxTotal} total (cent, EUR), valid until ${new Date(m.mandate.validUntil * 1000).toISOString()}.`,
    `   One-time card authorization: card saved via SetupIntent for off-session use (in production: issuer SCA at this step).`, '',
    '2. The purchase', `   Order ${order.orderId} at ${order.merchant}: ${order.items.map((i: any) => `${i.qty}× ${i.sku} (${i.category}) à ${i.unitPrice}`).join('; ')}, total ${order.total} EUR cent.`,
    `   Agent ${K.att.attestation.agentPubkey} attested the order (attestation hash ${K.att.attestationHash}).`, '',
    '3. Independent check before payment', `   Verdict #${K.body.verdictId}: ${K.body.decision}, liability ${K.body.liability}, signed by verifier ${K.body.verifierPubkey} at ${K.body.verdictTs}.`,
    `   Signature: ${K.body.verdictSignature}`, '',
    'Generated automatically; not submitted to Stripe.',
  ].join('\n');
  writeFileSync(`${base}.txt`, txt);
  return [`docs/evidence/dispute-${runTag}.json`, `docs/evidence/dispute-${runTag}.txt`];
}

// ── Stats + reports ──
function pct(xs: number[], p: number) { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]; }
function stats(xs: number[]) { const r = (v: number | null) => v === null ? null : Math.round(v * 10) / 10; return { n: xs.length, p50: r(pct(xs, 50)), p95: r(pct(xs, 95)), p99: r(pct(xs, 99)), max: r(xs.length ? Math.max(...xs) : null) }; }

async function main() {
  log(`Stripe API version ${STRIPE_API_VERSION}; key prefix ${STRIPE_KEY.slice(0, 8)}…`);
  const account: any = await stripe.accounts.retrieve();
  const accountId = account.id;
  log(`Account ${accountId}`);
  WHSEC = execFileSync('stripe', ['listen', '--print-secret', '--api-key', STRIPE_KEY]).toString().trim();
  if (!WHSEC.startsWith('whsec_')) throw new Error('could not get webhook secret from stripe CLI');
  await start('stripe-listen', 'stripe', ['listen', '--api-key', STRIPE_KEY, '--forward-to', `${AURL}/stripe/webhook`,
    '--events', 'payment_intent.succeeded,payment_intent.processing,payment_intent.payment_failed,charge.refunded,charge.dispute.created'], HERE, {}, /Ready!/);
  const cliVersion = execFileSync('stripe', ['version']).toString().split('\n')[0].trim();
  await pool.query(readFileSync(join(ROOT, 'services/verifier/src/schema.sql'), 'utf8'));
  await pool.query(readFileSync(join(ROOT, 'apps/shop/src/stripe-schema.sql'), 'utf8'));
  const { buyers, notes } = await ensureBuyers();
  log(`buyers ready (${Object.keys(buyers).join(', ')})`);

  const runs = [];
  for (let i = 1; i <= RUNS; i++) runs.push(await oneRun(i, buyers));
  await stop('stripe-listen');

  const enforceOrders = ORDERS.filter(o => o.mode === 'enforce' && o.verifierMs != null);
  const paidEnforce = enforceOrders.filter(o => o.paymentIntentId);
  const date = new Date().toISOString().slice(0, 10);
  const evidence = {
    disclaimer: 'Stripe test mode, test cards, no real money; verifier runs at the merchant, not at the issuer.',
    generatedAt: new Date().toISOString(),
    stripe: { apiVersion: STRIPE_API_VERSION, accountId, livemode: false, cli: cliVersion, node: 'stripe@23.2.0' },
    verifier: { pubkey: VERIFIER_PUBKEY, failMode: 'closed (enforce runs)', requireDb: true, merchantRegistry: { 'north7.ai': bs58.encode(MERCHANT_KEYS.shopA.publicKey), 'gadgets.example': bs58.encode(MERCHANT_KEYS.shopB.publicKey) } },
    participants: { principalPubkey: principal.pubkey, agentPubkey: agent.pubkey },
    setup: { buyers: Object.fromEntries(Object.entries(buyers).map(([k, v]) => [k, { customer: v.customer, setupIntent: v.setupIntent, status: v.status, testCard: v.testCard }])), notes,
      oneTimeApproval: 'Card saved once per test customer via SetupIntent (usage=off_session). In production the issuer SCA happens at this step.' },
    metrics: {
      verifierLatencyMs: stats(enforceOrders.map(o => o.verifierMs!)),
      totalLatencyToPaymentIntentMs: stats(paidEnforce.map(o => o.totalMs!)),
      revokeToFirstRejectMs: runs.map(r => Math.round(r.revokeToFirstRejectMs * 10) / 10),
      verifierBreakdownMs: Object.fromEntries(['connect', 'lockRead', 'read', 'verify', 'sign', 'write', 'total', 'handler'].map(k => [k, stats(ORDERS.filter(o => o.verifierTimings && o.verifierTimings[k] != null).map(o => o.verifierTimings![k]))])
        .concat([['network', stats(ORDERS.filter(o => o.networkMs != null).map(o => o.networkMs!))]])),
      verdicts: runs.reduce((s, r) => s + r.counts.verdicts, 0),
      paymentIntents: runs.reduce((s, r) => s + r.counts.paymentIntents, 0),
      enforcePaymentIntents: runs.reduce((s, r) => s + r.counts.enforcePaymentIntents, 0),
      deviations: runs.reduce((s, r) => s + r.deviations.length, 0),
      checksPassed: CHECKS.filter(c => c.pass).length, checksTotal: CHECKS.length,
    },
    runs,
  };
  const base = `live-test-stripe-sandbox-${date}${TAG ? '-' + TAG : ''}`;
  const jsonPath = join(ROOT, 'docs', `${base}.json`);
  writeFileSync(jsonPath, JSON.stringify(evidence, null, 2));
  writeFileSync(join(ROOT, 'docs', `${base}.md`), renderMd(evidence));
  log(`evidence: ${jsonPath}`);
  log(`checks ${evidence.metrics.checksPassed}/${evidence.metrics.checksTotal}, deviations ${evidence.metrics.deviations}`);
  await pool.end();
  process.exit(evidence.metrics.checksPassed === evidence.metrics.checksTotal ? 0 : 1);
}

function renderMd(e: any): string {
  const yn = (b: boolean) => (b ? 'ja' : 'nein');
  const r1 = e.runs[0];
  const allBase = (k: string) => e.runs.every((r: any) => (k === 'F' ? r.baseline.F.charged === 0 : r.baseline[k].blocked));
  const lines: string[] = [];
  lines.push(`# Fivefield Stripe sandbox live test — ${e.generatedAt.slice(0, 10)}`, '');
  lines.push(`> **${e.disclaimer}**`, '');
  lines.push('## Setup', '');
  lines.push(`- Stripe API version: \`${e.stripe.apiVersion}\` (stripe-node 23.2.0, pinned in \`apps/shop/src/stripe-guard.ts\`)`);
  lines.push(`- Account: \`${e.stripe.accountId}\`, livemode false; ${e.stripe.cli}`);
  lines.push(`- Verifier pubkey: \`${e.verifier.pubkey}\`, fail mode closed, DB required (no in-memory fallback)`);
  lines.push(`- One-time approval: ${e.setup.oneTimeApproval}`);
  for (const n of e.setup.notes) lines.push(`- Note: ${n}`);
  lines.push('', `## Result: ${e.metrics.checksPassed}/${e.metrics.checksTotal} checks passed, ${e.runs.length} complete runs, deviations ${e.metrics.deviations}`, '');
  lines.push('| Run | Step | Check | Expected | Actual | |', '|---|---|---|---|---|---|');
  for (const r of e.runs) for (const c of r.checks) lines.push(`| ${c.run} | ${c.step} | ${c.name} | \`${JSON.stringify(c.expected)}\` | \`${JSON.stringify(c.actual)}\` | ${c.pass ? '✅' : '❌'} |`);
  lines.push('', '## Measurements', '');
  const m = e.metrics;
  lines.push('| Metric | n | p50 ms | p95 ms | max ms |', '|---|---|---|---|---|');
  lines.push(`| Verifier latency (shop → verifier → shop) | ${m.verifierLatencyMs.n} | ${m.verifierLatencyMs.p50} | ${m.verifierLatencyMs.p95} | ${m.verifierLatencyMs.max} |`);
  lines.push(`| Total until PaymentIntent returned | ${m.totalLatencyToPaymentIntentMs.n} | ${m.totalLatencyToPaymentIntentMs.p50} | ${m.totalLatencyToPaymentIntentMs.p95} | ${m.totalLatencyToPaymentIntentMs.max} |`);
  if (m.verifierBreakdownMs) {
    lines.push('', 'Verifier time by phase (inside the verifier; network = shop-measured round trip − verifier handler time):', '', '| Phase | n | p50 ms | p95 ms | p99 ms | max ms |', '|---|---|---|---|---|---|');
    for (const [k, v] of Object.entries<any>(m.verifierBreakdownMs)) lines.push(`| ${k} | ${v.n} | ${v.p50} | ${v.p95} | ${v.p99} | ${v.max} |`);
  }
  lines.push('', `- Revoke response → first rejected order: ${m.revokeToFirstRejectMs.join(' ms, ')} ms`);
  lines.push(`- Verdicts: ${m.verdicts}; PaymentIntents: ${m.paymentIntents} (enforce mode: ${m.enforcePaymentIntents}); PaymentIntents without APPROVE in enforce mode: **${m.deviations}**`);
  lines.push(`- Shadow mode: ${e.runs.map((r: any) => `${r.shadow.wouldHaveBeenRejected}/${r.shadow.orders}`).join(', ')} payments would have been rejected`);
  lines.push('', '## Comparison: without Fivefield vs. with Fivefield', '');
  lines.push('Baseline = same shop, verifier off, shop-wide static limit of 500 cent per order (measured). Radar column = what the Stripe docs say; custom Radar rules cannot be created via API and were **not tested**.', '');
  lines.push('| Scenario | without Fivefield (measured) | Stripe Radar custom rules (docs, not tested) | with Fivefield (measured) |', '|---|---|---|---|');
  const withFF = (step: string) => e.runs.every((r: any) => r.checks.filter((c: any) => c.step === step).every((c: any) => c.pass));
  lines.push(`| B amount over order limit | ${yn(allBase('B'))} (static shop limit catches it, but one limit for all buyers) | possible with a rule on amount (Radar Plus/Pro), also global, not per mandate | ${yn(withFF('B'))} |`);
  lines.push(`| C wrong category | ${yn(allBase('C'))} | only if the shop writes the category into metadata and a rule \`::category::\` exists (Plus/Pro); global, not per principal | ${yn(withFF('C'))} |`);
  lines.push(`| D wrong merchant | ${yn(allBase('D'))} | no: each merchant's Stripe sees only its own payments and not the principal's allowed merchants | ${yn(withFF('D'))} |`);
  lines.push(`| F budget under parallel orders | ${yn(allBase('F'))} (${e.runs.map((r: any) => `${r.baseline.F.charged}/5 charged`).join(', ')}) | velocity attributes exist (e.g. total_charges_per_customer_hourly, excludes the current payment); atomicity under parallel requests not documented | ${yn(withFF('F'))} |`);
  lines.push(`| G revocation | ${yn(allBase('G'))} | no principal-side revocation; merchant could detach the card or issuer could block it (not tested) | ${yn(withFF('G'))} |`);
  lines.push('', 'Where Stripe alone suffices: a single global amount cap (B) needs no Fivefield.', '');
  lines.push('## IDs (run 1; all runs in the JSON)', '');
  lines.push('| Verdict | Decision | Liability | Violations | Signature |', '|---|---|---|---|---|');
  for (const v of r1.verdicts) lines.push(`| ${v.verdictId} | ${v.decision} | ${v.liability} | ${(v.violations ?? []).map((x: any) => x.code).join(', ')} | \`${String(v.verdictSignature).slice(0, 16)}…\` |`);
  lines.push('', '| PaymentIntent | Amount | Status | Mode | Verdict | VerdictId |', '|---|---|---|---|---|---|');
  for (const p of r1.paymentIntents) lines.push(`| \`${p.id}\` | ${p.amount} ${p.currency} | ${p.status} | ${p.metadata.mode} | ${p.metadata.verdict} | ${p.metadata.verdictId ?? '-'} |`);
  lines.push('', '| Event | Type | Verdict | PaymentIntent | Ledger |', '|---|---|---|---|---|');
  for (const x of r1.stripeEvents) lines.push(`| \`${x.event_id}\` | ${x.type} | ${x.verdict_id ?? '-'} | \`${x.payment_intent_id}\` | ${x.ledger_action ?? ''} |`);
  lines.push('', `Dispute evidence (generated, not submitted): ${e.runs.flatMap((r: any) => r.disputeEvidenceFiles).join(', ') || 'none'}`);
  lines.push('', 'Verify: `npx tsx scripts/verify-evidence-stripe.mts docs/<this file>.json` (signatures; with STRIPE_SECRET_KEY=sk_test_… also re-reads every PaymentIntent).');
  return lines.join('\n') + '\n';
}

main().catch(async (err) => {
  console.error('FATAL', err);
  for (const n of [...procs.keys()]) await stop(n);
  process.exit(2);
});
