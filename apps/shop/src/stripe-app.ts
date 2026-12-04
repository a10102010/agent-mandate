/**
 * Stripe checkout for agent orders, with the Fivefield verifier in front of the payment.
 *
 *   POST /cart             merchant signs the cart (EUR)
 *   POST /checkout/agent   X-Mandate + X-Attestation + body { order, buyer }
 *                          → verifier → only on APPROVE: stripe.paymentIntents.create
 *   POST /stripe/webhook   payment_intent.succeeded | payment_intent.payment_failed |
 *                          charge.refunded | charge.dispute.created → stripe_events
 *
 * Modes:
 *   enforce (default)  no PaymentIntent without APPROVE
 *   shadow             every order goes to Stripe, the verdict is only recorded
 *   off                no verifier at all (baseline: only the shop's own amount limit)
 * FAIL_MODE closed (default): verifier unreachable → 503, no PaymentIntent.
 * FAIL_MODE open is only accepted together with shadow mode.
 */

import express, { type Request, type Response } from 'express';
import type pg from 'pg';
import { signCart, type KeyPair, type Order, type SignedOrder } from 'agent-mandate-sdk';
import { assertNotLive } from './stripe-guard.js';

export type ShopMode = 'enforce' | 'shadow' | 'off';
export type FailMode = 'closed' | 'open';

export interface CatalogItem { sku: string; name: string; unitPrice: number; category: string }
export interface Buyer { customer: string; paymentMethod: string }

/** The subset of the Stripe client this module uses (lets CI inject a fake). */
export interface StripeLike {
  paymentIntents: {
    create(params: Record<string, unknown>, opts?: { idempotencyKey?: string }): Promise<any>;
  };
}
export interface WebhookVerifier {
  constructEvent(payload: Buffer | string, header: string, secret: string): any;
}

export interface StripeShopConfig {
  stripe: StripeLike;
  webhooks: WebhookVerifier;
  webhookSecret: string;
  pool: pg.Pool;
  merchantId: string;
  merchantKey: KeyPair;
  verifierUrl: string;
  merchantApiKey: string;           // shared secret for verifier /release
  buyers: Record<string, Buyer>;
  catalog?: CatalogItem[];
  mode?: ShopMode;
  failMode?: FailMode;
  verifierTimeoutMs?: number;
  maxOrderAmount?: number;          // shop-side static limit, used in mode=off (baseline)
  runTag?: string;                  // copied into PaymentIntent metadata.runId
  log?: (event: Record<string, unknown>) => void;
}

export const DEFAULT_CATALOG: CatalogItem[] = [
  { sku: 'credits-100', name: '100 API credits', unitPrice: 100, category: 'api_credits' },
  { sku: 'usb-key', name: 'USB security key', unitPrice: 200, category: 'hardware' },
];

const LIABILITY_MODEL = 'mandate-scope-v1';

/** Exact PaymentIntent params. Exported so the live test can prove Stripe idempotency (scenario E). */
export function buildPaymentIntentParams(o: {
  amount: number; currency: string; buyer: Buyer; metadata: Record<string, string>; idempotencyKey: string; description?: string;
}): [Record<string, unknown>, { idempotencyKey: string }] {
  return [
    {
      amount: o.amount,
      currency: o.currency.toLowerCase(),
      customer: o.buyer.customer,
      payment_method: o.buyer.paymentMethod,
      off_session: true,
      confirm: true,
      // Planner/docs: automatic payment methods; redirects are impossible off-session
      // (no customer present), so they are disabled and no return_url is needed.
      automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
      metadata: o.metadata,
      ...(o.description ? { description: o.description } : {}),
    },
    { idempotencyKey: o.idempotencyKey },
  ];
}

function b64json(h: string | undefined): any {
  if (!h) return undefined;
  return JSON.parse(Buffer.from(h, 'base64').toString('utf8'));
}

export async function ensureStripeSchema(pool: pg.Pool, sql: string): Promise<void> {
  await pool.query(sql);
}

export function createStripeShopApp(cfg: StripeShopConfig) {
  const mode: ShopMode = cfg.mode ?? 'enforce';
  const failMode: FailMode = cfg.failMode ?? 'closed';
  if (failMode === 'open' && mode !== 'shadow') {
    throw new Error('FAIL_MODE=open is only allowed in shadow mode');
  }
  const catalog = cfg.catalog ?? DEFAULT_CATALOG;
  const timeoutMs = cfg.verifierTimeoutMs ?? 3000;
  const log = cfg.log ?? ((e) => console.log(JSON.stringify({ svc: 'shop', ...e })));
  const app = express();

  // ── Webhook (raw body, must be registered before express.json) ──
  app.post('/stripe/webhook', express.raw({ type: '*/*' }), async (req: Request, res: Response) => {
    let event: any;
    try {
      event = cfg.webhooks.constructEvent(req.body as Buffer, req.headers['stripe-signature'] as string, cfg.webhookSecret);
    } catch (err) {
      log({ ev: 'webhook_sig_invalid', error: (err as Error).message });
      return res.status(400).json({ error: 'Invalid signature' });
    }
    if (event.livemode) {
      log({ ev: 'webhook_livemode_rejected', id: event.id });
      return res.status(400).json({ error: 'livemode event rejected' });
    }
    try {
      res.json(await handleEvent(event));
    } catch (err) {
      log({ ev: 'webhook_error', id: event.id, error: (err as Error).message });
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.use(express.json());

  async function verdictForPi(piId: string | null | undefined, metadata?: Record<string, string>): Promise<number | null> {
    if (metadata?.verdictId) return Number(metadata.verdictId);
    if (!piId) return null;
    const r = await cfg.pool.query('SELECT verdict_id FROM stripe_payments WHERE payment_intent_id = $1', [piId]);
    return r.rowCount ? r.rows[0].verdict_id : null;
  }

  async function release(verdictId: number, kind: 'RELEASE_PAYMENT_FAILED' | 'RELEASE_REFUND', ref: string, amount?: number) {
    const r = await fetch(`${cfg.verifierUrl}/verdicts/${verdictId}/release`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-merchant-key': cfg.merchantApiKey },
      body: JSON.stringify({ kind, ref, amount }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await r.json();
    if (!r.ok) throw new Error(`release failed ${r.status}: ${JSON.stringify(body)}`);
    return body;
  }

  async function handleEvent(event: any): Promise<Record<string, unknown>> {
    const obj = event.data?.object ?? {};
    let piId: string | null = null;
    let verdictId: number | null = null;
    let amount: number | null = null;

    switch (event.type) {
      case 'payment_intent.succeeded':
      case 'payment_intent.processing':
      case 'payment_intent.payment_failed':
        piId = obj.id; amount = obj.amount;
        verdictId = await verdictForPi(piId, obj.metadata);
        break;
      case 'charge.refunded':
        piId = typeof obj.payment_intent === 'string' ? obj.payment_intent : obj.payment_intent?.id ?? null;
        amount = obj.amount_refunded;
        verdictId = await verdictForPi(piId, obj.metadata);
        break;
      case 'charge.dispute.created':
        piId = typeof obj.payment_intent === 'string' ? obj.payment_intent : obj.payment_intent?.id ?? null;
        amount = obj.amount;
        verdictId = await verdictForPi(piId);
        break;
      default:
        return { ignored: event.type };
    }

    // Previous refunded amount for this charge (charge.refunded carries the cumulative amount).
    let prevRefunded = 0;
    if (event.type === 'charge.refunded') {
      const p = await cfg.pool.query(
        "SELECT COALESCE(MAX(amount), 0) AS m FROM stripe_events WHERE type = 'charge.refunded' AND object_id = $1", [obj.id]);
      prevRefunded = Number(p.rows[0].m);
    }

    const ins = await cfg.pool.query(
      `INSERT INTO stripe_events (event_id, type, verdict_id, payment_intent_id, object_id, amount, stripe_created, payload)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (event_id) DO NOTHING`,
      [event.id, event.type, verdictId, piId, obj.id, amount, event.created ?? null, JSON.stringify(event)],
    );
    if (ins.rowCount === 0) return { duplicate: true, eventId: event.id };

    let ledgerAction = 'none';
    let ledger: unknown = null;
    if (piId) {
      const status = event.type === 'payment_intent.succeeded' ? 'succeeded'
        : event.type === 'payment_intent.processing' ? 'processing'
        : event.type === 'payment_intent.payment_failed' ? 'failed'
        : event.type === 'charge.refunded' ? 'refunded' : 'disputed';
      await cfg.pool.query('UPDATE stripe_payments SET status = $2 WHERE payment_intent_id = $1', [piId, status]);
    }
    if (verdictId !== null) {
      if (event.type === 'payment_intent.payment_failed') {
        ledger = await release(verdictId, 'RELEASE_PAYMENT_FAILED', piId!);
        ledgerAction = 'RELEASE_PAYMENT_FAILED';
      } else if (event.type === 'charge.refunded') {
        const delta = (amount ?? 0) - prevRefunded;
        if (delta > 0) {
          ledger = await release(verdictId, 'RELEASE_REFUND', `${obj.id}:${amount}`, delta);
          ledgerAction = 'RELEASE_REFUND';
        }
      }
    }
    await cfg.pool.query('UPDATE stripe_events SET ledger_action = $2 WHERE event_id = $1', [event.id, ledgerAction]);
    log({ ev: 'webhook', type: event.type, eventId: event.id, verdictId, piId, ledgerAction });
    return { eventId: event.id, type: event.type, verdictId, paymentIntentId: piId, ledgerAction, ledger };
  }

  // ── Catalog / cart ──
  app.get('/catalog', (_req, res) => res.json({ merchant: cfg.merchantId, currency: 'EUR', products: catalog }));
  app.get('/merchant/pubkey', (_req, res) => res.json({ merchant: cfg.merchantId, pubkey: cfg.merchantKey.pubkey }));
  app.get('/config', (_req, res) => res.json({ mode, failMode, merchant: cfg.merchantId }));

  app.post('/cart', async (req, res) => {
    try {
      const { orderId, items } = req.body as { orderId: string; items: Array<{ sku: string; qty: number }> };
      if (!orderId || !items?.length) return res.status(400).json({ error: 'Missing orderId or items' });
      const orderItems = items.map(i => {
        const p = catalog.find(c => c.sku === i.sku);
        if (!p) throw new Error(`Unknown SKU: ${i.sku}`);
        if (!Number.isSafeInteger(i.qty) || i.qty < 1) throw new Error('Invalid qty');
        return { sku: p.sku, category: p.category, unitPrice: p.unitPrice, qty: i.qty };
      });
      const order: Order = {
        orderId, merchant: cfg.merchantId, currency: 'EUR', items: orderItems,
        total: orderItems.reduce((s, i) => s + i.unitPrice * i.qty, 0), createdAt: Math.floor(Date.now() / 1000),
      };
      res.json({ signedOrder: await signCart(order, cfg.merchantKey) });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // ── Agent checkout ──
  app.post('/checkout/agent', async (req, res) => {
    const t0 = performance.now();
    let signedMandate: any, signedAttestation: any;
    const order = req.body?.order as SignedOrder | undefined;
    const buyerName: string = req.body?.buyer ?? 'default';
    // optional labels for test runs (shown in the Stripe dashboard); sanitized, never trusted for decisions
    const clean = (v: unknown) => (typeof v === 'string' || typeof v === 'number') ? String(v).replace(/[^\w .:-]/g, '').slice(0, 40) : undefined;
    const labelRun = clean(req.body?.run);
    const labelScenario = clean(req.body?.scenario);
    try {
      signedMandate = b64json(req.headers['x-mandate'] as string)?.signedMandate;
      signedAttestation = b64json(req.headers['x-attestation'] as string);
    } catch {
      return res.status(400).json({ error: 'Malformed X-Mandate or X-Attestation header' });
    }
    if (!order) return res.status(400).json({ error: 'Missing order' });
    // Merchant-side sanity: only orders this shop signed, in EUR, with a known buyer.
    if (order.merchantPubkey !== cfg.merchantKey.pubkey || order.merchant !== cfg.merchantId) {
      return res.status(400).json({ error: 'Order was not signed by this merchant' });
    }
    if (order.currency !== 'EUR') return res.status(400).json({ error: 'Only EUR' });
    const buyer = cfg.buyers[buyerName];
    if (!buyer) return res.status(400).json({ error: `Unknown buyer ${buyerName}` });

    // ── Verifier ──
    let verdict: any = null;
    let verifierMs: number | null = null;
    let verifierUnavailable = false;
    if (mode !== 'off') {
      if (!signedMandate || !signedAttestation) {
        return res.status(402).json({ error: 'Missing X-Mandate and/or X-Attestation headers', decision: 'REJECT', liability: 'NONE' });
      }
      const tv = performance.now();
      try {
        const r = await fetch(`${cfg.verifierUrl}/verify`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ signedMandate, signedOrder: order, signedAttestation }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const body = await r.json().catch(() => ({}));
        if ((r.status === 200 || r.status === 402) && (body.decision === 'APPROVE' || body.decision === 'REJECT')) verdict = body;
        else verifierUnavailable = true;
      } catch {
        verifierUnavailable = true;
      }
      verifierMs = performance.now() - tv;
    } else if (cfg.maxOrderAmount !== undefined && order.total > cfg.maxOrderAmount) {
      log({ ev: 'shop_limit_reject', orderId: order.orderId, total: order.total });
      return res.status(402).json({ decision: 'REJECT', reason: 'SHOP_MAX_ORDER_AMOUNT', mode });
    }

    const verdictOut = verdict && {
      verdictId: verdict.verdictId, decision: verdict.decision, liability: verdict.liability,
      violations: verdict.violations, remainingBudget: verdict.remainingBudget,
      verdictSignature: verdict.verdictSignature, verdictTs: verdict.verdictTs, verifierPubkey: verdict.verifierPubkey,
      mandateHash: verdict.mandateHash, orderHash: verdict.orderHash, attestationHash: verdict.attestationHash,
      ...(verdict.wildcard ? { wildcard: verdict.wildcard } : {}),
    };
    const verifierTimings = verdict?.timings;

    if (verifierUnavailable && failMode === 'closed') {
      log({ ev: 'verifier_unavailable', orderId: order.orderId, failMode });
      return res.status(503).json({ error: 'VERIFIER_UNAVAILABLE', failMode, timings: { verifierMs, totalMs: performance.now() - t0 } });
    }
    if (verdict && verdict.decision === 'REJECT' && mode === 'enforce') {
      log({ ev: 'reject', orderId: order.orderId, verdictId: verdict.verdictId, violations: verdict.violations });
      return res.status(402).json({ ...verdictOut, mode, timings: { verifierMs, verifierTimings, totalMs: performance.now() - t0 } });
    }

    // ── Stripe ──
    const verdictLabel = verifierUnavailable ? 'unavailable' : verdict ? verdict.decision : 'none';
    const attestationHash: string = signedAttestation?.attestationHash ?? `off:${order.orderId}`;
    const metadata: Record<string, string> = {
      verdict: verdictLabel,
      mode,
      liabilityModel: LIABILITY_MODEL,
      merchant: cfg.merchantId,
      orderId: order.orderId,
      ...(signedMandate?.mandateHash ? { mandateHash: signedMandate.mandateHash } : {}),
      ...(signedAttestation?.attestationHash ? { attestationHash: signedAttestation.attestationHash } : {}),
      ...(verdict ? { verdictId: String(verdict.verdictId), verifierPubkey: String(verdict.verifierPubkey ?? '') } : {}),
      ...(cfg.runTag ? { runId: cfg.runTag } : {}),
      ...(labelRun ? { run: labelRun } : {}),
      ...(labelScenario ? { scenario: labelScenario } : {}),
      ...(verdict?.wildcard ? { wildcard: [verdict.wildcard.merchant && 'merchant', verdict.wildcard.category && 'category'].filter(Boolean).join(',') || 'none' } : {}),
    };
    const description = `Fivefield ${mode} · run ${labelRun ?? '-'} · ${labelScenario ?? '-'} · verdict ${verdict ? `${verdict.verdictId} ${verdict.decision}` : verdictLabel}`;
    const [params, opts] = buildPaymentIntentParams({
      amount: order.total, currency: order.currency, buyer, metadata, idempotencyKey: attestationHash, description,
    });

    const ts = performance.now();
    let pi: any;
    try {
      pi = await cfg.stripe.paymentIntents.create(params, opts);
      assertNotLive(pi, 'PaymentIntent');
    } catch (err: any) {
      const stripeMs = performance.now() - ts;
      const failedPi = err?.payment_intent ?? err?.raw?.payment_intent;
      if (err?.type === 'StripeCardError' && failedPi?.id) {
        await recordPayment(failedPi.id, verdict, signedMandate, attestationHash, order, mode, verdictLabel, 'failed');
        let ledger: unknown = null;
        if (verdict?.decision === 'APPROVE') {
          ledger = await release(verdict.verdictId, 'RELEASE_PAYMENT_FAILED', failedPi.id).catch(e => ({ error: e.message }));
        }
        log({ ev: 'stripe_declined', orderId: order.orderId, verdictId: verdict?.verdictId, pi: failedPi.id, code: err.code, declineCode: err.decline_code });
        return res.status(402).json({
          ...(verdictOut ?? {}), mode, verdictLabel,
          payment: { status: 'failed', paymentIntentId: failedPi.id, code: err.code, declineCode: err.decline_code },
          ledger, timings: { verifierMs, verifierTimings, stripeMs, totalMs: performance.now() - t0 },
        });
      }
      log({ ev: 'stripe_error', orderId: order.orderId, verdictId: verdict?.verdictId, error: err?.message });
      // Unknown payment state: no release (a retry with the same idempotency key is safe).
      return res.status(502).json({ error: 'STRIPE_ERROR', detail: err?.message, ...(verdictOut ?? {}), mode });
    }
    const stripeMs = performance.now() - ts;
    await recordPayment(pi.id, verdict, signedMandate, attestationHash, order, mode, verdictLabel, pi.status);
    log({ ev: 'paid', orderId: order.orderId, verdictId: verdict?.verdictId, pi: pi.id, status: pi.status, mode, verdict: verdictLabel });
    res.json({
      ...(verdictOut ?? {}), mode, verdictLabel,
      payment: { status: pi.status, paymentIntentId: pi.id, amount: pi.amount, currency: pi.currency },
      timings: { verifierMs, verifierTimings, stripeMs, totalMs: performance.now() - t0 },
    });
  });

  async function recordPayment(piId: string, verdict: any, signedMandate: any, attestationHash: string, order: SignedOrder, m: ShopMode, label: string, status: string) {
    await cfg.pool.query(
      `INSERT INTO stripe_payments (payment_intent_id, verdict_id, attestation_hash, mandate_hash, amount, currency, mode, verdict_decision, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (payment_intent_id) DO NOTHING`,
      [piId, verdict?.verdictId ?? null, attestationHash, signedMandate?.mandateHash ?? null, order.total, order.currency, m, label, status],
    );
  }

  return app;
}
