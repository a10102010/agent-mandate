/**
 * check-site.mts — post-deploy check, part of every deploy proof.
 *
 * For every page: fetch WITHOUT cache buster from this machine and from a second host
 * (ssh, curl), require identical bytes, compare every number with docs/status.json
 * (via site/dist/values.json), check the "Generated … from commit …" footer, check every
 * internal link for HTTP 200, and search a forbidden list. Exits 1 on any failure.
 *
 * Usage: npx tsx scripts/check-site.mts [--second-host root@148.251.135.147] [--local site/dist]
 *   --local: check the rendered files instead of the live site (preview mode, no second host)
 */
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k: string, d?: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const SECOND = arg('second-host', 'root@148.251.135.147')!;
const LOCAL = arg('local');
const V = JSON.parse(readFileSync(join(ROOT, 'site/dist/values.json'), 'utf8'));
const S = JSON.parse(readFileSync(join(ROOT, 'docs/status.json'), 'utf8'));
const BASE = 'https://www.north7.ai';

const PAGES: Array<{ url: string; local: string; must: string[]; footer: boolean }> = [
  { url: `${BASE}/mandate.html`, local: 'mandate.html', footer: true,
    must: ['offchainTotal', 'stripePIs', 'stripeTotalPIs', 'stripeSigs', 'onchainPassing', 'onchainFindings', 'adapters', 'violationCodes', 'revokeMax', 'latP95', 'seqP50', 'seqP99', 'currentPubkey'] },
  { url: `${BASE}/mandate/`, local: 'mandate/index.html', footer: true,
    must: ['offchainTotal', 'stripePIs', 'stripeSigs', 'onchainPassing', 'revokeMax', 'currentPubkey', 'concWith', 'concWithout'] },
  { url: `${BASE}/mandate/security.html`, local: 'mandate/security.html', footer: true, must: ['onchainPassing', 'revokedKeyVerdicts'] },
  { url: `${BASE}/mandate/stripe-sandbox-2026-12-04.html`, local: 'mandate/stripe-sandbox-2026-12-04.html', footer: true, must: ['recTotal'] },
  { url: 'https://kurttraxl.com/', local: 'kurttraxl-index.html', footer: false, must: [] },
];
const FORBIDDEN: Array<[string, RegExp]> = [
  ['outdated counts 101/107/108/130/151/39', /(?<![:\d.\-\/])\b(101|107|108|130|151|39)\b(?![:\d.\-\/]|\s*(?:px|ms|%|€))/],
  ['"Interactive Prototype"', /Interactive Prototype/i], ['"Watch it run"', /Watch it run/i], ['"tamper-proof"', /tamper-proof|manipulationssicher/i],
  ['"all three parties"', /all three parties|alle drei Parteien/i], ['"escrow 10"', /escrow 10/i], ['"LLC"', /\bLLC\b/],
  ['abbreviated placeholder key/signature', /\b[1-9A-HJ-NP-Za-km-z]{3,5}\.\.\.[1-9A-HJ-NP-Za-km-z]{3,5}\b/],
  ['"Live on Solana mainnet"', /on Solana mainnet/i],
  ['"57 payments cross-checked"', /57 (payments|PaymentIntents) cross-checked/i], ['"Fix in progress"', /Fix in progress|Fix in Arbeit/i],
];
const failures: string[] = [];
const fail = (m: string) => { failures.push(m); console.log('  FAIL', m); };
const md5 = (s: string) => createHash('md5').update(s).digest('hex');
const visible = (html: string) => {
  const noScript = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, ' ');
  const attrs = [...noScript.matchAll(/data-(?:en|de)="([^"]*)"/g)].map((m) => m[1]);
  return (noScript.replace(/<[^>]+>/g, ' ') + ' ' + attrs.join(' ')).replace(/&[a-z]+;|&#\d+;/g, ' ');
};
const get = async (url: string) => { const r = await fetch(url, { redirect: 'follow' }); return { status: r.status, body: await r.text(), headers: r.headers }; };
const second = (url: string) => execFileSync('ssh', ['-o', 'BatchMode=yes', SECOND, `curl -s ${url}`], { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 });

console.log(`check-site ${LOCAL ? '(LOCAL preview: ' + LOCAL + ')' : '(LIVE, no cache buster)'} — status.json ${S.generatedAt}, commit ${S.commits.repo}`);
const linkCache = new Map<string, number>();
const bodies = new Map<string, string>();
// the commit actually running on the server (not the one recorded at build time)
const DEPLOYED_VERIFIER = LOCAL ? null : execFileSync('ssh', ['-o', 'BatchMode=yes', 'developer@109.199.102.187', 'git -C /home/developer/agent-mandate rev-parse --short HEAD'], { encoding: 'utf8' }).trim();
if (DEPLOYED_VERIFIER) console.log(`deployed verifier commit (live, via ssh): ${DEPLOYED_VERIFIER}`);
for (const p of PAGES) {
  console.log(`\n${p.url}`);
  let body: string;
  if (LOCAL) {
    const f = join(ROOT, LOCAL, p.local); if (!existsSync(f)) { fail(`${p.local}: not rendered`); continue; }
    body = readFileSync(f, 'utf8');
  } else {
    const a = await get(p.url);
    console.log(`  this host: HTTP ${a.status}, ${a.body.length} bytes, md5 ${md5(a.body)}, cache-control: ${a.headers.get('cache-control')}, age: ${a.headers.get('age') ?? '-'}, cf-cache-status: ${a.headers.get('cf-cache-status') ?? '-'}`);
    if (a.status !== 200) fail(`${p.url}: HTTP ${a.status}`);
    let b = ''; try { b = second(p.url); } catch (e: any) { fail(`${p.url}: second host fetch failed: ${e.message}`); }
    console.log(`  ${SECOND}: ${b.length} bytes, md5 ${md5(b)}`);
    if (b && md5(b) !== md5(a.body)) fail(`${p.url}: second host got different bytes`);
    const expected = join(ROOT, 'site/dist', p.local);
    if (existsSync(expected) && md5(readFileSync(expected, 'utf8')) !== md5(a.body)) fail(`${p.url}: live page differs from site/dist/${p.local}`);
    body = a.body;
  }
  bodies.set(p.url, body);
  for (const k of p.must) { if (!body.includes(String(V[k]))) fail(`${p.local}: value ${k}=${V[k]} from status.json not found`); }
  if (p.footer) {
    if (!body.includes(`from commit ${S.commits.repo}`)) fail(`${p.local}: footer "from commit ${S.commits.repo}" missing`);
    const fv = body.match(/verifier deployed: ([0-9a-f]{7,})/)?.[1];
    if (!LOCAL) { if (!fv || fv !== DEPLOYED_VERIFIER) fail(`${p.local}: footer verifier commit ${fv} ≠ actually deployed ${DEPLOYED_VERIFIER}`); }
  }
  if (/\{\{\w+\}\}/.test(body)) fail(`${p.local}: unfilled placeholder`);
  // Allowed historical quotes: the incident entry that documents the wrong 6 Nov claim may quote it.
  const ALLOWED_QUOTES = ['The devnet evidence published on 6 Nov reported a token movement (escrow 10→7).'];
  let text = visible(body);
  for (const q of ALLOWED_QUOTES) text = text.split(q).join(' [allowed quote] ');
  for (const [name, re] of FORBIDDEN) { const m = text.match(re); if (m) fail(`${p.local}: forbidden ${name}: "…${text.slice(Math.max(0, m.index! - 40), m.index! + 40).replace(/\s+/g, ' ')}…"`); }
  // internal links
  const origin = new URL(p.url).origin;
  const hrefs = [...body.matchAll(/(?:href|src)="([^"#]+)(?:#[^"]*)?"/g)].map((m) => m[1]).filter((h) => h.startsWith('/') || h.startsWith(origin) || h.startsWith(BASE));
  let ok = 0;
  for (const h of new Set(hrefs)) {
    const u = h.startsWith('/') ? origin + h : h;
    if (!linkCache.has(u)) { try { linkCache.set(u, (await fetch(u, { redirect: 'follow' })).status); } catch { linkCache.set(u, 0); } }
    if (linkCache.get(u) !== 200) fail(`${p.local}: link ${u} → ${linkCache.get(u)}`); else ok++;
  }
  console.log(`  values ${p.must.length} checked, internal links ${ok}/${new Set(hrefs).size} OK, forbidden list clean: ${!failures.some((f) => f.startsWith(p.local + ': forbidden'))}`);
}
// incidents: deployed state in status.json must match security.html and the status page
{ const inc: any[] = S.incidents ?? JSON.parse(readFileSync(join(ROOT, 'docs/incidents.json'), 'utf8'));
  const block = (html: string, needle: string) => { const t = html.replace(/<script[\s\S]*?<\/script>/g, ''); const i = t.indexOf(needle); if (i < 0) return null;
    const ends = ['</li>', '<h2', '</tr>'].map((e) => t.indexOf(e, i)).filter((x) => x > 0); return t.slice(i, Math.min(...ends, t.length)).replace(/<[^>]+>/g, ' '); };
  const sec = bodies.get(`${BASE}/mandate/security.html`) ?? '', st = bodies.get(`${BASE}/mandate/`) ?? '';
  for (const x of inc) {
    for (const [name, html, needle] of [['security.html', sec, x.security], ['status page', st, x.status]] as const) {
      const b = block(html, needle); if (b === null) { fail(`incident ${x.id}: "${needle}" not found on ${name}`); continue; }
      if (x.deployed && /not (yet )?deployed|older code|still runs/i.test(b)) fail(`incident ${x.id} is deployed in status.json, but ${name} says otherwise: "${b.trim().slice(0, 160)}"`);
      if (!x.deployed && !/not deployed/i.test(b)) fail(`incident ${x.id} is NOT deployed in status.json, but ${name} does not say "not deployed"`);
    }
  }
  console.log(`incidents checked against security.html and status page: ${inc.length}`); }
// total PaymentIntents must be the same on mandate.html and on the status page
{ const tot = (b: string) => b.match(/total \d+ \+ \d+ \+ \d+ = (\d+) PaymentIntents/)?.[1];
  const a = tot(bodies.get(`${BASE}/mandate.html`) ?? ''), b = tot(bodies.get(`${BASE}/mandate/`) ?? '');
  console.log(`\nPaymentIntent total: mandate.html ${a}, status page ${b}`);
  if (!a || a !== b) fail(`PaymentIntent total differs: mandate.html ${a} vs status page ${b}`); }
console.log(`\n${failures.length ? `FAILED: ${failures.length} problem(s)` : 'ALL CHECKS PASSED'}`);
process.exit(failures.length ? 1 : 0);
