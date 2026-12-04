/**
 * verify-evidence-stripe.mts
 *
 * Checks a Stripe sandbox evidence file (docs/live-test-stripe-sandbox-<date>.json):
 *   1. Every verdict signature against the verifier pubkey (Ed25519 over canonical JSON);
 *      verdicts signed with a revoked key (services/verifier/src/revoked-keys.json) fail.
 *   2. Every mandate signature against the principal pubkey and its hash.
 *   3. If STRIPE_SECRET_KEY (sk_test_ only) is set, or ~/.fivefield/stripe.env exists:
 *      re-reads every PaymentIntent and compares amount, currency and metadata.
 *   4. Enforce mode: no PaymentIntent whose verdict is not APPROVE.
 *
 * Usage: node --import tsx scripts/verify-evidence-stripe.mts docs/live-test-stripe-sandbox-2026-12-04.json [--offline]
 * (run from apps/shop so dependencies resolve: cd apps/shop && node --import tsx ../../scripts/verify-evidence-stripe.mts ../../docs/...)
 */
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  canonicalize, hashCanonicalHex, verifyEd25519, pubkeyFromBase58, signatureFromBase58,
} from '../sdk/src/index.ts';
import { createTestStripe } from '../apps/shop/src/stripe-guard.ts';

// Revoked verifier keys (docs/SECURITY.md). Verdicts signed with them are never accepted.
const REVOKED: Array<{ pubkey: string; compromisedSince: string }> = JSON.parse(
  readFileSync(new URL('../services/verifier/src/revoked-keys.json', import.meta.url), 'utf8'));

const file = process.argv[2];
if (!file) { console.error('usage: verify-evidence-stripe.mts <evidence.json> [--offline]'); process.exit(2); }
const ev = JSON.parse(readFileSync(file, 'utf8'));
let fail = 0, ok = 0;
const res = (pass: boolean, msg: string) => { pass ? ok++ : fail++; if (!pass) console.log(`FAIL ${msg}`); };

function verdictPayload(v: any) {
  return canonicalize({
    attestationHash: v.attestationHash, decision: v.decision, liability: v.liability, mandateHash: v.mandateHash,
    orderHash: v.orderHash, remainingBudget: v.remainingBudget, ts: v.verdictTs, violations: v.violations,
    wildcard: v.wildcard ?? undefined, // v2 only
  });
}

for (const run of ev.runs) {
  for (const v of run.verdicts) {
    const pub = v.verifierPubkey ?? ev.verifier.pubkey;
    const revoked = REVOKED.find(k => k.pubkey === pub);
    res(!revoked, `run ${run.run} verdict ${v.verdictId}: signed with revoked key ${pub} (compromised since ${revoked?.compromisedSince})`);
    res(pub === ev.verifier.pubkey, `run ${run.run} verdict ${v.verdictId}: unexpected verifier pubkey ${pub}`);
    const valid = !!v.verdictSignature && verifyEd25519(new TextEncoder().encode(verdictPayload(v)), signatureFromBase58(v.verdictSignature), pubkeyFromBase58(pub));
    res(valid, `run ${run.run} verdict ${v.verdictId}: signature invalid`);
  }
  for (const m of run.mandates) {
    res(hashCanonicalHex(m.mandate) === m.mandateHash, `run ${run.run} mandate ${m.mandateId}: hash mismatch`);
    const valid = verifyEd25519(new TextEncoder().encode(canonicalize(m.mandate)), signatureFromBase58(m.signature), pubkeyFromBase58(m.mandate.principal.pubkey));
    res(valid, `run ${run.run} mandate ${m.mandateId}: signature invalid`);
  }
  const dec = new Map(run.verdicts.map((v: any) => [String(v.verdictId), v.decision]));
  for (const p of run.paymentIntents.filter((p: any) => p.metadata.mode === 'enforce')) {
    res(dec.get(p.metadata.verdictId) === 'APPROVE', `run ${run.run} ${p.id}: enforce-mode PaymentIntent without APPROVE verdict`);
  }
}
console.log(`signatures/hashes/invariants: ${ok} ok, ${fail} failed`);

let key = process.env.STRIPE_SECRET_KEY;
const envFile = join(homedir(), '.fivefield', 'stripe.env');
if (!key && existsSync(envFile)) key = readFileSync(envFile, 'utf8').match(/STRIPE_SECRET_KEY\s*=\s*"?([^"\s]+)/)?.[1];
if (key && !process.argv.includes('--offline')) {
  const stripe = createTestStripe(key); // aborts on live keys
  let pOk = 0, pFail = 0;
  for (const run of ev.runs) for (const p of run.paymentIntents) {
    const live: any = await stripe.paymentIntents.retrieve(p.id);
    const same = live.livemode === false && live.amount === p.amount && live.currency === p.currency
      && ['verdictId', 'attestationHash', 'mandateHash', 'verdict', 'mode', 'runId'].every(k => (live.metadata[k] ?? null) === (p.metadata[k] ?? null));
    same ? pOk++ : pFail++;
    if (!same) console.log(`FAIL ${p.id}: Stripe object differs from evidence`);
  }
  console.log(`PaymentIntents re-read from Stripe: ${pOk} ok, ${pFail} failed`);
  fail += pFail;
} else {
  console.log('PaymentIntents not re-read (no sk_test_ key or --offline)');
}
process.exit(fail ? 1 : 0);
