/**
 * Verifier latency benchmark (local, no Stripe). Breaks verifier time into phases:
 * connect, lockRead (BEGIN + ledger upsert + SELECT … FOR UPDATE incl. lock wait), read,
 * verify (verifyOrder = all Ed25519 checks), sign (verdict signature), write (+COMMIT),
 * handler (whole HTTP handler) and network (client round trip − handler).
 *
 * Phase A: N sequential orders on one mandate.
 * Phase B: C concurrent clients × K orders on ONE mandate (row lock contention).
 * Phase C: C concurrent clients, each on its OWN mandate (no shared lock).
 *
 * Usage: npx tsx verifier-latency.mts [--n 500] [--c 5] [--k 40]
 */
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { makeMandate, attest, generateEd25519KeyPair } from '../shop/src/agent-helpers.ts';
import { signCart } from '../shop/node_modules/agent-mandate-sdk/dist/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const arg = (k: string, d: number) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? Number(process.argv[i + 1]) : d; };
const N = arg('n', 500), C = arg('c', 5), K = arg('k', 40);
const PORT = 3220, URL = `http://127.0.0.1:${PORT}`;
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://mandate:mandate@127.0.0.1:54329/mandate';
const ADMIN = 'bench-admin';

const vk = nacl.sign.keyPair();
const proc = spawn(process.execPath, ['--import', 'tsx', 'src/start.ts'], {
  cwd: join(ROOT, 'services/verifier'),
  env: { ...process.env, PORT: String(PORT), DATABASE_URL, VERIFIER_SECRET_KEY: bs58.encode(vk.secretKey), ADMIN_API_KEY: ADMIN },
  stdio: ['ignore', 'pipe', 'pipe'],
});
await new Promise<void>((res, rej) => {
  const on = (d: Buffer) => { if (/on :\d+/.test(String(d))) res(); };
  proc.stdout!.on('data', on); proc.stderr!.on('data', on);
  setTimeout(() => rej(new Error('verifier not ready')), 30000);
});

const principal = generateEd25519KeyPair(), agent = generateEd25519KeyPair(), merchant = generateEd25519KeyPair();
await fetch(`${URL}/merchants`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN }, body: JSON.stringify({ merchantId: 'north7.ai', pubkey: merchant.pubkey }) });

type Sample = Record<string, number>;
async function one(m: any): Promise<Sample> {
  const order = await signCart({ orderId: `b-${Math.random().toString(36).slice(2)}`, merchant: 'north7.ai', currency: 'EUR', items: [{ sku: 'credits-100', category: 'api_credits', unitPrice: 100, qty: 1 }], total: 100, createdAt: Math.floor(Date.now() / 1000) }, merchant);
  const a = await attest(m, order, agent);
  const t = performance.now();
  const r = await fetch(`${URL}/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ signedMandate: m, signedOrder: order, signedAttestation: a }) });
  const j: any = await r.json();
  const rtt = performance.now() - t;
  if (j.decision !== 'APPROVE') throw new Error(`unexpected ${j.decision} ${JSON.stringify(j.violations)}`);
  return { ...j.timings, rtt, network: rtt - j.timings.handler };
}
const mandate = (id: string) => makeMandate({ mandateId: id, principal, agent, maxTotal: 10_000_000, maxPerOrder: 500 });

function pct(xs: number[], p: number) { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(p / 100 * s.length) - 1)]; }
function summarize(samples: Sample[]) {
  const keys = ['connect', 'lockRead', 'read', 'verify', 'sign', 'write', 'total', 'handler', 'network', 'rtt'];
  return Object.fromEntries(keys.map(k => { const xs = samples.map(s => s[k]); const r = (v: number) => Math.round(v * 100) / 100;
    return [k, { n: xs.length, p50: r(pct(xs, 50)), p95: r(pct(xs, 95)), p99: r(pct(xs, 99)), max: r(Math.max(...xs)), mean: r(xs.reduce((a, b) => a + b, 0) / xs.length) }]; }));
}

const results: Record<string, unknown> = {};
// warm-up (pool connections, JIT)
{ const m = await mandate(`bench-warm-${Date.now()}`); for (let i = 0; i < 20; i++) await one(m); }

{ const m = await mandate(`bench-seq-${Date.now()}`); const s: Sample[] = []; for (let i = 0; i < N; i++) s.push(await one(m)); results.A_sequential = summarize(s); }
{ const m = await mandate(`bench-shared-${Date.now()}`); const s: Sample[] = [];
  await Promise.all(Array.from({ length: C }, async () => { for (let i = 0; i < K; i++) s.push(await one(m)); })); results.B_concurrent_same_mandate = summarize(s); }
{ const s: Sample[] = [];
  await Promise.all(Array.from({ length: C }, async (_, c) => { const m = await mandate(`bench-own-${c}-${Date.now()}`); for (let i = 0; i < K; i++) s.push(await one(m)); })); results.C_concurrent_own_mandates = summarize(s); }

proc.kill();
const date = new Date().toISOString().slice(0, 10);
const out = { generatedAt: new Date().toISOString(), setup: { N, C, K, host: 'local laptop, verifier + Postgres (embedded, localhost)', note: 'network = client round trip minus verifier handler time (localhost loopback + HTTP/JSON)' }, results };
writeFileSync(join(ROOT, 'docs', `verifier-latency-${date}.json`), JSON.stringify(out, null, 2));
const md = [`# Verifier latency by phase — ${date}`, '', `Local laptop, verifier and Postgres on localhost. A: ${N} sequential orders. B: ${C}×${K} concurrent on one mandate (row lock). C: ${C}×${K} concurrent on separate mandates.`, ''];
for (const [name, r] of Object.entries<any>(results)) {
  md.push(`## ${name}`, '', '| Phase | p50 ms | p95 ms | p99 ms | max ms | mean ms |', '|---|---|---|---|---|---|');
  for (const [k, v] of Object.entries<any>(r)) md.push(`| ${k} | ${v.p50} | ${v.p95} | ${v.p99} | ${v.max} | ${v.mean} |`);
  md.push('');
}
writeFileSync(join(ROOT, 'docs', `verifier-latency-${date}.md`), md.join('\n') + '\n');
console.log(JSON.stringify(results, null, 1));
process.exit(0);
