/**
 * Exact PaymentIntent reconciliation for the Stripe sandbox account (API, not dashboard).
 * Groups every PaymentIntent by run (metadata.runId), mode and outcome
 * (succeeded / failed / refunded / disputed / other). Writes docs/stripe-reconciliation-<date>.json.
 * Usage: node --import tsx stripe-reconcile.mts
 */
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestStripe } from '../shop/src/stripe-guard.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const key = readFileSync(join(homedir(), '.fivefield', 'stripe.env'), 'utf8').match(/^STRIPE_SECRET_KEY=(\S+)/m)?.[1];
const stripe = createTestStripe(key);
const acct: any = await stripe.accounts.retrieve();
const rows: any[] = [];
for await (const pi of stripe.paymentIntents.list({ limit: 100, expand: ['data.latest_charge'] })) {
  const ch: any = pi.latest_charge;
  const outcome = ch?.disputed ? 'disputed' : ch?.refunded ? 'refunded' : pi.status === 'succeeded' ? 'succeeded'
    : (pi.status === 'requires_payment_method' || pi.last_payment_error) ? 'failed' : pi.status;
  rows.push({ id: pi.id, created: new Date(pi.created * 1000).toISOString(), amount: pi.amount, status: pi.status, outcome,
    runId: pi.metadata?.runId ?? '(none)', mode: pi.metadata?.mode ?? '(none)', scenario: pi.metadata?.scenario ?? null,
    verdict: pi.metadata?.verdict ?? null, verdictId: pi.metadata?.verdictId ?? null, livemode: pi.livemode });
}
const evidence = readdirSync(join(ROOT, 'docs')).filter((f) => /^live-test-stripe-sandbox-.*\.json$/.test(f)).map((f) => {
  try { return { file: f, data: JSON.parse(readFileSync(join(ROOT, 'docs', f), 'utf8')) }; } catch { return null; }
}).filter(Boolean) as any[];
const inEvidence = new Map<string, string>();
for (const e of evidence) for (const r of e.data.runs) for (const p of r.paymentIntents) inEvidence.set(p.id, `${e.file}#run${r.run}`);
const group: Record<string, Record<string, number>> = {};
for (const r of rows) { const k = `${r.runId} | ${r.mode}`; group[k] ??= {}; group[k][r.outcome] = (group[k][r.outcome] ?? 0) + 1; group[k].total = (group[k].total ?? 0) + 1; }
const notInEvidence = rows.filter((r) => !inEvidence.has(r.id));
const missingInAccount = [...inEvidence.keys()].filter((id) => !rows.some((r) => r.id === id));
const out = { generatedAt: new Date().toISOString(), account: acct.id, livemodeAny: rows.some((r) => r.livemode), total: rows.length,
  inEvidenceFiles: inEvidence.size, notInEvidence: notInEvidence.length, missingInAccount, groups: group, notInEvidenceRows: notInEvidence, rows };
writeFileSync(join(ROOT, 'docs', `stripe-reconciliation-${out.generatedAt.slice(0, 10)}.json`), JSON.stringify(out, null, 2));
console.log(JSON.stringify({ account: out.account, total: out.total, inEvidenceFiles: out.inEvidenceFiles, notInEvidence: out.notInEvidence, missingInAccount, groups: group,
  notInEvidenceRows: notInEvidence.map((r) => [r.id, r.created, r.amount, r.status, r.runId, r.mode, r.verdict]) }, null, 1));
