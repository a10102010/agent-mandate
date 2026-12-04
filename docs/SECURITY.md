# Security notes

## 2026-12-04: Hosted verifier signing key was public, rotated

**What happened.** The secret Ed25519 key the hosted verifier uses to sign verdicts was committed in plain text in `docker-compose.yml` (`VERIFIER_SECRET_KEY`). It arrived in commit `25efbd3` ("Add mandate revocation and verdict signing"), dated **2026-10-31 23:58 CET**, and that commit is on `origin/master` of a public repository. Anyone who saw the repository could have produced verdict signatures that looked valid.

- Compromised public key: `G3ZYxY2AbWjESbhZMbuXmtGsxdiGL3EieWDm4LSZjpzG`
- Treated as compromised since: 2026-10-31T22:58:27Z (date of the commit)
- Revoked: 2026-12-04T17:15:40Z, when the production verifier was restarted with a new key
- New public key: `3nCR3VDT841qZsY42SdjX5Uz75as5C2Qe5mzCNeyyjEc`

**What is affected.**

- Hosted-verifier verdict signatures made with the old key. Production signed **5 verdicts** with it, IDs 64–68:
  - IDs 64–65 on 2026-10-31.
  - IDs 66–68 on 2026-12-04, produced by a test run that targets the live endpoint.
- Older verdicts (IDs 1–63, 2026-10-25 to 2026-10-31) are not signed at all. They do not depend on the key, but they carry no signature either.
- Not affected: on-chain verdict PDAs (Solana program). The program itself decides there, and it does not use this key.
- Not affected: mandate, attestation and cart signatures. Principals, agents and merchants sign those with their own keys.

**What was done.**

1. A new key was generated on the server and never left it. It lives in `~/.fivefield/verifier.env` (chmod 600), and `docker-compose.yml` loads it with `env_file`. The repository no longer contains any secret.
2. `GET /verifier/pubkey` returns `{ current, revoked: [{ pubkey, compromisedSince, revokedAt }] }`. The revoked list is kept in `services/verifier/src/revoked-keys.json`.
3. The verifier refuses to start if it is configured with a revoked key.
4. The evidence scripts reject any verdict signed with a revoked key ("signed with revoked key").
5. Old verdicts were **not** re-signed. Each verdict row keeps its `verifier_pubkey`, so it can be traced to the key that signed it.
6. Git history was **not** rewritten. The key cannot be un-published, so being transparent is the better choice.
7. Secret scan over the full history (gitleaks 8.30.1 plus targeted `git grep`):
   - Apart from this key, no secrets were found. The real database password and the admin token are not in any commit, and `.env.example` contains only placeholders.
   - gitleaks did not detect this base58 key by itself.

**How to check a verdict.** Look up its `verifier_pubkey`. If it appears in `revoked` and the verdict was signed after `compromisedSince`, do not rely on that signature.

## 2026-12-04: Merchant key was not bound to the merchant

**What was found.** The hosted verifier checked the cart signature against the `merchantPubkey` carried inside the order. It did not check whether that key belongs to `order.merchant`. A self-signed cart claiming "north7.ai" therefore passed the cart-signature check.

**Fix (branch `stripe-sandbox`, not yet deployed).**

- A merchant registry was added: table `merchants (merchant_id, pubkey, added_at, revoked_at)`.
- The verifier passes the active keys for `order.merchant` into `verifyOrder` as a parameter, so `verifyOrder` stays pure.
- A new violation, `MERCHANT_KEY_MISMATCH`, rejects the order with liability `AGENT_PROVIDER`.

**On-chain program: same class of gap, open.** `clear` checks an agent-supplied `merchant_hash` against the mandate's allowlist. It does not bind that hash to the `merchant` account that co-signs the cart and that later receives the hold. `order_hash` is also not recomputed from the order arguments. `settle` creates a hold for any `merchant` account without a scope check. Tracked separately; nothing has been changed yet.

## Also noted on 2026-12-04

- The production verifier still runs the older code. That code silently falls back to in-memory state when Postgres is unreachable. The fix (fail closed unless `VERIFIER_DEV_INMEMORY=1`) is on the branch and not yet deployed.
