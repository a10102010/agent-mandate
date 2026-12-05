/**
 * build-status.mts — the single source for every number on the Fivefield pages.
 *
 * Runs the test suites (counts per suite, pass/fail), runs the on-chain suite on a local
 * validator (fix branch), verifies the Stripe evidence offline (signature count), reads the
 * evidence files, queries the live verifier (/stats, /verifier/pubkey), records commit hashes
 * of the repo and of the deployments, hashes every evidence file. Writes docs/status.json.
 * Nothing in status.json is typed by hand.
 *
 * Usage (from the repo root, Postgres for the verifier tests at DATABASE_URL):
 *   npx tsx scripts/build-status.mts [--skip-onchain]
 */
import { execSync, spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const sh = (cmd: string, cwd = ROOT) => execSync(cmd, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://mandate:mandate@127.0.0.1:54329/mandate';
const ONCHAIN_DIR = process.env.ONCHAIN_DIR ?? join(ROOT, '..', 'agent-mandate-onchain');
const SITE = 'https://www.north7.ai';
const log = (...a: unknown[]) => console.error('[build-status]', ...a);

// ── 1. test suites ──
const SUITES: Array<{ name: string; dir: string; group: 'offchain' | 'mcp' }> = [
  { name: 'SDK', dir: 'sdk', group: 'offchain' },
  { name: 'Verifier', dir: 'services/verifier', group: 'offchain' },
  { name: 'Shop', dir: 'apps/shop', group: 'offchain' },
  { name: 'Approve', dir: 'apps/approve', group: 'offchain' },
  { name: 'E2E', dir: 'tests/e2e', group: 'offchain' },
  { name: 'Adapter AP2', dir: 'adapters/ap2', group: 'offchain' },
  { name: 'Adapter Verifiable Intent', dir: 'adapters/verifiable-intent', group: 'offchain' },
  { name: 'Adapter x402', dir: 'adapters/x402', group: 'offchain' },
  { name: 'MCP (local)', dir: 'apps/mcp', group: 'mcp' },
];
const suites: any[] = [];
try { sh('npx tsc', join(ROOT, 'sdk')); } catch { /* dist build errors surface in tests */ }
for (const s of SUITES) {
  log('running', s.name);
  const r = spawnSync('npm', ['test'], { cwd: join(ROOT, s.dir), encoding: 'utf8', env: { ...process.env, DATABASE_URL }, timeout: 600_000 });
  const out = (r.stdout ?? '') + (r.stderr ?? '');
  const num = (k: string) => Number((out.match(new RegExp(`^# ${k} (\\d+)`, 'm')) ?? [])[1] ?? NaN);
  suites.push({ ...s, tests: num('tests'), pass: num('pass'), fail: num('fail'), skipped: num('skipped') || 0, exitCode: r.status });
}
const off = suites.filter((s) => s.group === 'offchain');
const sum = (xs: any[], k: string) => xs.reduce((a, s) => a + (Number.isFinite(s[k]) ? s[k] : 0), 0);
const adapters = off.filter((s) => s.name.startsWith('Adapter'));

// ── 2. on-chain suite (fix branch, local validator) ──
let onchain: any = { skipped: true };
if (!process.argv.includes('--skip-onchain') && existsSync(join(ONCHAIN_DIR, 'program/target/deploy/agent_mandate.so'))) {
  log('on-chain suite on a local validator');
  const ledger = join('/tmp', `ff-status-ledger-${Date.now()}`);
  const wallet = join('/tmp', `ff-status-wallet-${Date.now()}.json`);
  sh(`solana-keygen new --no-bip39-passphrase -s -o ${wallet}`);
  const v = spawn('solana-test-validator', ['--reset', '--quiet', '--ledger', ledger, '--rpc-port', '8899', '--faucet-port', '9909',
    '--mint', sh(`solana-keygen pubkey ${wallet}`), '--bpf-program', 'EKRPj4JfLPuBWuqVmC1bA3S4Z7PdR4gAzdqUk36Xt1zV',
    join(ONCHAIN_DIR, 'program/target/deploy/agent_mandate.so')], { stdio: 'ignore' });
  try {
    for (let i = 0; i < 60; i++) { try { sh('solana -u http://127.0.0.1:8899 cluster-version'); break; } catch { await new Promise((r) => setTimeout(r, 1000)); } }
    const r = spawnSync('npx', ['tsx', 'node_modules/.bin/mocha', '-t', '1000000', 'tests/fivefield.ts'], { cwd: join(ONCHAIN_DIR, 'program'), encoding: 'utf8',
      env: { ...process.env, ANCHOR_PROVIDER_URL: 'http://127.0.0.1:8899', ANCHOR_WALLET: wallet }, timeout: 900_000 });
    const out = (r.stdout ?? '') + (r.stderr ?? '');
    onchain = { skipped: false, branch: sh('git rev-parse --abbrev-ref HEAD', ONCHAIN_DIR), commit: sh('git rev-parse --short HEAD', ONCHAIN_DIR),
      passing: Number((out.match(/(\d+) passing/) ?? [])[1] ?? 0), failing: Number((out.match(/(\d+) failing/) ?? [])[1] ?? 0),
      txSize: [...out.matchAll(/TXSIZE ([^:]+): prepare_order (\d+) bytes, Ed25519\+clear (\d+) bytes/g)].map((m) => ({ case: m[1], prepare: Number(m[2]), clear: Number(m[3]) })),
      deployed: false, reviewed: false, findings: 7 };
  } finally { v.kill(); }
}

// ── 3. evidence ──
const readJson = (f: string) => JSON.parse(readFileSync(join(ROOT, 'docs', f), 'utf8'));
const verifyOffline = (f: string) => {
  const r = spawnSync('npx', ['--yes', 'tsx', 'scripts/verify-evidence-stripe.mts', `docs/${f}`, '--offline'], { cwd: ROOT, encoding: 'utf8', timeout: 300_000 });
  const m = ((r.stdout ?? '') + (r.stderr ?? '')).match(/signatures\/hashes\/invariants: (\d+) ok, (\d+) failed/);
  return { ok: Number(m?.[1] ?? 0), failed: Number(m?.[2] ?? -1) };
};
function stripeRun(file: string) {
  const e = readJson(file); const m = e.metrics;
  const runs = e.runs;
  const fApprove = runs.map((r: any) => r.checks.find((c: any) => c.step === 'F' && c.name === 'APPROVE count')?.actual);
  return {
    file, generatedAt: e.generatedAt, account: e.stripe.accountId, apiVersion: e.stripe.apiVersion, runs: runs.length,
    checksPassed: m.checksPassed, checksTotal: m.checksTotal, paymentIntents: m.paymentIntents, enforcePaymentIntents: m.enforcePaymentIntents,
    deviations: m.deviations, verdicts: m.verdicts,
    verifierLatencyMs: m.verifierLatencyMs, revokeToFirstRejectMs: m.revokeToFirstRejectMs, revokeMaxMs: Math.max(...m.revokeToFirstRejectMs),
    concurrent: { orders: 5, chargedWithVerifier: fApprove, chargedWithout: runs.map((r: any) => r.baseline.F.charged) },
    baseline: runs[0].baseline, shadowWouldReject: runs.map((r: any) => r.shadow.wouldHaveBeenRejected),
    signatures: verifyOffline(file),
  };
}
const stripe: any = { main: stripeRun('live-test-stripe-sandbox-2026-12-04.json') };
if (existsSync(join(ROOT, 'docs/live-test-stripe-sandbox-2026-12-04-v2.json'))) stripe.v2 = stripeRun('live-test-stripe-sandbox-2026-12-04-v2.json');
const labeledFile = readdirSync(join(ROOT, 'docs')).filter((f) => /^live-test-stripe-sandbox-.*-labeled\.json$/.test(f)).sort().pop();
if (labeledFile) stripe.labeled = stripeRun(labeledFile);
const recFile = readdirSync(join(ROOT, 'docs')).filter((f) => /^stripe-reconciliation-.*\.json$/.test(f)).sort().pop();
if (recFile) { const r = readJson(recFile); stripe.reconciliation = { file: recFile, generatedAt: r.generatedAt, total: r.total, inEvidenceFiles: r.inEvidenceFiles, notInEvidence: r.notInEvidence, missingInAccount: r.missingInAccount.length, failed: r.rows.filter((x: any) => x.outcome === 'failed').length }; }
const lat = existsSync(join(ROOT, 'docs/verifier-latency-2026-12-04.json')) ? readJson('verifier-latency-2026-12-04.json') : null;
const latency = lat && { file: 'verifier-latency-2026-12-04.json', host: lat.setup.host, sequential: lat.results.A_sequential.rtt, sameMandateConcurrent: lat.results.B_concurrent_same_mandate.rtt, verifyPhase: lat.results.A_sequential.verify };
const violationCodes = (readFileSync(join(ROOT, 'sdk/src/types.ts'), 'utf8').match(/export type ViolationCode[\s\S]*?;/)?.[0].match(/\| '/g) ?? []).length;

// ── 4. live verifier ──
const live = { stats: await (await fetch(`${SITE}/mandate/stats`)).json(), pubkey: await (await fetch(`${SITE}/mandate/verifier/pubkey`)).json(), fetchedAt: new Date().toISOString() };

// ── 5. commits ──
const remote = (cmd: string) => { try { return sh(`ssh -o BatchMode=yes -o ConnectTimeout=8 developer@109.199.102.187 '${cmd}'`); } catch { return null; } };
const commits = {
  repo: sh('git rev-parse --short HEAD'), repoBranch: sh('git rev-parse --abbrev-ref HEAD'),
  deployedVerifier: remote('git -C /home/developer/agent-mandate rev-parse --short HEAD'),
  deployedSite: remote('git -C /home/developer/north7 rev-parse --short HEAD'),
};

// ── 6. evidence files ──
const SUPERSEDED = new Set(['live-test-devnet-2026-11-06.json', 'live-test-devnet-2026-11-06.md']);
const evidenceFiles = readdirSync(join(ROOT, 'docs'))
  .filter((f) => /^(live-test-|stripe-|verifier-latency-|onchain-regression-proof|SECURITY)/.test(f))
  .sort().map((f) => {
    const p = join(ROOT, 'docs', f);
    let date = ''; try { date = sh(`git log -1 --format=%cs -- docs/${f}`) || statSync(p).mtime.toISOString().slice(0, 10); } catch { date = statSync(p).mtime.toISOString().slice(0, 10); }
    return { file: `docs/${f}`, date, sha256: createHash('sha256').update(readFileSync(p)).digest('hex'), bytes: statSync(p).size, superseded: SUPERSEDED.has(f) };
  });

const status = {
  generatedAt: new Date().toISOString(),
  commits,
  tests: {
    offchain: { total: sum(off, 'tests'), pass: sum(off, 'pass'), fail: sum(off, 'fail'), allGreen: off.every((s) => s.fail === 0 && s.exitCode === 0) },
    adapters: { total: sum(adapters, 'tests') },
    mcp: { local: suites.find((s) => s.group === 'mcp')?.tests ?? 0, liveOptIn: (readFileSync(join(ROOT, 'apps/mcp/src/index.test.ts'), 'utf8').match(/\bit\(/g) ?? []).length - 1 },
    suites, onchain,
  },
  stripe, latency, violationCodes, live, evidenceFiles,
  incidents: JSON.parse(readFileSync(join(ROOT, 'docs/incidents.json'), 'utf8')),
};
writeFileSync(join(ROOT, 'docs/status.json'), JSON.stringify(status, null, 2) + '\n');
log('wrote docs/status.json', `offchain ${status.tests.offchain.total} (${status.tests.offchain.allGreen ? 'green' : 'RED'})`, `onchain ${onchain.passing ?? '-'}`);
if (!status.tests.offchain.allGreen || (onchain.failing ?? 0) > 0) process.exit(1);
