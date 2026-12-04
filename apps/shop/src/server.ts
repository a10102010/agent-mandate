/**
 * Demo Shop — sells API credits under mandate.
 *
 * GET  /catalog     — product list
 * POST /cart        — sign a cart (merchant signs with signCart)
 * POST /pay         — behind verifier middleware, delivers credit receipt on APPROVE
 *                     Idempotent: attestationHash prevents double-credit
 */

import express from 'express';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import {
  generateEd25519KeyPair,
  signCart,
  type Order,
  type KeyPair,
} from 'agent-mandate-sdk';

const app = express();
app.use(express.json());

let merchantKeyPair: KeyPair | null = null;

function getMerchantKey(): KeyPair {
  if (!merchantKeyPair && process.env.MERCHANT_SECRET_KEY) {
    // Fixed cart-signing key (registered in the verifier's merchant registry).
    const kp = nacl.sign.keyPair.fromSecretKey(bs58.decode(process.env.MERCHANT_SECRET_KEY));
    merchantKeyPair = { scheme: 'ed25519', pubkey: bs58.encode(kp.publicKey), secretKey: kp.secretKey } as KeyPair;
    console.log(`[shop] Merchant key (fixed): ${merchantKeyPair.pubkey}`);
  }
  if (!merchantKeyPair) {
    merchantKeyPair = generateEd25519KeyPair();
    console.log(`[shop] Merchant key: ${merchantKeyPair.pubkey}`);
  }
  return merchantKeyPair;
}

export function setMerchantKey(kp: KeyPair): void {
  merchantKeyPair = kp;
}

// Credit fulfillment tracking (idempotent by attestationHash)
const fulfilledOrders = new Map<string, { creditedAt: string; verdictId?: number }>();

// N7 API config for real credit fulfillment
const N7_API_URL = process.env.N7_API_URL ?? '';
const N7_ADMIN_TOKEN = process.env.N7_ADMIN_TOKEN ?? '';
const MOCK_CREDITS = !N7_API_URL || !N7_ADMIN_TOKEN;

const CATALOG = [
  { sku: 'credits-1000', name: '1,000 API Credits', unitPrice: 1000, currency: 'USD', category: 'api-credits', credits: 1000 },
  { sku: 'credits-5000', name: '5,000 API Credits', unitPrice: 4500, currency: 'USD', category: 'api-credits', credits: 5000 },
];

app.get('/catalog', (_req, res) => {
  res.json({ merchant: 'north7.ai', products: CATALOG });
});

app.post('/cart', async (req, res) => {
  try {
    const { orderId, items } = req.body as { orderId: string; items: Array<{ sku: string; qty: number }> };
    if (!orderId || !items?.length) {
      return res.status(400).json({ error: 'Missing orderId or items' });
    }

    const orderItems = items.map(i => {
      const product = CATALOG.find(p => p.sku === i.sku);
      if (!product) throw new Error(`Unknown SKU: ${i.sku}`);
      return { sku: product.sku, category: product.category, unitPrice: product.unitPrice, qty: i.qty };
    });

    const total = orderItems.reduce((s, i) => s + i.unitPrice * i.qty, 0);

    const order: Order = {
      orderId,
      merchant: 'north7.ai',
      currency: 'USD',
      items: orderItems,
      total,
      createdAt: Math.floor(Date.now() / 1000),
    };

    const signedOrder = await signCart(order, getMerchantKey());
    res.json({ signedOrder });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

/**
 * POST /pay — fulfills credit order after mandate verification.
 *
 * When behind verifier middleware: req.verdict exists.
 * Idempotent: if attestationHash already fulfilled, return same receipt.
 */
app.post('/pay', async (req, res) => {
  const verdict = (req as any).verdict;
  if (!verdict) {
    return res.status(402).json({ error: 'No mandate verification — use verifier middleware' });
  }

  const attestationHash = verdict.attestationHash;

  // Idempotent check
  const existing = fulfilledOrders.get(attestationHash);
  if (existing) {
    return res.json({
      receipt: { status: 'ALREADY_CREDITED', ...existing, attestationHash },
    });
  }

  // Calculate total credits from order items
  const order = req.body?.signedOrder ?? {};
  let totalCredits = 0;
  for (const item of (order.items ?? [])) {
    const product = CATALOG.find(p => p.sku === item.sku);
    if (product) totalCredits += product.credits * (item.qty ?? 1);
  }

  // Credit the API key (if real N7 API available)
  let creditResult: any = { mock: true };
  if (!MOCK_CREDITS && totalCredits > 0) {
    try {
      // Need the buyer's API key — passed in X-Buyer-Key header or body
      const buyerKey = req.headers['x-buyer-key'] as string ?? req.body?.buyerApiKey;
      if (buyerKey) {
        const creditRes = await fetch(
          `${N7_API_URL}/v1/admin/credits?api_key=${encodeURIComponent(buyerKey)}&amount=${totalCredits}`,
          {
            method: 'POST',
            headers: { 'X-Admin-Token': N7_ADMIN_TOKEN },
          },
        );
        creditResult = await creditRes.json();
      } else {
        creditResult = { note: 'No buyer API key provided, credits not applied' };
      }
    } catch (err) {
      creditResult = { error: (err as Error).message };
    }
  }

  const receipt = {
    status: 'CREDITED',
    mandateHash: verdict.mandateHash,
    orderHash: verdict.orderHash,
    attestationHash,
    remainingBudget: verdict.remainingBudget,
    totalCredits,
    creditResult,
    creditedAt: new Date().toISOString(),
  };

  fulfilledOrders.set(attestationHash, { creditedAt: receipt.creditedAt, verdictId: (req as any).verdictId });

  res.json({ receipt });
});

// ── Public live demo (north7.ai/mandate.html#demo) ──
// Carts for the demo are signed here, server-side, with the demo merchants' keys
// (registered in the verifier's merchant registry). No merchant key in the browser.
// demo.fivefield is the only merchant a demo mandate may allow; demo-other.fivefield
// exists for the "wrong merchant" case.
const DEMO_KEYS: Record<string, KeyPair | null> = {
  'demo.fivefield': loadKey(process.env.DEMO_MERCHANT_SECRET_KEY),
  'demo-other.fivefield': loadKey(process.env.DEMO_OTHER_MERCHANT_SECRET_KEY),
};
function loadKey(b58?: string): KeyPair | null {
  if (!b58) return null;
  const kp = nacl.sign.keyPair.fromSecretKey(bs58.decode(b58));
  return { scheme: 'ed25519', pubkey: bs58.encode(kp.publicKey), secretKey: kp.secretKey } as KeyPair;
}
const DEMO_CATEGORIES = new Set(['api_credits', 'hardware']);
const demoWindows = new Map<string, { start: number; count: number }>();
function demoLimited(ip: string): boolean {
  const now = Date.now(); const w = demoWindows.get(ip);
  if (!w || now - w.start >= 60_000) { demoWindows.set(ip, { start: now, count: 1 }); if (demoWindows.size > 10_000) demoWindows.clear(); return false; }
  return ++w.count > Number(process.env.DEMO_RATE_PER_MINUTE ?? 30);
}

app.get('/demo/merchants', (_req, res) => {
  res.json(Object.fromEntries(Object.entries(DEMO_KEYS).map(([id, kp]) => [id, kp?.pubkey ?? null])));
});

app.post('/demo/cart', async (req, res) => {
  const ip = String(req.headers['x-real-ip'] ?? req.socket.remoteAddress ?? 'unknown');
  if (demoLimited(ip)) return res.status(429).json({ error: 'DEMO_RATE_LIMITED' });
  const { merchant, category, amount } = (req.body ?? {}) as { merchant?: string; category?: string; amount?: number };
  const kp = merchant ? DEMO_KEYS[merchant] : undefined;
  if (kp === undefined) return res.status(400).json({ error: 'merchant must be demo.fivefield or demo-other.fivefield' });
  if (kp === null) return res.status(503).json({ error: 'demo merchant key not configured' });
  if (!category || !DEMO_CATEGORIES.has(category)) return res.status(400).json({ error: 'category must be api_credits or hardware' });
  if (!Number.isSafeInteger(amount) || (amount as number) < 1 || (amount as number) > 100_000) return res.status(400).json({ error: 'amount must be an integer 1..100000 (minor units)' });
  const order: Order = {
    orderId: `demo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    merchant: merchant as string,
    currency: 'EUR',
    items: [{ sku: category === 'hardware' ? 'usb-key' : 'credits', category, unitPrice: amount as number, qty: 1 }],
    total: amount as number,
    createdAt: Math.floor(Date.now() / 1000),
  };
  res.json({ signedOrder: await signCart(order, kp) });
});

app.get('/merchant/pubkey', (_req, res) => {
  res.json({ scheme: getMerchantKey().scheme, pubkey: getMerchantKey().pubkey });
});

export { app, getMerchantKey };

const PORT = parseInt(process.env.PORT ?? '3300');

if (process.argv[1] === new URL(import.meta.url).pathname) {
  app.listen(PORT, () => console.log(`[shop] on :${PORT}`));
}
