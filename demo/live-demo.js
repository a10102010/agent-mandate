/* ── Live demo: real verdicts from the public verifier ───────────────────────
 * Principal + agent keys: generated here (tweetnacl, self-hosted).
 * Cart: signed server-side by the demo merchant (POST /mandate/shop/demo/cart).
 * Verdict: POST /mandate/verify (stored as test data). Nothing is simulated.
 * canonicalize() mirrors sdk/src/canonical.ts byte for byte.
 */
(function () {
  const API = '/mandate';
  const T = (en, de) => (typeof lang !== 'undefined' && lang === 'de' ? de : en);
  const L = (en, de) => ({ en, de });            // label rendered in the current language
  const lbl = (l) => (typeof l === 'string' ? l : T(l.en, l.de));
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // base58 (bitcoin alphabet)
  const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  function b58enc(bytes) {
    let n = 0n; for (const b of bytes) n = n * 256n + BigInt(b);
    let out = ''; while (n > 0n) { out = A[Number(n % 58n)] + out; n /= 58n; }
    for (const b of bytes) { if (b === 0) out = '1' + out; else break; }
    return out;
  }
  function b58dec(str) {
    let n = 0n; for (const c of str) { const i = A.indexOf(c); if (i < 0) throw new Error('bad base58'); n = n * 58n + BigInt(i); }
    const bytes = []; while (n > 0n) { bytes.unshift(Number(n % 256n)); n /= 256n; }
    for (const c of str) { if (c === '1') bytes.unshift(0); else break; }
    return new Uint8Array(bytes);
  }
  // canonical JSON — same algorithm as the SDK
  function sortKeys(v) {
    if (v === null || v === undefined) return v;
    if (typeof v === 'number') { if (!Number.isSafeInteger(v) && !Number.isFinite(v)) throw new Error('unsafe number'); return v; }
    if (typeof v === 'string' || typeof v === 'boolean') return v;
    if (Array.isArray(v)) return v.map(sortKeys);
    if (typeof v === 'object') { const o = {}; for (const k of Object.keys(v).sort()) { if (v[k] !== undefined) o[k] = sortKeys(v[k]); } return o; }
    return v;
  }
  const canonicalize = (o) => JSON.stringify(sortKeys(o));
  const utf8 = (s) => new TextEncoder().encode(s);
  async function hashHex(o) {
    const d = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(canonicalize(o))));
    return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  const randHex = (n) => Array.from(nacl.randomBytes(n), (b) => b.toString(16).padStart(2, '0')).join('');

  let offset = 0; // server time - local time (seconds), from the Date header
  const serverNow = () => Math.floor(Date.now() / 1000) + offset;
  let pubkeyInfo = null;
  async function fetchPubkey() {
    const r = await fetch(`${API}/verifier/pubkey`, { cache: 'no-store' });
    const d = r.headers.get('date'); if (d) offset = Math.round((Date.parse(d) - Date.now()) / 1000);
    pubkeyInfo = await r.json();
    return pubkeyInfo;
  }

  const S = { principal: null, agent: null, signedMandate: null, verdicts: 0, remaining: null, revoked: false, lastBody: null, results: [] };

  async function newMandate() {
    if (!pubkeyInfo) await fetchPubkey();
    S.principal = nacl.sign.keyPair(); S.agent = nacl.sign.keyPair();
    const t = serverNow();
    const mandate = {
      version: '2',
      mandateId: `demo-${t.toString(36)}-${randHex(4)}`,
      principal: { scheme: 'ed25519', pubkey: b58enc(S.principal.publicKey) },
      agent: { id: 'browser-agent', scheme: 'ed25519', pubkey: b58enc(S.agent.publicKey) },
      constraints: { currency: 'EUR', maxTotal: 5000, categories: ['api_credits'], merchants: ['demo.fivefield'] },
      validFrom: t - 30,
      validUntil: t + 540,
      nonce: randHex(16),
      policy: { liabilityModel: 'mandate-scope-v1', disputeWindowSec: 0 },
    };
    const signature = b58enc(nacl.sign.detached(utf8(canonicalize(mandate)), S.principal.secretKey));
    S.signedMandate = { mandate, signature, mandateHash: await hashHex(mandate) };
    S.verdicts = 0; S.remaining = mandate.constraints.maxTotal; S.revoked = false; S.lastBody = null; S.results = [];
    $('ldMandate').textContent = JSON.stringify(S.signedMandate, null, 2);
    $('ldRequest').textContent = T('No request yet.', 'Noch kein Request.');
    $('ldResultBody').innerHTML = `<span class="ld-small">${T('New mandate signed in your browser. Pick a scenario.', 'Neues Mandat in Ihrem Browser signiert. Wählen Sie ein Szenario.')}</span>`;
    budgetLine();
  }
  function budgetLine() {
    const m = S.signedMandate?.mandate; if (!m) return;
    $('ldBudget').textContent = T(`budget left: ${S.remaining} of ${m.constraints.maxTotal}`, `Restbudget: ${S.remaining} von ${m.constraints.maxTotal}`) + (S.revoked ? T(' · REVOKED', ' · WIDERRUFEN') : '');
  }
  setInterval(() => {
    const m = S.signedMandate?.mandate; if (!m) return;
    const left = m.validUntil - serverNow();
    $('ldExpiry').textContent = left > 0 ? T(`mandate valid for ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`, `Mandat gültig noch ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`) : T('mandate expired — click “New mandate”', 'Mandat abgelaufen — „Neues Mandat“ klicken');
  }, 1000);

  async function cart(merchant, category, amount) {
    const r = await fetch(`${API}/shop/demo/cart`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ merchant, category, amount }) });
    const j = await r.json(); if (!r.ok) throw new Error(`demo cart: ${r.status} ${j.error || ''}`);
    return j.signedOrder;
  }
  async function attest(signedOrder) {
    const { merchantPubkey, cartSignature, ...plain } = signedOrder;
    const orderHash = await hashHex(plain);
    const attestation = {
      version: '1', agentId: 'browser-agent', agentPubkey: b58enc(S.agent.publicKey), modelVersion: 'browser-demo',
      mandateHash: S.signedMandate.mandateHash, orderHash, cartHash: orderHash,
      traceHash: await hashHex({ demo: 'browser', orderId: signedOrder.orderId }), timestamp: serverNow(),
    };
    return { attestation, signature: b58enc(nacl.sign.detached(utf8(canonicalize(attestation)), S.agent.secretKey)), attestationHash: await hashHex(attestation) };
  }
  async function send(body, label) {
    $('ldRequest').textContent = JSON.stringify(body, null, 2);
    const t0 = performance.now();
    const r = await fetch(`${API}/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const ms = performance.now() - t0;
    let j; try { j = await r.json(); } catch { j = { error: `HTTP ${r.status}` }; }
    if (j.verdictId) { S.verdicts++; if (j.decision === 'APPROVE' && typeof j.remainingBudget === 'number') S.remaining = j.remainingBudget; }
    budgetLine();
    return { label, status: r.status, ms, v: j };
  }
  async function order(merchant, category, amount, label) {
    const signedOrder = await cart(merchant, category, amount);
    const signedAttestation = await attest(signedOrder);
    const body = { signedMandate: S.signedMandate, signedOrder, signedAttestation };
    S.lastBody = body;
    return send(body, label);
  }
  const amountInput = () => { const a = Math.floor(Number($('ldAmount').value)); if (!Number.isSafeInteger(a) || a < 1 || a > 100000) throw new Error(T('Amount must be 1–100000 cents', 'Betrag muss 1–100000 Cent sein')); return a; };

  async function revoke() {
    const ts = serverNow();
    const m = S.signedMandate;
    const msg = canonicalize({ action: 'revoke', mandateHash: m.mandateHash, mandateId: m.mandate.mandateId, ts });
    const body = { mandateHash: m.mandateHash, principalPubkey: m.mandate.principal.pubkey, ts, signature: b58enc(nacl.sign.detached(utf8(msg), S.principal.secretKey)) };
    const r = await fetch(`${API}/mandates/${encodeURIComponent(m.mandate.mandateId)}/revoke`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) throw new Error(`revoke: ${r.status} ${j.error || ''}`);
    S.revoked = true; budgetLine();
    return j;
  }

  const SCEN = {
    inScope: async () => [await order('demo.fivefield', 'api_credits', amountInput(), L('In scope', 'In Scope'))],
    overBudget: async () => {
      const amt = Math.min(100000, (S.remaining ?? 5000) + 100);
      $('ldAmount').value = amt;
      return [await order('demo.fivefield', 'api_credits', amt, L(`Over budget (amount = remaining ${S.remaining} + 100)`, `Über Budget (Betrag = Rest ${S.remaining} + 100)`))];
    },
    wrongMerchant: async () => [await order('demo-other.fivefield', 'api_credits', amountInput(), L('Wrong merchant (cart from demo-other.fivefield)', 'Falscher Händler (Warenkorb von demo-other.fivefield)'))],
    wrongCategory: async () => [await order('demo.fivefield', 'hardware', amountInput(), L('Wrong category (hardware)', 'Falsche Kategorie (hardware)'))],
    replay: async () => {
      // a fresh in-scope order, then the byte-identical request a second time
      const first = await order('demo.fivefield', 'api_credits', amountInput(), L('Replay — first request', 'Replay — erster Request'));
      const again = await send(S.lastBody, L('Replay — same request again', 'Replay — derselbe Request noch einmal'));
      return [again, first];
    },
    revoke: async () => {
      const out = [];
      if (S.verdicts === 0) out.push(await order('demo.fivefield', 'api_credits', amountInput(), L('Order before revocation', 'Order vor dem Widerruf')));
      const t0 = performance.now(); const rv = await revoke(); const revMs = performance.now() - t0;
      const after = await order('demo.fivefield', 'api_credits', amountInput(), L(`After revocation (revoked at ${rv.revokedAt}, ${revMs.toFixed(0)} ms)`, `Nach dem Widerruf (widerrufen um ${rv.revokedAt}, ${revMs.toFixed(0)} ms)`));
      out.push(after);
      return out;
    },
  };

  function render() {
    const html = S.results.map((r, idx) => {
      const v = r.v;
      if (!v.verdictId) {
        return `<div style="margin-bottom:14px"><div class="ld-err"><strong>${esc(lbl(r.label))}</strong> — HTTP ${r.status}: ${esc(v.error || '')} ${esc(v.detail || '')}</div></div>`;
      }
      const cls = v.decision === 'APPROVE' ? 'ld-ok' : 'ld-err';
      const viol = (v.violations || []).map((x) => `<div><span class="ld-err">${esc(x.code)}</span> <span class="ld-small">${esc(x.detail)}</span></div>`).join('') || '—';
      const handler = v.timings?.handler != null ? T(` · verifier internal ${v.timings.handler.toFixed(1)} ms`, ` · im Verifier ${v.timings.handler.toFixed(1)} ms`) : '';
      return `<div style="margin-bottom:18px;padding-bottom:14px;border-bottom:1px solid var(--border)">
        <div style="margin-bottom:8px"><strong>${esc(lbl(r.label))}</strong> — <span class="${cls}" style="font-family:var(--mono)">${esc(v.decision)}</span> <span class="ld-small">HTTP ${r.status}</span></div>
        <dl class="ld-kv">
          <dt>decision</dt><dd class="${cls}">${esc(v.decision)}</dd>
          <dt>liability</dt><dd>${esc(v.liability)}</dd>
          <dt>violations</dt><dd>${viol}</dd>
          <dt>verdictId</dt><dd><a href="${API}/verdicts/${v.verdictId}" target="_blank" rel="noopener" style="color:var(--cyan)">${v.verdictId}</a> <span class="ld-small">(${T('opens /verdicts/', 'öffnet /verdicts/')}${v.verdictId})</span></dd>
          <dt>remainingBudget</dt><dd>${esc(v.remainingBudget)}</dd>
          <dt>wildcard</dt><dd>${esc(JSON.stringify(v.wildcard ?? null))}</dd>
          <dt>verdictTs</dt><dd>${esc(v.verdictTs)}</dd>
          <dt>verdictSignature</dt><dd>${esc(v.verdictSignature)}</dd>
          <dt>verifierPubkey</dt><dd>${esc(v.verifierPubkey)}</dd>
          <dt>${T('latency', 'Latenz')}</dt><dd>${T('browser → verifier → browser', 'Browser → Verifier → Browser')} ${r.ms.toFixed(0)} ms${handler}</dd>
        </dl>
        <div style="margin-top:10px"><button class="demo-btn" data-ldverify="${idx}">${T('Verify this signature in your browser', 'Diese Signatur im Browser prüfen')}</button> <span id="ldVer${idx}" class="ld-small">${r.check || ''}</span></div>
      </div>`;
    }).join('');
    $('ldResultBody').innerHTML = html || `<span class="ld-small">${T('Pick a scenario above.', 'Wählen Sie oben ein Szenario.')}</span>`;
  }

  async function verifySignature(idx) {
    const r = S.results[idx]; const v = r.v;
    const info = await fetchPubkey();
    let check;
    if (v.verifierPubkey !== info.current) {
      const rev = (info.revoked || []).find((k) => k.pubkey === v.verifierPubkey);
      check = rev ? `<span class="ld-err">${T('signed with a REVOKED key', 'mit WIDERRUFENEM Schlüssel signiert')}</span>` : `<span class="ld-err">${T('unknown signing key', 'unbekannter Signaturschlüssel')}</span>`;
    } else {
      const payload = canonicalize({
        attestationHash: v.attestationHash, decision: v.decision, liability: v.liability, mandateHash: v.mandateHash,
        orderHash: v.orderHash, remainingBudget: v.remainingBudget, ts: v.verdictTs, violations: v.violations, wildcard: v.wildcard,
      });
      const ok = nacl.sign.detached.verify(utf8(payload), b58dec(v.verdictSignature), b58dec(info.current));
      check = ok ? `<span class="ld-ok">✓ ${T('valid — Ed25519 signature checks against the current key from /verifier/pubkey', 'gültig — Ed25519-Signatur passt zum aktuellen Schlüssel aus /verifier/pubkey')}</span>`
                 : `<span class="ld-err">✗ ${T('INVALID', 'UNGÜLTIG')}</span>`;
    }
    r.check = check; render();
  }

  async function run(name) {
    const btns = document.querySelectorAll('#demo [data-ld], #ldNew');
    btns.forEach((b) => (b.disabled = true));
    try {
      if (!S.signedMandate || S.signedMandate.mandate.validUntil <= serverNow()) await newMandate();
      if (S.revoked) await newMandate(); // a revoked mandate cannot be used again
      const res = await SCEN[name]();
      S.results = res.concat(S.results).slice(0, 6);
      render();
    } catch (e) {
      $('ldResultBody').insertAdjacentHTML('afterbegin', `<div class="ld-err" style="margin-bottom:10px">${esc(e.message)}</div>`);
    } finally { btns.forEach((b) => (b.disabled = false)); }
  }

  document.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-ld]'); if (b) { run(b.getAttribute('data-ld')); return; }
    const vb = ev.target.closest('[data-ldverify]'); if (vb) { verifySignature(Number(vb.getAttribute('data-ldverify'))); return; }
    if (ev.target.closest('#ldNew')) newMandate();
  });
  window.ffDemoRerender = () => { budgetLine(); if (S.results.length) render(); };
  newMandate().catch((e) => { $('ldMandate').textContent = 'Could not reach the verifier: ' + e.message; });
})();
