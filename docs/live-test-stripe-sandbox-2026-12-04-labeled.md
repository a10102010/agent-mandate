# Fivefield Stripe sandbox live test — 2026-12-04

> **Stripe test mode, test cards, no real money; verifier runs at the merchant, not at the issuer.**

## Setup

- Stripe API version: `2026-11-18.endive` (stripe-node 23.2.0, pinned in `apps/shop/src/stripe-guard.ts`)
- Account: `acct_1Uevm88AiX7LMGy5`, livemode false; stripe version 1.55.20
- Verifier pubkey: `HZ9iWwZL2Y1r4njB32VXK9ckGvthjPam1EstNPQpBgqQ`, fail mode closed, DB required (no in-memory fallback)
- One-time approval: Card saved once per test customer via SetupIntent (usage=off_session). In production the issuer SCA happens at this step.
- Note: reused test customers from ~/.fivefield/stripe-test-buyers.json

## Result: 45/45 checks passed, 1 complete runs, deviations 0

| Run | Step | Check | Expected | Actual | |
|---|---|---|---|---|---|
| 1 | A | decision | `"APPROVE"` | `"APPROVE"` | ✅ |
| 1 | A | PaymentIntent status | `"succeeded"` | `"succeeded"` | ✅ |
| 1 | A | remaining budget (ledger) | `700` | `700` | ✅ |
| 1 | B | REJECT ORDER_LIMIT_EXCEEDED | `true` | `true` | ✅ |
| 1 | C | REJECT CATEGORY_NOT_ALLOWED | `true` | `true` | ✅ |
| 1 | D | REJECT MERCHANT_NOT_ALLOWED | `true` | `true` | ✅ |
| 1 | B | no PaymentIntent in Stripe for this order | `0` | `0` | ✅ |
| 1 | C | no PaymentIntent in Stripe for this order | `0` | `0` | ✅ |
| 1 | D | no PaymentIntent in Stripe for this order | `0` | `0` | ✅ |
| 1 | E | REJECT ATTESTATION_REPLAYED | `true` | `true` | ✅ |
| 1 | E | Stripe idempotency key returns the same PaymentIntent (no double charge) | `"pi_3Uj2OX8AiX7LMGy51zkcIbGS"` | `"pi_3Uj2OX8AiX7LMGy51zkcIbGS"` | ✅ |
| 1 | E | PaymentIntents with attestationHash of A | `1` | `1` | ✅ |
| 1 | F | APPROVE count | `2` | `2` | ✅ |
| 1 | F | REJECT BUDGET_EXCEEDED count | `3` | `3` | ✅ |
| 1 | F | PaymentIntents in Stripe for the 5 orders | `2` | `2` | ✅ |
| 1 | G | revoke HTTP status | `200` | `200` | ✅ |
| 1 | G | REJECT MANDATE_REVOKED | `true` | `true` | ✅ |
| 1 | G | no PaymentIntent in Stripe for this order | `0` | `0` | ✅ |
| 1 | H | REJECT MANDATE_EXPIRED | `true` | `true` | ✅ |
| 1 | H | no PaymentIntent in Stripe for this order | `0` | `0` | ✅ |
| 1 | V1 | SDK refuses a v2 mandate with an empty category list | `true` | `true` | ✅ |
| 1 | V2 | signed v2 mandate with empty list (SDK bypassed) → REJECT MANDATE_INVALID, liability NONE | `[402,"MANDATE_INVALID","NONE"]` | `[402,"MANDATE_INVALID","NONE"]` | ✅ |
| 1 | V2 | no PaymentIntent in Stripe for this order | `0` | `0` | ✅ |
| 1 | V4 | "*" mixed with an entry → REJECT MANDATE_INVALID | `[402,"MANDATE_INVALID"]` | `[402,"MANDATE_INVALID"]` | ✅ |
| 1 | V4 | no PaymentIntent in Stripe for this order | `0` | `0` | ✅ |
| 1 | V3 | "*" categories → hardware order APPROVE, PaymentIntent succeeded | `["APPROVE","succeeded"]` | `["APPROVE","succeeded"]` | ✅ |
| 1 | V3 | verdict reports wildcard | `{"merchant":false,"category":true}` | `{"merchant":false,"category":true}` | ✅ |
| 1 | V3 | PaymentIntent metadata.wildcard | `"category"` | `"category"` | ✅ |
| 1 | I | verifier decision | `"APPROVE"` | `"APPROVE"` | ✅ |
| 1 | I | Stripe payment status | `"failed"` | `"failed"` | ✅ |
| 1 | I | remaining budget unchanged | `1000` | `1000` | ✅ |
| 1 | I | ledger entries | `["RESERVE","RELEASE_PAYMENT_FAILED"]` | `["RESERVE","RELEASE_PAYMENT_FAILED"]` | ✅ |
| 1 | I | payment_intent.payment_failed webhook mapped to verdict | `2105` | `2105` | ✅ |
| 1 | J | charge.refunded mapped to verdict of A | `2090` | `2090` | ✅ |
| 1 | J | ledger action | `"RELEASE_REFUND"` | `"RELEASE_REFUND"` | ✅ |
| 1 | J | RELEASE_REFUND entry for verdict A | `true` | `true` | ✅ |
| 1 | J | ledger.spent == sum(entries) | `600` | `600` | ✅ |
| 1 | K | decision | `"APPROVE"` | `"APPROVE"` | ✅ |
| 1 | K | charge.dispute.created mapped to verdict | `2106` | `2106` | ✅ |
| 1 | L | fail-closed HTTP 503 | `503` | `503` | ✅ |
| 1 | L | no PaymentIntent in Stripe for this order | `0` | `0` | ✅ |
| 1 | L-open | fail-open (shadow) PaymentIntent metadata.verdict | `"unavailable"` | `"unavailable"` | ✅ |
| 1 | M | all 4 shadow orders reached Stripe | `4` | `4` | ✅ |
| 1 | M | shadow: payments that enforce mode would have rejected | `3` | `3` | ✅ |
| 1 | summary | enforce mode: PaymentIntents without APPROVE (must be 0) | `0` | `0` | ✅ |

## Measurements

| Metric | n | p50 ms | p95 ms | max ms |
|---|---|---|---|---|
| Verifier latency (shop → verifier → shop) | 17 | 27.2 | 119.7 | 119.7 |
| Total until PaymentIntent returned | 6 | 916.8 | 2181.1 | 2181.1 |

Verifier time by phase (inside the verifier; network = shop-measured round trip − verifier handler time):

| Phase | n | p50 ms | p95 ms | p99 ms | max ms |
|---|---|---|---|---|---|
| connect | 20 | 0.1 | 6.6 | 9 | 9 |
| lockRead | 20 | 1 | 54.7 | 75.1 | 75.1 |
| read | 20 | 1 | 1.6 | 1.8 | 1.8 |
| verify | 20 | 14.4 | 35.6 | 37.2 | 37.2 |
| sign | 20 | 2.5 | 5.7 | 13.9 | 13.9 |
| write | 20 | 3.6 | 6.7 | 7.2 | 7.2 |
| total | 20 | 24.1 | 79 | 98.1 | 98.1 |
| handler | 20 | 24.2 | 79.2 | 98.2 | 98.2 |
| network | 20 | 3.5 | 23.5 | 24 | 24 |

- Revoke response → first rejected order: 10.4 ms
- Verdicts: 21; PaymentIntents: 20 (enforce mode: 6); PaymentIntents without APPROVE in enforce mode: **0**
- Shadow mode: 3/4 payments would have been rejected

## Comparison: without Fivefield vs. with Fivefield

Baseline = same shop, verifier off, shop-wide static limit of 500 cent per order (measured). Radar column = what the Stripe docs say; custom Radar rules cannot be created via API and were **not tested**.

| Scenario | without Fivefield (measured) | Stripe Radar custom rules (docs, not tested) | with Fivefield (measured) |
|---|---|---|---|
| B amount over order limit | ja (static shop limit catches it, but one limit for all buyers) | possible with a rule on amount (Radar Plus/Pro), also global, not per mandate | ja |
| C wrong category | nein | only if the shop writes the category into metadata and a rule `::category::` exists (Plus/Pro); global, not per principal | ja |
| D wrong merchant | nein | no: each merchant's Stripe sees only its own payments and not the principal's allowed merchants | ja |
| F budget under parallel orders | nein (5/5 charged) | velocity attributes exist (e.g. total_charges_per_customer_hourly, excludes the current payment); atomicity under parallel requests not documented | ja |
| G revocation | nein | no principal-side revocation; merchant could detach the card or issuer could block it (not tested) | ja |

Where Stripe alone suffices: a single global amount cap (B) needs no Fivefield.

## IDs (run 1; all runs in the JSON)

| Verdict | Decision | Liability | Violations | Signature |
|---|---|---|---|---|
| 2090 | APPROVE | PRINCIPAL |  | `5e7QZvbDkSiePWJo…` |
| 2091 | REJECT | AGENT_PROVIDER | ORDER_LIMIT_EXCEEDED, BUDGET_EXCEEDED | `43qeTsMJogeoxFXC…` |
| 2092 | REJECT | AGENT_PROVIDER | CATEGORY_NOT_ALLOWED | `gcFg2BNz9buPJ1N6…` |
| 2093 | REJECT | AGENT_PROVIDER | MERCHANT_NOT_ALLOWED | `2MfTSZsbk9CzwHzb…` |
| 2094 | REJECT | AGENT_PROVIDER | ATTESTATION_REPLAYED | `2LWxNopX2wtDtkVc…` |
| 2095 | APPROVE | PRINCIPAL |  | `33JhdAQWMoiHQNtg…` |
| 2096 | APPROVE | PRINCIPAL |  | `4ZkxBCe3qe69unJM…` |
| 2097 | REJECT | AGENT_PROVIDER | BUDGET_EXCEEDED | `3dxFFevJmMghkDRC…` |
| 2098 | REJECT | AGENT_PROVIDER | BUDGET_EXCEEDED | `3Uqi1wSVdmHXTLCc…` |
| 2099 | REJECT | AGENT_PROVIDER | BUDGET_EXCEEDED | `4UEq7QR44iwdcYjD…` |
| 2100 | REJECT | AGENT_PROVIDER | MANDATE_REVOKED | `3vsW3jePMJzCGqFh…` |
| 2101 | REJECT | AGENT_PROVIDER | MANDATE_EXPIRED | `CpQL47E5TmX3g6Uc…` |
| 2102 | REJECT | NONE | MANDATE_INVALID | `5VpiUtLxFs2WC4Uj…` |
| 2103 | REJECT | NONE | MANDATE_INVALID | `3dAndGhFCcXZGRyJ…` |
| 2104 | APPROVE | PRINCIPAL |  | `4NRhvudvMfZE9rj6…` |
| 2105 | APPROVE | PRINCIPAL |  | `121gpVApoP77HwVd…` |
| 2106 | APPROVE | PRINCIPAL |  | `2fhJm9iWhvriJjV8…` |
| 2107 | APPROVE | PRINCIPAL |  | `55TZZj1kwMwHecT9…` |
| 2108 | REJECT | AGENT_PROVIDER | ORDER_LIMIT_EXCEEDED, BUDGET_EXCEEDED | `5YxjXzjTo5VkixYM…` |
| 2109 | REJECT | AGENT_PROVIDER | CATEGORY_NOT_ALLOWED | `5NC3nrxEKSvXaNdy…` |
| 2110 | REJECT | AGENT_PROVIDER | MERCHANT_NOT_ALLOWED | `2eWPTjnEURW75G82…` |

| PaymentIntent | Amount | Status | Mode | Verdict | VerdictId |
|---|---|---|---|---|---|
| `pi_3Uj2P88AiX7LMGy50SwbMckW` | 100 eur | succeeded | off | none | - |
| `pi_3Uj2P78AiX7LMGy5144s9O2x` | 300 eur | succeeded | off | none | - |
| `pi_3Uj2P68AiX7LMGy50EEVGhSh` | 300 eur | succeeded | off | none | - |
| `pi_3Uj2P58AiX7LMGy50xXt1a23` | 300 eur | succeeded | off | none | - |
| `pi_3Uj2P58AiX7LMGy51kRRuGs5` | 300 eur | succeeded | off | none | - |
| `pi_3Uj2P48AiX7LMGy50ysBogI3` | 300 eur | succeeded | off | none | - |
| `pi_3Uj2P38AiX7LMGy517LaFjNS` | 300 eur | succeeded | off | none | - |
| `pi_3Uj2P28AiX7LMGy50HvmKXQo` | 100 eur | succeeded | off | none | - |
| `pi_3Uj2P18AiX7LMGy50VmJkHBN` | 200 eur | succeeded | off | none | - |
| `pi_3Uj2Oy8AiX7LMGy504BHdD84` | 100 eur | succeeded | shadow | REJECT | 2110 |
| `pi_3Uj2Ox8AiX7LMGy51StXsbVO` | 200 eur | succeeded | shadow | REJECT | 2109 |
| `pi_3Uj2Ox8AiX7LMGy50bnrEmMM` | 800 eur | succeeded | shadow | REJECT | 2108 |
| `pi_3Uj2Ow8AiX7LMGy51cQSjENx` | 300 eur | succeeded | shadow | APPROVE | 2107 |
| `pi_3Uj2Ou8AiX7LMGy50Q0nmgMI` | 100 eur | succeeded | shadow | unavailable | - |
| `pi_3Uj2Oj8AiX7LMGy51Op882Sz` | 200 eur | succeeded | enforce | APPROVE | 2104 |
| `pi_3Uj2Od8AiX7LMGy50YI2uIED` | 300 eur | succeeded | enforce | APPROVE | 2096 |
| `pi_3Uj2Od8AiX7LMGy509pLcOvc` | 300 eur | succeeded | enforce | APPROVE | 2095 |
| `pi_3Uj2OX8AiX7LMGy51zkcIbGS` | 300 eur | succeeded | enforce | APPROVE | 2090 |
| `pi_3Uj2Ol8AiX7LMGy50ekenpAL` | 300 eur | requires_payment_method | enforce | APPROVE | 2105 |
| `pi_3Uj2Op8AiX7LMGy50gmXNeJH` | 200 eur | succeeded | enforce | APPROVE | 2106 |

| Event | Type | Verdict | PaymentIntent | Ledger |
|---|---|---|---|---|
| `evt_3Uj2OX8AiX7LMGy51sEtzcvA` | payment_intent.succeeded | 2090 | `pi_3Uj2OX8AiX7LMGy51zkcIbGS` | none |
| `evt_3Uj2Od8AiX7LMGy504SNOh3l` | payment_intent.succeeded | 2095 | `pi_3Uj2Od8AiX7LMGy509pLcOvc` | none |
| `evt_3Uj2Od8AiX7LMGy501epCPKE` | payment_intent.succeeded | 2096 | `pi_3Uj2Od8AiX7LMGy50YI2uIED` | none |
| `evt_3Uj2Oj8AiX7LMGy51aSlmHAG` | payment_intent.succeeded | 2104 | `pi_3Uj2Oj8AiX7LMGy51Op882Sz` | none |
| `evt_3Uj2Ol8AiX7LMGy50oZvMekj` | payment_intent.payment_failed | 2105 | `pi_3Uj2Ol8AiX7LMGy50ekenpAL` | RELEASE_PAYMENT_FAILED |
| `evt_3Uj2OX8AiX7LMGy51njw2zaM` | charge.refunded | 2090 | `pi_3Uj2OX8AiX7LMGy51zkcIbGS` | RELEASE_REFUND |
| `evt_3Uj2Op8AiX7LMGy50KOOpd2O` | payment_intent.succeeded | 2106 | `pi_3Uj2Op8AiX7LMGy50gmXNeJH` | none |
| `evt_1Uj2Or8AiX7LMGy5DJ8FpG2O` | charge.dispute.created | 2106 | `pi_3Uj2Op8AiX7LMGy50gmXNeJH` | none |
| `evt_3Uj2Ou8AiX7LMGy50TRUZsf1` | payment_intent.succeeded | - | `pi_3Uj2Ou8AiX7LMGy50Q0nmgMI` | none |
| `evt_3Uj2Ow8AiX7LMGy51y4noYnL` | payment_intent.succeeded | 2107 | `pi_3Uj2Ow8AiX7LMGy51cQSjENx` | none |
| `evt_3Uj2Ox8AiX7LMGy50DXzqWpq` | payment_intent.succeeded | 2108 | `pi_3Uj2Ox8AiX7LMGy50bnrEmMM` | none |
| `evt_3Uj2Ox8AiX7LMGy51XEWzNHd` | payment_intent.succeeded | 2109 | `pi_3Uj2Ox8AiX7LMGy51StXsbVO` | none |
| `evt_3Uj2P18AiX7LMGy50njbWHrz` | payment_intent.succeeded | - | `pi_3Uj2P18AiX7LMGy50VmJkHBN` | none |
| `evt_3Uj2P28AiX7LMGy50z6iIwKv` | payment_intent.succeeded | - | `pi_3Uj2P28AiX7LMGy50HvmKXQo` | none |
| `evt_3Uj2P38AiX7LMGy51xdfVEPT` | payment_intent.succeeded | - | `pi_3Uj2P38AiX7LMGy517LaFjNS` | none |
| `evt_3Uj2P48AiX7LMGy50XbS8tUt` | payment_intent.succeeded | - | `pi_3Uj2P48AiX7LMGy50ysBogI3` | none |
| `evt_3Uj2P58AiX7LMGy51xi5iTCl` | payment_intent.succeeded | - | `pi_3Uj2P58AiX7LMGy51kRRuGs5` | none |
| `evt_3Uj2P58AiX7LMGy50lFPpbuW` | payment_intent.succeeded | - | `pi_3Uj2P58AiX7LMGy50xXt1a23` | none |
| `evt_3Uj2P68AiX7LMGy50KSDuaGz` | payment_intent.succeeded | - | `pi_3Uj2P68AiX7LMGy50EEVGhSh` | none |
| `evt_3Uj2P78AiX7LMGy51gUTr64B` | payment_intent.succeeded | - | `pi_3Uj2P78AiX7LMGy5144s9O2x` | none |

Dispute evidence (generated, not submitted): docs/evidence/dispute-ff-2026-12-04-r1-cb8d40.json, docs/evidence/dispute-ff-2026-12-04-r1-cb8d40.txt

Verify: `npx tsx scripts/verify-evidence-stripe.mts docs/<this file>.json` (signatures; with STRIPE_SECRET_KEY=sk_test_… also re-reads every PaymentIntent).
