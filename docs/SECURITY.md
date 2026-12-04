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

## 2026-12-04: On-chain program — settle does not bind the payout to the cleared merchant (open, fix in progress)

**Affected:** Solana program `EKRPj4JfLPuBWuqVmC1bA3S4Z7PdR4gAzdqUk36Xt1zV`, **devnet only**.

- No mainnet deploy has happened. Checked 2026-12-04 against mainnet-beta: the account does not exist.
- No real funds are affected. The devnet runs used test tokens (tUSDC).

**Findings.**

1. **`clear` accepts a free `merchant_hash`.** The program checks the agent-supplied `merchant_hash` against the mandate's merchant allowlist. It does not bind that hash to the `merchant` account that co-signs the cart. An allowed merchant's hash can therefore be paired with any merchant account.
2. **`order_hash` is not recomputed.** The signatures cover `order_hash`, but the program does not derive it from the order fields it is given (merchant, items, prices, total, currency). Those fields can differ from the order that was actually signed.
3. **`settle` is not tied to a verdict.** `settle` creates a hold for any `merchant` account and any amount within budget, time window and currency. It requires no APPROVE verdict and runs no merchant or category scope check. `release` then lets that account claim the hold after the dispute window.

**Consequence.** The claim "out-of-scope funds never leave escrow" (CLAUDE.md, Invariant 4) holds for the scope checks inside `clear`. It does **not** hold end to end, because the payout path (`settle` → `release`) is not bound to what `clear` approved. The landing page now says so.

**Fix (branch `onchain-binding`, not deployed).**

- `clear` recomputes `order_hash` from the order fields and binds the merchant to the merchant account.
- The verdict PDA stores merchant account, amount, mint and order hash.
- `settle` accepts only an APPROVE verdict and pays exactly that merchant exactly that amount, exactly once.
- Six attack tests cover the cases above.
- Mainnet stays blocked until this fix is deployed and verified on devnet.

## Also noted on 2026-12-04

- The production verifier still runs the older code. That code silently falls back to in-memory state when Postgres is unreachable. The fix (fail closed unless `VERIFIER_DEV_INMEMORY=1`) is on the branch and not yet deployed.
