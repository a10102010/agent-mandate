/**
 * Test-mode guard. Every Stripe client in this repo is created through
 * createTestStripe(); there is no code path that accepts a live key.
 */
import Stripe from 'stripe';

/** Pinned Stripe API version (stripe-node 23.2.0 default). Recorded in evidence files. */
export const STRIPE_API_VERSION = '2026-11-18.endive' as const;

export function assertTestKey(key: string | undefined): string {
  if (!key) throw new Error('STRIPE_SECRET_KEY missing');
  if (key.startsWith('sk_live_') || key.startsWith('rk_live_')) {
    throw new Error('ABORT: live Stripe key detected. This code only runs in test mode.');
  }
  if (!key.startsWith('sk_test_') && !key.startsWith('rk_test_')) {
    throw new Error('ABORT: STRIPE_SECRET_KEY must start with sk_test_');
  }
  return key;
}

export function createTestStripe(key: string | undefined): Stripe {
  return new Stripe(assertTestKey(key), { apiVersion: STRIPE_API_VERSION as any, maxNetworkRetries: 1 });
}

/** Throws if a Stripe object reports livemode=true (defence in depth). */
export function assertNotLive(obj: { livemode?: boolean } | null | undefined, what: string): void {
  if (obj && obj.livemode === true) throw new Error(`ABORT: ${what} is livemode`);
}
