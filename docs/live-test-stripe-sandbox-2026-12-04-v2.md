# Fivefield Stripe sandbox live test — 2026-12-04

> **Stripe test mode, test cards, no real money; verifier runs at the merchant, not at the issuer.**

## Setup

- Stripe API version: `2026-11-18.endive` (stripe-node 23.2.0, pinned in `apps/shop/src/stripe-guard.ts`)
- Account: `acct_1Uevm88AiX7LMGy5`, livemode false; stripe version 1.55.20
- Verifier pubkey: `57TGQ7afWNvkUny2PdxkxsdGxdPXWMsLApfMd5JsvAcD`, fail mode closed, DB required (no in-memory fallback)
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
| 1 | E | Stripe idempotency key returns the same PaymentIntent (no double charge) | `"pi_3Uj1bD8AiX7LMGy50dWWWxPS"` | `"pi_3Uj1bD8AiX7LMGy50dWWWxPS"` | ✅ |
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
| 1 | I | payment_intent.payment_failed webhook mapped to verdict | `824` | `824` | ✅ |
| 1 | J | charge.refunded mapped to verdict of A | `809` | `809` | ✅ |
| 1 | J | ledger action | `"RELEASE_REFUND"` | `"RELEASE_REFUND"` | ✅ |
| 1 | J | RELEASE_REFUND entry for verdict A | `true` | `true` | ✅ |
| 1 | J | ledger.spent == sum(entries) | `600` | `600` | ✅ |
| 1 | K | decision | `"APPROVE"` | `"APPROVE"` | ✅ |
| 1 | K | charge.dispute.created mapped to verdict | `825` | `825` | ✅ |
| 1 | L | fail-closed HTTP 503 | `503` | `503` | ✅ |
| 1 | L | no PaymentIntent in Stripe for this order | `0` | `0` | ✅ |
| 1 | L-open | fail-open (shadow) PaymentIntent metadata.verdict | `"unavailable"` | `"unavailable"` | ✅ |
| 1 | M | all 4 shadow orders reached Stripe | `4` | `4` | ✅ |
| 1 | M | shadow: payments that enforce mode would have rejected | `3` | `3` | ✅ |
| 1 | summary | enforce mode: PaymentIntents without APPROVE (must be 0) | `0` | `0` | ✅ |

## Measurements

| Metric | n | p50 ms | p95 ms | max ms |
|---|---|---|---|---|
| Verifier latency (shop → verifier → shop) | 17 | 28.8 | 113.9 | 113.9 |
| Total until PaymentIntent returned | 6 | 835.1 | 1653.8 | 1653.8 |

Verifier time by phase (inside the verifier; network = shop-measured round trip − verifier handler time):

| Phase | n | p50 ms | p95 ms | p99 ms | max ms |
|---|---|---|---|---|---|
| connect | 20 | 0.1 | 6.4 | 7.9 | 7.9 |
| lockRead | 20 | 1.2 | 52.4 | 75.4 | 75.4 |
| read | 20 | 0.8 | 1.4 | 2 | 2 |
| verify | 20 | 14.2 | 29.1 | 29.8 | 29.8 |
| sign | 20 | 2.6 | 4.9 | 5.5 | 5.5 |
| write | 20 | 3.8 | 6.6 | 7.4 | 7.4 |
| total | 20 | 25.8 | 79.8 | 97.4 | 97.4 |
| handler | 20 | 25.9 | 79.9 | 97.4 | 97.4 |
| network | 20 | 3.4 | 18.7 | 21.6 | 21.6 |

- Revoke response → first rejected order: 9.7 ms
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
| 809 | APPROVE | PRINCIPAL |  | `3mppgoUnVtJMUy1y…` |
| 810 | REJECT | AGENT_PROVIDER | ORDER_LIMIT_EXCEEDED, BUDGET_EXCEEDED | `QZeHGKMaD1E6pMUZ…` |
| 811 | REJECT | AGENT_PROVIDER | CATEGORY_NOT_ALLOWED | `hys93Xj1U1GdYwqk…` |
| 812 | REJECT | AGENT_PROVIDER | MERCHANT_NOT_ALLOWED | `BszF1XPLdzhvX6tu…` |
| 813 | REJECT | AGENT_PROVIDER | ATTESTATION_REPLAYED | `23hVbjio6EV4LAZi…` |
| 814 | APPROVE | PRINCIPAL |  | `4smv2bBnjm18XYno…` |
| 815 | APPROVE | PRINCIPAL |  | `2Mq1dyNfvnfT9msV…` |
| 816 | REJECT | AGENT_PROVIDER | BUDGET_EXCEEDED | `oJFtLHVw7J8xpL2A…` |
| 817 | REJECT | AGENT_PROVIDER | BUDGET_EXCEEDED | `3wi6L2RGCSQwxiAo…` |
| 818 | REJECT | AGENT_PROVIDER | BUDGET_EXCEEDED | `58eyop9zJ7xMhzTq…` |
| 819 | REJECT | AGENT_PROVIDER | MANDATE_REVOKED | `Dh6EzNZEECQTTn72…` |
| 820 | REJECT | AGENT_PROVIDER | MANDATE_EXPIRED | `2oeSb2ZFPJo5Vs2Q…` |
| 821 | REJECT | NONE | MANDATE_INVALID | `3bT8ssRTbwUt68Zc…` |
| 822 | REJECT | NONE | MANDATE_INVALID | `5oeXdoWAFjsn7C1c…` |
| 823 | APPROVE | PRINCIPAL |  | `5MwZq9eQYbs177oq…` |
| 824 | APPROVE | PRINCIPAL |  | `2qypv8q4hKxq95ud…` |
| 825 | APPROVE | PRINCIPAL |  | `59XgkwnhJ2gjasbf…` |
| 826 | APPROVE | PRINCIPAL |  | `5pizY4RRJbbc7Yqo…` |
| 827 | REJECT | AGENT_PROVIDER | ORDER_LIMIT_EXCEEDED, BUDGET_EXCEEDED | `2sKozMbrBsjxRG35…` |
| 828 | REJECT | AGENT_PROVIDER | CATEGORY_NOT_ALLOWED | `4NEQqk3U1tfqtF16…` |
| 829 | REJECT | AGENT_PROVIDER | MERCHANT_NOT_ALLOWED | `5bdLLXRVTjLuAfjX…` |

| PaymentIntent | Amount | Status | Mode | Verdict | VerdictId |
|---|---|---|---|---|---|
| `pi_3Uj1bm8AiX7LMGy51u2U1EQ3` | 100 eur | succeeded | off | none | - |
| `pi_3Uj1bm8AiX7LMGy51tYFNIXD` | 300 eur | succeeded | off | none | - |
| `pi_3Uj1bl8AiX7LMGy51BSQrWfr` | 300 eur | succeeded | off | none | - |
| `pi_3Uj1bj8AiX7LMGy51qmhT2Qt` | 300 eur | succeeded | off | none | - |
| `pi_3Uj1bj8AiX7LMGy51Kur75V7` | 300 eur | succeeded | off | none | - |
| `pi_3Uj1bi8AiX7LMGy50seiUYYe` | 300 eur | succeeded | off | none | - |
| `pi_3Uj1bh8AiX7LMGy51gZ2Yd4q` | 300 eur | succeeded | off | none | - |
| `pi_3Uj1bh8AiX7LMGy50JDQQ9JB` | 100 eur | succeeded | off | none | - |
| `pi_3Uj1bf8AiX7LMGy512d03bIs` | 200 eur | succeeded | off | none | - |
| `pi_3Uj1be8AiX7LMGy50XFyBsj4` | 100 eur | succeeded | shadow | REJECT | 829 |
| `pi_3Uj1bc8AiX7LMGy51Bdhnc8n` | 200 eur | succeeded | shadow | REJECT | 828 |
| `pi_3Uj1bc8AiX7LMGy51IXwNJdh` | 800 eur | succeeded | shadow | REJECT | 827 |
| `pi_3Uj1bb8AiX7LMGy51pokn9Rh` | 300 eur | succeeded | shadow | APPROVE | 826 |
| `pi_3Uj1bZ8AiX7LMGy50aPJqZFx` | 100 eur | succeeded | shadow | unavailable | - |
| `pi_3Uj1bP8AiX7LMGy51pMXt5UL` | 200 eur | succeeded | enforce | APPROVE | 823 |
| `pi_3Uj1bK8AiX7LMGy51YYs8XHK` | 300 eur | succeeded | enforce | APPROVE | 815 |
| `pi_3Uj1bJ8AiX7LMGy51dqvsTHa` | 300 eur | succeeded | enforce | APPROVE | 814 |
| `pi_3Uj1bD8AiX7LMGy50dWWWxPS` | 300 eur | succeeded | enforce | APPROVE | 809 |
| `pi_3Uj1bQ8AiX7LMGy51NLFwroI` | 300 eur | requires_payment_method | enforce | APPROVE | 824 |
| `pi_3Uj1bU8AiX7LMGy51yobFSNm` | 200 eur | succeeded | enforce | APPROVE | 825 |

| Event | Type | Verdict | PaymentIntent | Ledger |
|---|---|---|---|---|
| `evt_3Uj1bD8AiX7LMGy50C3Rdg6r` | payment_intent.succeeded | 809 | `pi_3Uj1bD8AiX7LMGy50dWWWxPS` | none |
| `evt_3Uj1bJ8AiX7LMGy51EI9E7Za` | payment_intent.succeeded | 814 | `pi_3Uj1bJ8AiX7LMGy51dqvsTHa` | none |
| `evt_3Uj1bK8AiX7LMGy51CHjCCsw` | payment_intent.succeeded | 815 | `pi_3Uj1bK8AiX7LMGy51YYs8XHK` | none |
| `evt_3Uj1bP8AiX7LMGy51bpSR5WG` | payment_intent.succeeded | 823 | `pi_3Uj1bP8AiX7LMGy51pMXt5UL` | none |
| `evt_3Uj1bQ8AiX7LMGy51dq8uRSx` | payment_intent.payment_failed | 824 | `pi_3Uj1bQ8AiX7LMGy51NLFwroI` | RELEASE_PAYMENT_FAILED |
| `evt_3Uj1bD8AiX7LMGy50uazSFZ9` | charge.refunded | 809 | `pi_3Uj1bD8AiX7LMGy50dWWWxPS` | RELEASE_REFUND |
| `evt_3Uj1bU8AiX7LMGy511FbQTGD` | payment_intent.succeeded | 825 | `pi_3Uj1bU8AiX7LMGy51yobFSNm` | none |
| `evt_1Uj1bW8AiX7LMGy5XDMnt8Av` | charge.dispute.created | 825 | `pi_3Uj1bU8AiX7LMGy51yobFSNm` | none |
| `evt_3Uj1bZ8AiX7LMGy50r95Ll6A` | payment_intent.succeeded | - | `pi_3Uj1bZ8AiX7LMGy50aPJqZFx` | none |
| `evt_3Uj1bb8AiX7LMGy51VcVynof` | payment_intent.succeeded | 826 | `pi_3Uj1bb8AiX7LMGy51pokn9Rh` | none |
| `evt_3Uj1bc8AiX7LMGy51H0Gp0oB` | payment_intent.succeeded | 827 | `pi_3Uj1bc8AiX7LMGy51IXwNJdh` | none |
| `evt_3Uj1bc8AiX7LMGy51p8WkYvB` | payment_intent.succeeded | 828 | `pi_3Uj1bc8AiX7LMGy51Bdhnc8n` | none |
| `evt_3Uj1bf8AiX7LMGy51NTMhkS0` | payment_intent.succeeded | - | `pi_3Uj1bf8AiX7LMGy512d03bIs` | none |
| `evt_3Uj1bh8AiX7LMGy50Cp6tyFK` | payment_intent.succeeded | - | `pi_3Uj1bh8AiX7LMGy50JDQQ9JB` | none |
| `evt_3Uj1bh8AiX7LMGy51e3MhjJD` | payment_intent.succeeded | - | `pi_3Uj1bh8AiX7LMGy51gZ2Yd4q` | none |
| `evt_3Uj1bi8AiX7LMGy50OulXXFD` | payment_intent.succeeded | - | `pi_3Uj1bi8AiX7LMGy50seiUYYe` | none |
| `evt_3Uj1bj8AiX7LMGy51xtesJHG` | payment_intent.succeeded | - | `pi_3Uj1bj8AiX7LMGy51Kur75V7` | none |
| `evt_3Uj1bj8AiX7LMGy51GrJAkqT` | payment_intent.succeeded | - | `pi_3Uj1bj8AiX7LMGy51qmhT2Qt` | none |
| `evt_3Uj1bl8AiX7LMGy51KuYQWjW` | payment_intent.succeeded | - | `pi_3Uj1bl8AiX7LMGy51BSQrWfr` | none |
| `evt_3Uj1bm8AiX7LMGy51dv375nQ` | payment_intent.succeeded | - | `pi_3Uj1bm8AiX7LMGy51tYFNIXD` | none |

Dispute evidence (generated, not submitted): docs/evidence/dispute-ff-2026-12-04-r1-d067f5.json, docs/evidence/dispute-ff-2026-12-04-r1-d067f5.txt

Verify: `npx tsx scripts/verify-evidence-stripe.mts docs/<this file>.json` (signatures; with STRIPE_SECRET_KEY=sk_test_… also re-reads every PaymentIntent).
