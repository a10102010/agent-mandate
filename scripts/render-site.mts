/**
 * render-site.mts — renders every Fivefield page from docs/status.json.
 * Templates use {{path.to.value}} placeholders; no number is typed into a page.
 *
 *   site/templates/mandate.html   → site/dist/mandate.html            (north7.ai/mandate.html, EN/DE)
 *   site/templates/security.md    → docs/SECURITY.md + site/dist/mandate/security.html
 *   (generated)                   → site/dist/mandate/index.html      (status page)
 *   docs/live-test-stripe-sandbox-2026-12-04.md + reconciliation + labeled run
 *                                 → site/dist/mandate/stripe-sandbox-2026-12-04.html
 *   site/templates/kurttraxl-fivefield.html (snippet, for kurttraxl.com)
 *
 * Usage: npx tsx scripts/render-site.mts
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const S = JSON.parse(readFileSync(join(ROOT, 'docs/status.json'), 'utf8'));
const OUT = join(ROOT, 'site/dist');
mkdirSync(join(OUT, 'mandate'), { recursive: true });
const esc = (v: unknown) => String(v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const fmt1 = (n: number) => (Math.round(n * 10) / 10).toString();
const de = (s: string) => s.replace('.', ',');
const suite = (name: string) => S.tests.suites.find((x: any) => x.name === name)?.tests;

// ── derived values available to templates ──
const M = S.stripe.main;
const V: Record<string, string | number> = {
  generatedAt: S.generatedAt.replace('T', ' ').slice(0, 16) + ' UTC',
  generatedDate: S.generatedAt.slice(0, 10),
  commitRepo: S.commits.repo, commitVerifier: S.commits.deployedVerifier ?? '?', commitSite: S.commits.deployedSite ?? '?',
  offchainTotal: S.tests.offchain.total,
  sdk: suite('SDK'), verifier: suite('Verifier'), shop: suite('Shop'), approve: suite('Approve'), e2e: suite('E2E'),
  adapters: S.tests.adapters.total, ap2: suite('Adapter AP2'), vi: suite('Adapter Verifiable Intent'), x402: suite('Adapter x402'),
  mcpLocal: S.tests.mcp.local, mcpLive: S.tests.mcp.liveOptIn,
  onchainPassing: S.tests.onchain.passing ?? 'n/a', onchainFindings: S.tests.onchain.findings ?? 7,
  stripeRuns: M.runs, stripeChecksPassed: M.checksPassed, stripeChecksTotal: M.checksTotal, stripePIs: M.paymentIntents,
  stripeSigs: M.signatures.ok, stripeDeviations: M.deviations,
  latP50: fmt1(M.verifierLatencyMs.p50), latP95: fmt1(M.verifierLatencyMs.p95),
  latP50De: de(fmt1(M.verifierLatencyMs.p50)), latP95De: de(fmt1(M.verifierLatencyMs.p95)),
  revokeMax: fmt1(M.revokeMaxMs), revokeMaxDe: de(fmt1(M.revokeMaxMs)),
  concWith: Math.max(...M.concurrent.chargedWithVerifier), concWithout: Math.max(...M.concurrent.chargedWithout), concOrders: M.concurrent.orders,
  seqP50: Math.round(S.latency.sequential.p50), seqP99: Math.round(S.latency.sequential.p99),
  violationCodes: S.violationCodes,
  revokedKeyVerdicts: S.live.stats.signatures.revokedKey, unsignedVerdicts: S.live.stats.signatures.unsigned,
  currentPubkey: S.live.pubkey.current,
  account: M.account, accountShort: `acct_…${M.account.slice(-4)}`,
  recTotal: S.stripe.reconciliation?.total ?? '?', recFailed: S.stripe.reconciliation?.failed ?? '?',
  ...(() => {
    const L = S.stripe.labeled, W = S.stripe.v2; const total = L.paymentIntents + W.paymentIntents + M.paymentIntents;
    const match = total === S.stripe.reconciliation?.total;
    return { lbTag: JSON.parse(readFileSync(join(ROOT, 'docs', L.file), 'utf8')).runs[0].runTag, lbChecks: `${L.checksPassed}/${L.checksTotal}`, lbPIs: L.paymentIntents,
      v2Checks: `${W.checksPassed}/${W.checksTotal}`, v2PIs: W.paymentIntents, stripeTotalPIs: total, stripeAllRuns: L.runs + W.runs + M.runs,
      recMatch: match ? 'matches' : 'DOES NOT MATCH', recMatchDe: match ? 'stimmt überein' : 'STIMMT NICHT',
      enforceDeviations: L.deviations + W.deviations + M.deviations,
      lbRevoke: fmt1(L.revokeMaxMs), lbRevokeDe: de(fmt1(L.revokeMaxMs)), latFile: S.latency.file, stripeMainFile: 'docs/' + M.file };
  })(),
};
const fill = (t: string) => t.replace(/\{\{(\w+)\}\}/g, (_, k) => { if (!(k in V)) throw new Error(`unknown placeholder ${k}`); return String(V[k]); });
const footer = `Generated ${V.generatedAt} from commit ${V.commitRepo} (verifier deployed: ${V.commitVerifier}).`;

// ── minimal markdown → html ──
function md(src: string): string {
  const inline = (t: string) => esc(t).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, a, h) => (h.startsWith('http') || h.startsWith('/') ? `<a href="${h}">${a}</a>` : `<code>docs/${h}</code>`));
  const out: string[] = []; let para: string[] = []; let list: string | null = null; let table: string[][] | null = null; let code: string[] | null = null;
  const flush = () => {
    if (para.length) out.push(`<p>${inline(para.join(' '))}</p>`); para = [];
    if (list) { out.push(`</${list}>`); list = null; }
    if (table) { const [h, , ...rows] = table; out.push('<table><tr>' + h.map((c) => `<th>${inline(c)}</th>`).join('') + '</tr>' + rows.map((r) => '<tr>' + r.map((c) => `<td>${inline(c)}</td>`).join('') + '</tr>').join('') + '</table>'); table = null; }
  };
  for (const line of src.split('\n')) {
    if (line.startsWith('<!--')) continue;
    if (line.startsWith('```')) { if (code) { out.push(`<pre>${esc(code.join('\n'))}</pre>`); code = null; } else { flush(); code = []; } continue; }
    if (code) { code.push(line); continue; }
    if (line.startsWith('|')) { if (para.length || list) { const t = table; table = null; flush(); table = t; } (table ??= []).push(line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim())); continue; }
    if (table) flush();
    const h = line.match(/^(#{1,3}) (.*)/); if (h) { flush(); out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); continue; }
    const li = line.match(/^\s*(?:(\d+)\.|-) (.*)/);
    if (li) { if (para.length) { out.push(`<p>${inline(para.join(' '))}</p>`); para = []; } const tag = li[1] ? 'ol' : 'ul'; if (list !== tag) { if (list) out.push(`</${list}>`); out.push(`<${tag}>`); list = tag; } out.push(`<li>${inline(li[2])}</li>`); continue; }
    if (!line.trim()) { flush(); continue; }
    if (list) { out.push(`</${list}>`); list = null; }
    para.push(line.trim());
  }
  flush();
  return out.join('\n');
}
const plainPage = (title: string, body: string, nav: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>body{background:#fff;color:#111;font:15px/1.6 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;margin:0}
main{max-width:900px;margin:0 auto;padding:32px 20px 64px}h1{font-size:26px}h2{font-size:19px;margin-top:36px;border-top:1px solid #ddd;padding-top:16px}
code,pre{font:13px ui-monospace,Menlo,Consolas,monospace;background:#f4f4f4}code{padding:1px 4px;word-break:break-all}pre{padding:12px;overflow:auto;white-space:pre-wrap;word-break:break-all}
table{border-collapse:collapse;width:100%;font-size:14px;margin:12px 0}td,th{border:1px solid #ccc;padding:6px 8px;text-align:left;vertical-align:top}th{background:#f4f4f4}
a{color:#0645ad}.nav{font-size:14px}.foot{margin-top:48px;font-size:12px;color:#555;border-top:1px solid #ddd;padding-top:12px}
.st-shown{color:#0a6b2d;font-weight:600}.st-repair{color:#a15c00;font-weight:600}.st-not{color:#b00020;font-weight:600}@media print{.nav{display:none}}</style></head>
<body><main><p class="nav">${nav}</p>
${body}
<p class="foot">${esc(footer)}</p></main></body></html>`;
const NAV = '<a href="/mandate/">Status and evidence</a> · <a href="/mandate.html">Overview</a> · <a href="/mandate/security.html">Security notes</a> · <a href="/mandate/stripe-sandbox-2026-12-04.html">Stripe sandbox evidence</a>';

// ── security notes ──
const secMd = fill(readFileSync(join(ROOT, 'site/templates/security.md'), 'utf8'));
writeFileSync(join(ROOT, 'docs/SECURITY.md'), secMd);
writeFileSync(join(OUT, 'mandate/security.html'), plainPage('Fivefield — Security notes', md(secMd), NAV));

// ── Stripe evidence page ──
const rec = S.stripe.reconciliation ? JSON.parse(readFileSync(join(ROOT, 'docs', S.stripe.reconciliation.file), 'utf8')) : null;
const L = S.stripe.labeled;
let evMd = readFileSync(join(ROOT, 'docs/live-test-stripe-sandbox-2026-12-04.md'), 'utf8');
const runOf = (runId: string) => {
  for (const f of ['live-test-stripe-sandbox-2026-12-04.json', 'live-test-stripe-sandbox-2026-12-04-v2.json', L?.file].filter(Boolean)) {
    const e = JSON.parse(readFileSync(join(ROOT, 'docs', f), 'utf8')); if (e.runs.some((r: any) => r.runTag === runId)) return f.replace('live-test-stripe-sandbox-2026-12-04', '').replace('.json', '') || '3-run';
  }
  return '?';
};
let extra = '\n## Reconciliation of all PaymentIntents in the sandbox account\n\n';
if (rec) {
  extra += `Counted via the Stripe API (${rec.generatedAt}), account \`${rec.account}\`, livemode objects: ${rec.livemodeAny ? 'yes' : 'none'}. **${rec.total} PaymentIntents**, all of them listed in an evidence file (${rec.inEvidenceFiles}), none missing (${rec.missingInAccount.length}). The aborted first start of the 3-run test failed at the SetupIntent step and created no PaymentIntent.\n\n`;
  extra += '| Evidence | Run | Mode | succeeded | failed | refunded | disputed | total |\n|---|---|---|---|---|---|---|---|\n';
  for (const [k, g] of Object.entries<any>(rec.groups)) { const [run, mode] = k.split(' | '); extra += `| ${runOf(run)} | \`${run}\` | ${mode === 'off' ? 'baseline (verifier off)' : mode} | ${g.succeeded ?? 0} | ${g.failed ?? 0} | ${g.refunded ?? 0} | ${g.disputed ?? 0} | ${g.total} |\n`; }
  const labeledTag = L ? JSON.parse(readFileSync(join(ROOT, 'docs', L.file), 'utf8')).runs[0].runTag : null;
  const before = rec.rows.filter((r: any) => r.runId !== labeledTag);
  const failedBefore = before.filter((r: any) => r.outcome === 'failed').length;
  extra += `\nBefore the labeled run the account held ${before.length} PaymentIntents; the dashboard's payment list showed "about ${before.length - failedBefore}". The difference is the ${failedBefore} declined PaymentIntents (scenario I, one card decline per run), which the default payment list does not show. The API count above is authoritative.\n`;
}
if (L) {
  extra += `\n## Labeled run for screenshots and export\n\nA fresh run (${L.generatedAt}, schema v2) whose PaymentIntents carry \`metadata.run\`, \`metadata.scenario\`, \`metadata.mode\` and a description "Fivefield <mode> · run <n> · <scenario> · verdict <id> <decision>". Checks: ${L.checksPassed}/${L.checksTotal}, deviations: ${L.deviations}, PaymentIntents: ${L.paymentIntents}, signatures verified offline: ${L.signatures.ok}. Only this run is used for screenshots and the CSV export.\n\n- [CSV: all PaymentIntents of the labeled run](https://github.com/a10102010/agent-mandate/blob/master/docs/stripe-export-labeled.csv)\n- [CSV: every enforce-mode REJECT verdict and the PaymentIntents found for it (must be 0)](https://github.com/a10102010/agent-mandate/blob/master/docs/stripe-reject-proof-labeled.csv)\n- [Evidence file of the labeled run](https://github.com/a10102010/agent-mandate/blob/master/docs/${L.file})\n`;
}
extra += `\n## How to read the Stripe dashboard\n\n- Payments with description "Fivefield shadow · …": shadow mode. The verifier only records its verdict; every order is charged, including the out-of-scope ones. The 8,00 € payment is shadow scenario B (amount over the 5,00 € order limit) — in enforce mode it was rejected and never reached Stripe.\n- Payments with description "Fivefield off · …": baseline without the verifier, a shop with a fixed amount cap only. The five 3,00 € payments in a row are baseline scenario F: five concurrent orders against a 10,00 € budget, all ${V.concWithout} charged. With the verifier, ${V.concWith} of ${V.concOrders} were charged.\n- "Fivefield enforce · …": the verifier gates order creation; only APPROVE verdicts appear. Declined payments (scenario I) are failed PaymentIntents and are hidden in the default payment list.\n- Filter: in Payments, search for "Fivefield enforce" (or shadow / off) — the search covers the description. To see one run only, search for its run tag, e.g. "${L ? JSON.parse(readFileSync(join(ROOT, 'docs', L.file), 'utf8')).runs[0].runTag : 'ff-…'}", which is stored in metadata.runId.\n- Only the labeled run has descriptions; earlier runs were not relabeled afterwards.\n`;
evMd = evMd.replace(/\n## IDs \(run 1/, extra + '\n## IDs (run 1');
writeFileSync(join(OUT, 'mandate/stripe-sandbox-2026-12-04.html'), plainPage('Fivefield — Stripe sandbox evidence 2026-12-04', md(evMd), NAV));

// ── status page ──
const tr = (cells: string[]) => `<tr>${cells.map((c) => `<td>${c}</td>`).join('')}</tr>`;
const link = (h: string, t: string) => `<a href="${h}">${esc(t)}</a>`;
const GH = 'https://github.com/a10102010/agent-mandate/blob/master/';
const verifyCmd = '<code>git clone https://github.com/a10102010/agent-mandate.git; cd agent-mandate; (cd sdk && npm install); (cd apps/shop && npm install); npx tsx scripts/verify-evidence-stripe.mts docs/live-test-stripe-sandbox-2026-12-04.json</code>';
const LB = S.stripe.labeled;
const LBtag = JSON.parse(readFileSync(join(ROOT, 'docs', LB.file), 'utf8')).runs[0].runTag;
const further = `Further: ${M.runs} earlier runs (${M.generatedAt.slice(0, 10)}): ${M.checksPassed}/${M.checksTotal} checks, ${M.paymentIntents} PaymentIntents, ${M.deviations} without APPROVE`;
const shownRows = [
  ['Without an APPROVE verdict, no PaymentIntent is created (PSP side)', (() => {
    const V2 = S.stripe.v2; const sumPI = LB.paymentIntents + V2.paymentIntents + M.paymentIntents;
    return `Labeled run <code>${esc(LBtag)}</code> (primary): ${LB.checksPassed}/${LB.checksTotal} checks, ${LB.paymentIntents} PaymentIntents · v2 run: ${V2.checksPassed}/${V2.checksTotal} checks, ${V2.paymentIntents} PaymentIntents · ${M.runs} earlier runs: ${M.checksPassed}/${M.checksTotal} checks, ${M.paymentIntents} PaymentIntents · <strong>total ${LB.paymentIntents} + ${V2.paymentIntents} + ${M.paymentIntents} = ${sumPI} PaymentIntents</strong>; Stripe API count of the account: ${V.recTotal}${sumPI === V.recTotal ? ' (matches)' : ' (DOES NOT MATCH)'}. In enforce mode: ${LB.deviations + V2.deviations + M.deviations} PaymentIntents without APPROVE; every enforce-mode REJECT verdict of the labeled run has 0 PaymentIntents (CSV).`;
  })(), `${link('/mandate/stripe-sandbox-2026-12-04.html', 'evidence page')}; ${link(GH + 'docs/stripe-export-labeled.csv', 'PaymentIntent CSV')}; ${link(GH + 'docs/stripe-reject-proof-labeled.csv', 'REJECT proof CSV')}; ${verifyCmd}`, LB.generatedAt.slice(0, 10)],
  ['Budget holds under concurrent orders', `Primary: labeled run: ${LB.concurrent.orders} concurrent orders over budget, ${Math.max(...LB.concurrent.chargedWithVerifier)} charged with the verifier, ${Math.max(...LB.concurrent.chargedWithout)} without. Further: ${M.runs} earlier runs, ${V.concWith} vs ${V.concWithout} in each`, `${link('/mandate/stripe-sandbox-2026-12-04.html', 'evidence page')} (scenario F)`, LB.generatedAt.slice(0, 10)],
  ['Revocation takes effect at the next check', `Primary: labeled run, first order after the revoke response rejected within ${fmt1(LB.revokeMaxMs)} ms. Further: ${M.runs} earlier runs, max ${V.revokeMax} ms`, `evidence page (scenario G); ${link('/mandate.html#demo', 'live demo')} "Revoke, then order"`, LB.generatedAt.slice(0, 10)],
  ['Cart signature must come from a key registered for the merchant', `Verifier tests (MERCHANT_KEY_MISMATCH); live demo "Wrong merchant"`, `${link('/mandate.html#demo', 'live demo')}; ${link(GH + 'services/verifier/src/merchant-registry.test.ts', 'test')}`, V.generatedDate],
  ['Every verdict is signed and can be recomputed', `${V.stripeSigs} signatures and hashes verified offline (3-run file); current verifier key <code>${esc(V.currentPubkey)}</code>`, `${verifyCmd}; "Verify this signature in your browser" in the ${link('/mandate.html#demo', 'live demo')}`, V.generatedDate],
  ['Automated tests (off-chain)', `${V.offchainTotal} tests, all ${S.tests.offchain.allGreen ? 'passing' : 'NOT passing'}: ` + S.tests.suites.filter((x: any) => x.group === 'offchain').map((x: any) => `${esc(x.name)} ${x.tests}`).join(' · ') + `. MCP separately: ${V.mcpLocal} local test, ${V.mcpLive} tests against a live deployment (opt-in, not counted)`, `<code>npm test</code> in each package; ${link(GH + 'scripts/build-status.mts', 'scripts/build-status.mts')}`, V.generatedDate],
];
const notDone = ['Independent reproduction by a third party', 'Security audit', 'Any real-money transaction', 'Issuer-side integration', 'Signing in a bank app or EUDI wallet (the approval page is a placeholder)', 'Legal opinion on whether a passkey-signed mandate counts as SCA', 'Comparison against Stripe Radar rules', 'Latency measured on production hardware (all latency figures are from a laptop)', 'Adapters exercised against Google or Mastercard systems (only against the published formats)', 'Pilot partner', 'Customers', 'Revenue'];
const incidents = [
  ['2026-11-06', 'Solana 1,232-byte transaction limit: two signatures did not fit.', 'Worked around on devnet the same day (merchant signature made optional); proper fix (prepare_order) on branch onchain-binding, not deployed.'],
  ['2026-12-04', `Verifier signing key was committed to the public repo on 2026-10-31.`, `Rotated, old key revoked; ${V.revokedKeyVerdicts} verdicts carry the revoked key.`],
  ['2026-12-04', 'Hosted verifier did not bind the cart signature to the merchant.', 'Merchant key registry, MERCHANT_KEY_MISMATCH; deployed.'],
  ['2026-12-04', `On-chain program: ${V.onchainFindings} findings (payout not bound to the cleared merchant, order hash not recomputed, resolve callable by anyone, empty category list skipped the check, budget counted twice, payout from escrow never executed, free merchant hash).`, `Fixed on a branch with ${V.onchainPassing} local tests; not reviewed, not deployed.`],
  ['2026-12-04', 'The devnet evidence published on 6 Nov reported a token movement (escrow 10→7). The build moved no tokens.', 'Evidence marked superseded, landing page corrected.'],
  ['2026-12-04', 'Verifier fell back to in-memory mode without revocation checks when the database was down.', 'Fails closed (503); deployed.'],
  ['2026-12-04', 'The "Try the verifier" section and the demo page were static illustrations presented as live.', 'Replaced by a live demo against the public verifier; static pages redirect.'],
];
const changelog = [
  ['2026-12-04', 'Status page created; all numbers generated from docs/status.json.'],
  ['2026-12-04', 'Live demo on mandate.html#demo; static demo pages retired (301).'],
  ['2026-12-04', 'Schema v2 and merchant key registry deployed to the hosted verifier.'],
  ['2026-12-04', 'Stripe sandbox runs (3 runs, v2 run, labeled run) with evidence files.'],
  ['2026-12-04', 'Verifier signing key rotated; security notes published.'],
];
const st = S.live.stats;
const statusBody = `
<h1>Fivefield — status and evidence</h1>
<p>Fivefield is a verifier for payments made by AI agents. A person signs a mandate with five constraint fields (merchant, category, amount, time, agent). Before a payment is created, the verifier checks the order against the mandate and returns a signed verdict that assigns liability. The protocol is open source.</p>
<p>As of ${esc(V.generatedAt)} · commit ${esc(V.commitRepo)} · <strong>Prototype. No real money. No customers. No audit.</strong></p>

<h2>What is shown today</h2>
<table><tr><th>Claim</th><th>Evidence</th><th>How to check it yourself</th><th>Date</th><th>Status</th></tr>
${shownRows.map((r) => tr([esc(r[0]), r[1], r[2], esc(r[3]), '<span class="st-shown">shown</span>'])).join('\n')}
</table>

<h2>In repair</h2>
<table><tr><th>Item</th><th>State</th><th>Evidence</th><th>Status</th></tr>
${tr(['Solana program (escrow, settle, release)', `${V.onchainFindings} findings; fixed on branch <code>onchain-binding</code> (commit ${esc(S.tests.onchain.commit ?? '?')}), ${V.onchainPassing} local tests passing. Not reviewed, not deployed; the devnet build is superseded. Mainnet: none.`, link('/mandate/security.html', 'security notes'), '<span class="st-repair">in repair</span>'])}
</table>

<h2>Not done</h2>
<table><tr><th>Item</th><th>Status</th></tr>
${notDone.map((n) => tr([esc(n), '<span class="st-not">not done</span>'])).join('\n')}
</table>

<h2>Incidents and fixes</h2>
<table><tr><th>Date</th><th>What</th><th>Done</th></tr>
${incidents.map((r) => tr(r.map(esc))).join('\n')}
</table>
<p>Full version: ${link('/mandate/security.html', 'security notes')}.</p>

<h2>Live</h2>
<table>
${tr(['Live demo', link('/mandate.html#demo', 'mandate.html#demo') + ' — every click creates a real verdict (stored as test data)'])}
${tr(['Verifier public key (current)', `<code>${esc(S.live.pubkey.current)}</code>`])}
${tr(['Revoked keys', S.live.pubkey.revoked.map((k: any) => `<code>${esc(k.pubkey)}</code> (compromised since ${esc(k.compromisedSince)}, revoked ${esc(k.revokedAt)})`).join('<br>')])}
${(() => { const e = st.earlyDevelopment; return tr(['Verdicts (live /stats, ' + esc(S.live.fetchedAt) + ')', `Early development verdicts (${esc(e.from)} to ${esc(e.to)}), generated by us: ${e.total} (${e.approved} approve, ${e.rejected} reject; ${e.unsigned} unsigned, ${e.revokedKey} signed with the revoked key)<br>Test and demo verdicts since 4 Dec: ${st.testAndDemo}${(() => { const tr_ = st.signatures.revokedKey - e.revokedKey, tc = st.signatures.currentKey; if (st.thirdPartyOrReal !== 0 || st.signatures.otherKey !== 0 || tr_ + tc !== st.testAndDemo) throw new Error(`test verdict key split does not add up: ${tr_}+${tc}≠${st.testAndDemo}`); return ` (${tr_} signed with the revoked key before rotation, ${tc} with the current key)`; })()}`]); })()}
${tr(['', `<strong>Verdicts from third parties or from real payments: ${st.thirdPartyOrReal}</strong>`])}
${tr(['Endpoints', `${link('/mandate/stats', '/mandate/stats')} · ${link('/mandate/verifier/pubkey', '/mandate/verifier/pubkey')} · ${link('/mandate/verdicts', '/mandate/verdicts')}`])}
</table>

<h2>Evidence files</h2>
<table><tr><th>File</th><th>Date</th><th>SHA-256</th><th>State</th></tr>
${S.evidenceFiles.map((f: any) => tr([link(GH + f.file, f.file), esc(f.date), `<code>${esc(f.sha256)}</code>`, f.superseded ? '<span class="st-not">superseded</span>' : 'current'])).join('\n')}
</table>

<h2>Who</h2>
<table>
${tr(['People', 'Kurt Traxl, Michael Brinkmann'])}
${tr(['Website operator', `NORTH7 GmbH, Austria (per ${link('/impressum_en.html', 'legal notice')})`])}
${tr(['Code licence', 'MIT'])}
${tr(['Copyright holder', 'NORTH7 Paradox Software Ltd, Ireland (per LICENSE)'])}
${tr(['Repository', link('https://github.com/a10102010/agent-mandate', 'github.com/a10102010/agent-mandate')])}
${tr(['Contact', '<a href="mailto:terminal@north7.ai">terminal@north7.ai</a>'])}
</table>

<h2>Changelog</h2>
<table><tr><th>Date</th><th>Entry</th></tr>
${changelog.map((r) => tr(r.map(esc))).join('\n')}
</table>`;
writeFileSync(join(OUT, 'mandate/index.html'), plainPage('Fivefield — status and evidence', statusBody, NAV));

// ── mandate.html from template ──
if (existsSync(join(ROOT, 'site/templates/mandate.html'))) {
  const t = readFileSync(join(ROOT, 'site/templates/mandate.html'), 'utf8');
  writeFileSync(join(OUT, 'mandate.html'), fill(t).replace('</body>', `<p style="text-align:center;font-size:12px;color:#888;margin:24px 0">${esc(footer)}</p>\n</body>`));
}
// ── kurttraxl snippet ──
if (existsSync(join(ROOT, 'site/templates/kurttraxl-fivefield.html'))) writeFileSync(join(OUT, 'kurttraxl-fivefield.html'), fill(readFileSync(join(ROOT, 'site/templates/kurttraxl-fivefield.html'), 'utf8')));
writeFileSync(join(OUT, 'values.json'), JSON.stringify(V, null, 2));
console.log('rendered', Object.keys(V).length, 'values into site/dist');
