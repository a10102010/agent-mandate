/**
 * Start the Stripe test shop from environment variables.
 *   STRIPE_SECRET_KEY (sk_test_ only), STRIPE_WEBHOOK_SECRET, DATABASE_URL, VERIFIER_URL,
 *   MERCHANT_API_KEY, MERCHANT_ID, MERCHANT_SECRET_KEY (base58, optional), BUYERS_FILE,
 *   SHOP_MODE=enforce|shadow|off (SHADOW=1 is an alias for shadow), FAIL_MODE=closed|open,
 *   MAX_ORDER_AMOUNT (mode=off only), RUN_TAG, PORT
 */
import pg from 'pg';
import Stripe from 'stripe';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { readFileSync } from 'node:fs';
import { generateEd25519KeyPair, type KeyPair } from 'agent-mandate-sdk';
import { createTestStripe } from './stripe-guard.js';
import { createStripeShopApp, ensureStripeSchema, type ShopMode, type FailMode } from './stripe-app.js';

const env = process.env;
const stripe = createTestStripe(env.STRIPE_SECRET_KEY); // aborts on anything but sk_test_
const pool = new pg.Pool({ connectionString: env.DATABASE_URL });
await ensureStripeSchema(pool, readFileSync(new URL('./stripe-schema.sql', import.meta.url), 'utf8'));

let merchantKey: KeyPair;
if (env.MERCHANT_SECRET_KEY) {
  const kp = nacl.sign.keyPair.fromSecretKey(bs58.decode(env.MERCHANT_SECRET_KEY));
  merchantKey = { scheme: 'ed25519', pubkey: bs58.encode(kp.publicKey), secretKey: kp.secretKey } as KeyPair;
} else {
  merchantKey = generateEd25519KeyPair();
}

const mode = (env.SHADOW === '1' ? 'shadow' : (env.SHOP_MODE ?? 'enforce')) as ShopMode;
const app = createStripeShopApp({
  stripe,
  webhooks: stripe.webhooks as any,
  webhookSecret: env.STRIPE_WEBHOOK_SECRET ?? '',
  pool,
  merchantId: env.MERCHANT_ID ?? 'north7.ai',
  merchantKey,
  verifierUrl: env.VERIFIER_URL ?? 'http://127.0.0.1:3200',
  merchantApiKey: env.MERCHANT_API_KEY ?? '',
  buyers: JSON.parse(readFileSync(env.BUYERS_FILE!, 'utf8')),
  mode,
  failMode: (env.FAIL_MODE ?? 'closed') as FailMode,
  maxOrderAmount: env.MAX_ORDER_AMOUNT ? Number(env.MAX_ORDER_AMOUNT) : undefined,
  runTag: env.RUN_TAG,
});
const PORT = Number(env.PORT ?? 3301);
app.listen(PORT, '127.0.0.1', () => console.log(`SHOP_READY :${PORT} merchant=${env.MERCHANT_ID ?? 'north7.ai'} mode=${mode} fail=${env.FAIL_MODE ?? 'closed'} pubkey=${merchantKey.pubkey}`));
void Stripe;
