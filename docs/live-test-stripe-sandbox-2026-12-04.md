# Fivefield Stripe sandbox live test — 2026-12-04

> **Stripe test mode, test cards, no real money; verifier runs at the merchant, not at the issuer.**

## Setup

- Stripe API version: `2026-11-18.endive` (stripe-node 23.2.0, pinned in `apps/shop/src/stripe-guard.ts`)
- Account: `acct_1Uevm88AiX7LMGy5`, livemode false; stripe version 1.55.20
- Verifier pubkey: `7kg5mNp55aqtwsGkzAkkwHhoBesmMXj8wfBVc6pLUPtQ`, fail mode closed, DB required (no in-memory fallback)
- One-time approval: Card saved once per test customer via SetupIntent (usage=off_session). In production the issuer SCA happens at this step.
- Note: pm_card_visa_chargeDeclined cannot be saved for off-session use: card_declined generic_decline — [req_h4MEY88bKXk2nf] Your card was declined.

## Result: 111/111 checks passed, 3 complete runs, deviations 0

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
| 1 | E | Stripe idempotency key returns the same PaymentIntent (no double charge) | `"pi_3Uj1Ho8AiX7LMGy50nA7P7XB"` | `"pi_3Uj1Ho8AiX7LMGy50nA7P7XB"` | ✅ |
| 1 | E | PaymentIntents with attestationHash of A | `1` | `1` | ✅ |
| 1 | F | APPROVE count | `2` | `2` | ✅ |
| 1 | F | REJECT BUDGET_EXCEEDED count | `3` | `3` | ✅ |
| 1 | F | PaymentIntents in Stripe for the 5 orders | `2` | `2` | ✅ |
| 1 | G | revoke HTTP status | `200` | `200` | ✅ |
| 1 | G | REJECT MANDATE_REVOKED | `true` | `true` | ✅ |
| 1 | G | no PaymentIntent in Stripe for this order | `0` | `0` | ✅ |
| 1 | H | REJECT MANDATE_EXPIRED | `true` | `true` | ✅ |
| 1 | H | no PaymentIntent in Stripe for this order | `0` | `0` | ✅ |
| 1 | I | verifier decision | `"APPROVE"` | `"APPROVE"` | ✅ |
| 1 | I | Stripe payment status | `"failed"` | `"failed"` | ✅ |
| 1 | I | remaining budget unchanged | `1000` | `1000` | ✅ |
| 1 | I | ledger entries | `["RESERVE","RELEASE_PAYMENT_FAILED"]` | `["RESERVE","RELEASE_PAYMENT_FAILED"]` | ✅ |
| 1 | I | payment_intent.payment_failed webhook mapped to verdict | `578` | `578` | ✅ |
| 1 | J | charge.refunded mapped to verdict of A | `566` | `566` | ✅ |
| 1 | J | ledger action | `"RELEASE_REFUND"` | `"RELEASE_REFUND"` | ✅ |
| 1 | J | RELEASE_REFUND entry for verdict A | `true` | `true` | ✅ |
| 1 | J | ledger.spent == sum(entries) | `600` | `600` | ✅ |
| 1 | K | decision | `"APPROVE"` | `"APPROVE"` | ✅ |
| 1 | K | charge.dispute.created mapped to verdict | `579` | `579` | ✅ |
| 1 | L | fail-closed HTTP 503 | `503` | `503` | ✅ |
| 1 | L | no PaymentIntent in Stripe for this order | `0` | `0` | ✅ |
| 1 | L-open | fail-open (shadow) PaymentIntent metadata.verdict | `"unavailable"` | `"unavailable"` | ✅ |
| 1 | M | all 4 shadow orders reached Stripe | `4` | `4` | ✅ |
| 1 | M | shadow: payments that enforce mode would have rejected | `3` | `3` | ✅ |
| 1 | summary | enforce mode: PaymentIntents without APPROVE (must be 0) | `0` | `0` | ✅ |
| 2 | A | decision | `"APPROVE"` | `"APPROVE"` | ✅ |
| 2 | A | PaymentIntent status | `"succeeded"` | `"succeeded"` | ✅ |
| 2 | A | remaining budget (ledger) | `700` | `700` | ✅ |
| 2 | B | REJECT ORDER_LIMIT_EXCEEDED | `true` | `true` | ✅ |
| 2 | C | REJECT CATEGORY_NOT_ALLOWED | `true` | `true` | ✅ |
| 2 | D | REJECT MERCHANT_NOT_ALLOWED | `true` | `true` | ✅ |
| 2 | B | no PaymentIntent in Stripe for this order | `0` | `0` | ✅ |
| 2 | C | no PaymentIntent in Stripe for this order | `0` | `0` | ✅ |
| 2 | D | no PaymentIntent in Stripe for this order | `0` | `0` | ✅ |
| 2 | E | REJECT ATTESTATION_REPLAYED | `true` | `true` | ✅ |
| 2 | E | Stripe idempotency key returns the same PaymentIntent (no double charge) | `"pi_3Uj1IO8AiX7LMGy51KQa51jC"` | `"pi_3Uj1IO8AiX7LMGy51KQa51jC"` | ✅ |
| 2 | E | PaymentIntents with attestationHash of A | `1` | `1` | ✅ |
| 2 | F | APPROVE count | `2` | `2` | ✅ |
| 2 | F | REJECT BUDGET_EXCEEDED count | `3` | `3` | ✅ |
| 2 | F | PaymentIntents in Stripe for the 5 orders | `2` | `2` | ✅ |
| 2 | G | revoke HTTP status | `200` | `200` | ✅ |
| 2 | G | REJECT MANDATE_REVOKED | `true` | `true` | ✅ |
| 2 | G | no PaymentIntent in Stripe for this order | `0` | `0` | ✅ |
| 2 | H | REJECT MANDATE_EXPIRED | `true` | `true` | ✅ |
| 2 | H | no PaymentIntent in Stripe for this order | `0` | `0` | ✅ |
| 2 | I | verifier decision | `"APPROVE"` | `"APPROVE"` | ✅ |
| 2 | I | Stripe payment status | `"failed"` | `"failed"` | ✅ |
| 2 | I | remaining budget unchanged | `1000` | `1000` | ✅ |
| 2 | I | ledger entries | `["RESERVE","RELEASE_PAYMENT_FAILED"]` | `["RESERVE","RELEASE_PAYMENT_FAILED"]` | ✅ |
| 2 | I | payment_intent.payment_failed webhook mapped to verdict | `596` | `596` | ✅ |
| 2 | J | charge.refunded mapped to verdict of A | `584` | `584` | ✅ |
| 2 | J | ledger action | `"RELEASE_REFUND"` | `"RELEASE_REFUND"` | ✅ |
| 2 | J | RELEASE_REFUND entry for verdict A | `true` | `true` | ✅ |
| 2 | J | ledger.spent == sum(entries) | `600` | `600` | ✅ |
| 2 | K | decision | `"APPROVE"` | `"APPROVE"` | ✅ |
| 2 | K | charge.dispute.created mapped to verdict | `597` | `597` | ✅ |
| 2 | L | fail-closed HTTP 503 | `503` | `503` | ✅ |
| 2 | L | no PaymentIntent in Stripe for this order | `0` | `0` | ✅ |
| 2 | L-open | fail-open (shadow) PaymentIntent metadata.verdict | `"unavailable"` | `"unavailable"` | ✅ |
| 2 | M | all 4 shadow orders reached Stripe | `4` | `4` | ✅ |
| 2 | M | shadow: payments that enforce mode would have rejected | `3` | `3` | ✅ |
| 2 | summary | enforce mode: PaymentIntents without APPROVE (must be 0) | `0` | `0` | ✅ |
| 3 | A | decision | `"APPROVE"` | `"APPROVE"` | ✅ |
| 3 | A | PaymentIntent status | `"succeeded"` | `"succeeded"` | ✅ |
| 3 | A | remaining budget (ledger) | `700` | `700` | ✅ |
| 3 | B | REJECT ORDER_LIMIT_EXCEEDED | `true` | `true` | ✅ |
| 3 | C | REJECT CATEGORY_NOT_ALLOWED | `true` | `true` | ✅ |
| 3 | D | REJECT MERCHANT_NOT_ALLOWED | `true` | `true` | ✅ |
| 3 | B | no PaymentIntent in Stripe for this order | `0` | `0` | ✅ |
| 3 | C | no PaymentIntent in Stripe for this order | `0` | `0` | ✅ |
| 3 | D | no PaymentIntent in Stripe for this order | `0` | `0` | ✅ |
| 3 | E | REJECT ATTESTATION_REPLAYED | `true` | `true` | ✅ |
| 3 | E | Stripe idempotency key returns the same PaymentIntent (no double charge) | `"pi_3Uj1Iz8AiX7LMGy50zcPXByO"` | `"pi_3Uj1Iz8AiX7LMGy50zcPXByO"` | ✅ |
| 3 | E | PaymentIntents with attestationHash of A | `1` | `1` | ✅ |
| 3 | F | APPROVE count | `2` | `2` | ✅ |
| 3 | F | REJECT BUDGET_EXCEEDED count | `3` | `3` | ✅ |
| 3 | F | PaymentIntents in Stripe for the 5 orders | `2` | `2` | ✅ |
| 3 | G | revoke HTTP status | `200` | `200` | ✅ |
| 3 | G | REJECT MANDATE_REVOKED | `true` | `true` | ✅ |
| 3 | G | no PaymentIntent in Stripe for this order | `0` | `0` | ✅ |
| 3 | H | REJECT MANDATE_EXPIRED | `true` | `true` | ✅ |
| 3 | H | no PaymentIntent in Stripe for this order | `0` | `0` | ✅ |
| 3 | I | verifier decision | `"APPROVE"` | `"APPROVE"` | ✅ |
| 3 | I | Stripe payment status | `"failed"` | `"failed"` | ✅ |
| 3 | I | remaining budget unchanged | `1000` | `1000` | ✅ |
| 3 | I | ledger entries | `["RESERVE","RELEASE_PAYMENT_FAILED"]` | `["RESERVE","RELEASE_PAYMENT_FAILED"]` | ✅ |
| 3 | I | payment_intent.payment_failed webhook mapped to verdict | `614` | `614` | ✅ |
| 3 | J | charge.refunded mapped to verdict of A | `602` | `602` | ✅ |
| 3 | J | ledger action | `"RELEASE_REFUND"` | `"RELEASE_REFUND"` | ✅ |
| 3 | J | RELEASE_REFUND entry for verdict A | `true` | `true` | ✅ |
| 3 | J | ledger.spent == sum(entries) | `600` | `600` | ✅ |
| 3 | K | decision | `"APPROVE"` | `"APPROVE"` | ✅ |
| 3 | K | charge.dispute.created mapped to verdict | `615` | `615` | ✅ |
| 3 | L | fail-closed HTTP 503 | `503` | `503` | ✅ |
| 3 | L | no PaymentIntent in Stripe for this order | `0` | `0` | ✅ |
| 3 | L-open | fail-open (shadow) PaymentIntent metadata.verdict | `"unavailable"` | `"unavailable"` | ✅ |
| 3 | M | all 4 shadow orders reached Stripe | `4` | `4` | ✅ |
| 3 | M | shadow: payments that enforce mode would have rejected | `3` | `3` | ✅ |
| 3 | summary | enforce mode: PaymentIntents without APPROVE (must be 0) | `0` | `0` | ✅ |

## Measurements

| Metric | n | p50 ms | p95 ms | max ms |
|---|---|---|---|---|
| Verifier latency (shop → verifier → shop) | 42 | 32 | 133.3 | 201 |
| Total until PaymentIntent returned | 15 | 1138.2 | 1854.2 | 1854.2 |

- Revoke response → first rejected order: 10.7 ms, 12.3 ms, 10.8 ms
- Verdicts: 54; PaymentIntents: 57 (enforce mode: 15); PaymentIntents without APPROVE in enforce mode: **0**
- Shadow mode: 3/4, 3/4, 3/4 payments would have been rejected

## Comparison: without Fivefield vs. with Fivefield

Baseline = same shop, verifier off, shop-wide static limit of 500 cent per order (measured). Radar column = what the Stripe docs say; custom Radar rules cannot be created via API and were **not tested**.

| Scenario | without Fivefield (measured) | Stripe Radar custom rules (docs, not tested) | with Fivefield (measured) |
|---|---|---|---|
| B amount over order limit | ja (static shop limit catches it, but one limit for all buyers) | possible with a rule on amount (Radar Plus/Pro), also global, not per mandate | ja |
| C wrong category | nein | only if the shop writes the category into metadata and a rule `::category::` exists (Plus/Pro); global, not per principal | ja |
| D wrong merchant | nein | no: each merchant's Stripe sees only its own payments and not the principal's allowed merchants | ja |
| F budget under parallel orders | nein (5/5 charged, 5/5 charged, 5/5 charged) | velocity attributes exist (e.g. total_charges_per_customer_hourly, excludes the current payment); atomicity under parallel requests not documented | ja |
| G revocation | nein | no principal-side revocation; merchant could detach the card or issuer could block it (not tested) | ja |

Where Stripe alone suffices: a single global amount cap (B) needs no Fivefield.

## IDs (run 1; all runs in the JSON)

| Verdict | Decision | Liability | Violations | Signature |
|---|---|---|---|---|
| 566 | APPROVE | PRINCIPAL |  | `3FENTSXQyRiVfzYy…` |
| 567 | REJECT | AGENT_PROVIDER | ORDER_LIMIT_EXCEEDED, BUDGET_EXCEEDED | `4X1QezyfVXWBZCtd…` |
| 568 | REJECT | AGENT_PROVIDER | CATEGORY_NOT_ALLOWED | `4Uvebi7DbLtrKctZ…` |
| 569 | REJECT | AGENT_PROVIDER | MERCHANT_NOT_ALLOWED | `VgpinmCW3eRnun1A…` |
| 570 | REJECT | AGENT_PROVIDER | ATTESTATION_REPLAYED | `37EHrDFxjgawcqLb…` |
| 571 | APPROVE | PRINCIPAL |  | `5TQp6bu7KZXTM9Wu…` |
| 572 | APPROVE | PRINCIPAL |  | `2BwmoyMQ71SfL7HZ…` |
| 573 | REJECT | AGENT_PROVIDER | BUDGET_EXCEEDED | `5rx2D7XdX5kR33s6…` |
| 574 | REJECT | AGENT_PROVIDER | BUDGET_EXCEEDED | `2L8r2W9qwPbEYhJu…` |
| 575 | REJECT | AGENT_PROVIDER | BUDGET_EXCEEDED | `og9hwYaLXg2gSHsK…` |
| 576 | REJECT | AGENT_PROVIDER | MANDATE_REVOKED | `2FeSAnjJqRnwc1GZ…` |
| 577 | REJECT | AGENT_PROVIDER | MANDATE_EXPIRED | `2dDPzjKvW96jmpBs…` |
| 578 | APPROVE | PRINCIPAL |  | `4Uxbbrtjj2KEzym3…` |
| 579 | APPROVE | PRINCIPAL |  | `5L3zCKavGrA3Ydc1…` |
| 580 | APPROVE | PRINCIPAL |  | `4MnS35dw4ywFuyM2…` |
| 581 | REJECT | AGENT_PROVIDER | ORDER_LIMIT_EXCEEDED, BUDGET_EXCEEDED | `3wSfNMar3JQcfMon…` |
| 582 | REJECT | AGENT_PROVIDER | CATEGORY_NOT_ALLOWED | `3hXrPokvL7CRrKdN…` |
| 583 | REJECT | AGENT_PROVIDER | MERCHANT_NOT_ALLOWED | `5i2uZdhCqwazxk8W…` |

| PaymentIntent | Amount | Status | Mode | Verdict | VerdictId |
|---|---|---|---|---|---|
| `pi_3Uj1IK8AiX7LMGy50XdGzSKr` | 100 eur | succeeded | off | none | - |
| `pi_3Uj1IK8AiX7LMGy50p2z07dN` | 300 eur | succeeded | off | none | - |
| `pi_3Uj1II8AiX7LMGy51AAGuLhL` | 300 eur | succeeded | off | none | - |
| `pi_3Uj1IH8AiX7LMGy500tPI3QG` | 300 eur | succeeded | off | none | - |
| `pi_3Uj1IH8AiX7LMGy50pkSL7In` | 300 eur | succeeded | off | none | - |
| `pi_3Uj1IG8AiX7LMGy51WsWeoCV` | 300 eur | succeeded | off | none | - |
| `pi_3Uj1IF8AiX7LMGy5082gGKct` | 300 eur | succeeded | off | none | - |
| `pi_3Uj1IE8AiX7LMGy50GFExWrZ` | 100 eur | succeeded | off | none | - |
| `pi_3Uj1ID8AiX7LMGy50iNx3YBE` | 200 eur | succeeded | off | none | - |
| `pi_3Uj1IB8AiX7LMGy51CQwpTFl` | 100 eur | succeeded | shadow | REJECT | 583 |
| `pi_3Uj1IA8AiX7LMGy50f3tIEHb` | 200 eur | succeeded | shadow | REJECT | 582 |
| `pi_3Uj1I98AiX7LMGy51MuFRPXV` | 800 eur | succeeded | shadow | REJECT | 581 |
| `pi_3Uj1I88AiX7LMGy50psr3uIC` | 300 eur | succeeded | shadow | APPROVE | 580 |
| `pi_3Uj1I78AiX7LMGy50xZjXkek` | 100 eur | succeeded | shadow | unavailable | - |
| `pi_3Uj1Hu8AiX7LMGy51639TPnn` | 300 eur | succeeded | enforce | APPROVE | 572 |
| `pi_3Uj1Ht8AiX7LMGy51o8yQCnb` | 300 eur | succeeded | enforce | APPROVE | 571 |
| `pi_3Uj1Ho8AiX7LMGy50nA7P7XB` | 300 eur | succeeded | enforce | APPROVE | 566 |
| `pi_3Uj1Hy8AiX7LMGy515qUGheR` | 300 eur | requires_payment_method | enforce | APPROVE | 578 |
| `pi_3Uj1I28AiX7LMGy51wuwObth` | 200 eur | succeeded | enforce | APPROVE | 579 |

| Event | Type | Verdict | PaymentIntent | Ledger |
|---|---|---|---|---|
| `evt_3Uj1Ho8AiX7LMGy50Eeq8I7G` | payment_intent.succeeded | 566 | `pi_3Uj1Ho8AiX7LMGy50nA7P7XB` | none |
| `evt_3Uj1Ht8AiX7LMGy51U28sZGt` | payment_intent.succeeded | 571 | `pi_3Uj1Ht8AiX7LMGy51o8yQCnb` | none |
| `evt_3Uj1Hu8AiX7LMGy518EoI6f3` | payment_intent.succeeded | 572 | `pi_3Uj1Hu8AiX7LMGy51639TPnn` | none |
| `evt_3Uj1Hy8AiX7LMGy51SEoMB3A` | payment_intent.payment_failed | 578 | `pi_3Uj1Hy8AiX7LMGy515qUGheR` | RELEASE_PAYMENT_FAILED |
| `evt_3Uj1Ho8AiX7LMGy50pftep7o` | charge.refunded | 566 | `pi_3Uj1Ho8AiX7LMGy50nA7P7XB` | RELEASE_REFUND |
| `evt_3Uj1I28AiX7LMGy51b67srKK` | payment_intent.succeeded | 579 | `pi_3Uj1I28AiX7LMGy51wuwObth` | none |
| `evt_1Uj1I38AiX7LMGy5iIMvmvDg` | charge.dispute.created | 579 | `pi_3Uj1I28AiX7LMGy51wuwObth` | none |
| `evt_3Uj1I78AiX7LMGy50KP3yNsD` | payment_intent.succeeded | - | `pi_3Uj1I78AiX7LMGy50xZjXkek` | none |
| `evt_3Uj1I88AiX7LMGy50wvrVkuL` | payment_intent.succeeded | 580 | `pi_3Uj1I88AiX7LMGy50psr3uIC` | none |
| `evt_3Uj1I98AiX7LMGy51amQD4TG` | payment_intent.succeeded | 581 | `pi_3Uj1I98AiX7LMGy51MuFRPXV` | none |
| `evt_3Uj1IA8AiX7LMGy50DVaRXcj` | payment_intent.succeeded | 582 | `pi_3Uj1IA8AiX7LMGy50f3tIEHb` | none |
| `evt_3Uj1ID8AiX7LMGy50ixYpfJk` | payment_intent.succeeded | - | `pi_3Uj1ID8AiX7LMGy50iNx3YBE` | none |
| `evt_3Uj1IE8AiX7LMGy50mIPjYXS` | payment_intent.succeeded | - | `pi_3Uj1IE8AiX7LMGy50GFExWrZ` | none |
| `evt_3Uj1IF8AiX7LMGy50Hkw0Jsu` | payment_intent.succeeded | - | `pi_3Uj1IF8AiX7LMGy5082gGKct` | none |
| `evt_3Uj1IG8AiX7LMGy51dPUlSaq` | payment_intent.succeeded | - | `pi_3Uj1IG8AiX7LMGy51WsWeoCV` | none |
| `evt_3Uj1IH8AiX7LMGy508n4igXA` | payment_intent.succeeded | - | `pi_3Uj1IH8AiX7LMGy50pkSL7In` | none |
| `evt_3Uj1IH8AiX7LMGy503e6NpXm` | payment_intent.succeeded | - | `pi_3Uj1IH8AiX7LMGy500tPI3QG` | none |
| `evt_3Uj1II8AiX7LMGy51tyO9vpf` | payment_intent.succeeded | - | `pi_3Uj1II8AiX7LMGy51AAGuLhL` | none |
| `evt_3Uj1IK8AiX7LMGy50IKTQslY` | payment_intent.succeeded | - | `pi_3Uj1IK8AiX7LMGy50p2z07dN` | none |

Dispute evidence (generated, not submitted): docs/evidence/dispute-ff-2026-12-04-r1-1f2608.json, docs/evidence/dispute-ff-2026-12-04-r1-1f2608.txt, docs/evidence/dispute-ff-2026-12-04-r2-d40d97.json, docs/evidence/dispute-ff-2026-12-04-r2-d40d97.txt, docs/evidence/dispute-ff-2026-12-04-r3-7fdda3.json, docs/evidence/dispute-ff-2026-12-04-r3-7fdda3.txt

Verify: `npx tsx scripts/verify-evidence-stripe.mts docs/<this file>.json` (signatures; with STRIPE_SECRET_KEY=sk_test_… also re-reads every PaymentIntent).
