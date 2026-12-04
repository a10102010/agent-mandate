/**
 * CSV export for one Stripe sandbox run (from the Stripe API + the evidence file):
 *  1) docs/stripe-export-<tag>.csv: PaymentIntent id, amount, status, mode, scenario, verdictId, decision, mandateHash
 *  2) docs/stripe-reject-proof-<tag>.csv: every REJECT verdict of an enforce-mode mandate, with the number of
 *     PaymentIntents in the account whose metadata.attestationHash equals the verdict's attestationHash (must be 0)
 * Usage: node --import tsx stripe-export.mts docs/live-test-stripe-sandbox-<date>-<tag>.json <tag>
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestStripe } from '../shop/src/stripe-guard.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const [file, tag] = process.argv.slice(2);
const ev = JSON.parse(readFileSync(resolve(process.cwd(), file), 'utf8'));
const key = readFileSync(join(homedir(), '.fivefield', 'stripe.env'), 'utf8').match(/^STRIPE_SECRET_KEY=(\S+)/m)?.[1];
const stripe = createTestStripe(key);
const all: any[] = [];
for await (const pi of stripe.paymentIntents.list({ limit: 100, expand: ['data.latest_charge'] })) all.push(pi);
const csv = (rows: (string | number | null | undefined)[][]) => rows.map((r) => r.map((v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }).join(',')).join('\n') + '\n';
let failedProofs = 0;
for (const run of ev.runs) {
  const verdicts = new Map(run.verdicts.map((v: any) => [String(v.verdictId), v]));
  const pis = all.filter((p) => p.metadata?.runId === run.runTag);
  const status = (p: any) => (p.latest_charge?.disputed ? 'disputed' : p.latest_charge?.refunded ? 'refunded' : p.status);
  const exp = [['payment_intent', 'amount', 'currency', 'status', 'mode', 'scenario', 'verdict_id', 'decision', 'mandate_hash', 'description']];
  for (const p of pis.sort((a, b) => a.created - b.created)) {
    const v: any = verdicts.get(p.metadata?.verdictId ?? '');
    exp.push([p.id, p.amount, p.currency, status(p), p.metadata?.mode, p.metadata?.scenario, p.metadata?.verdictId, v?.decision ?? p.metadata?.verdict, p.metadata?.mandateHash, p.description]);
  }
  const enforceMandates = new Set(run.mandates.filter((m: any) => !/-m5-shadow$|-m6-baseline$/.test(m.mandateId)).map((m: any) => m.mandateHash));
  const proof = [['verdict_id', 'decision', 'violations', 'attestation_hash', 'mandate_hash', 'payment_intents_for_this_verdict', 'same_attestation_hash_in_other_verdicts_payment_intents']];
  for (const v of run.verdicts.filter((v: any) => v.decision === 'REJECT' && enforceMandates.has(v.mandateHash))) {
    const same = all.filter((p) => p.metadata?.attestationHash === v.attestationHash);
    const own = same.filter((p) => p.metadata?.verdictId === String(v.verdictId));
    // a replayed attestation shares its hash with the earlier APPROVE verdict; that PaymentIntent belongs to the APPROVE
    const other = same.filter((p) => p.metadata?.verdictId !== String(v.verdictId)).map((p) => `${p.id} (verdict ${p.metadata?.verdictId} ${verdicts.get(p.metadata?.verdictId ?? '')?.decision ?? '?'})`);
    if (own.length !== 0 || other.some((o) => !o.endsWith('APPROVE)'))) failedProofs++;
    proof.push([v.verdictId, v.decision, (v.violations ?? []).map((x: any) => x.code).join(' '), v.attestationHash, v.mandateHash, own.length, other.join(' ')]);
  }
  writeFileSync(join(ROOT, 'docs', `stripe-export-${tag}.csv`), csv(exp));
  writeFileSync(join(ROOT, 'docs', `stripe-reject-proof-${tag}.csv`), csv(proof));
  console.log(`run ${run.run} (${run.runTag}): ${pis.length} PaymentIntents exported; ${proof.length - 1} enforce REJECT verdicts, ${failedProofs} with a PaymentIntent`);
}
console.log(`account PaymentIntents searched: ${all.length}`);
process.exit(failedProofs ? 1 : 0);
