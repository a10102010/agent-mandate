# Stripe implementation planner vs. this integration (2026-12-04)

Run with `stripe tools plan` (Stripe CLI 1.55.20, tools plugin 0.21.0), sandbox `acct_1Uevm88AiX7LMGy5`, guide `iguide_61VsPCfXKGWX38vvs418AiX7LMGy5`, status **accepted**.

Context given: a server-side integration with no checkout UI. An AI agent pays off-session with a saved card (set up once via SetupIntent). A deterministic verifier runs before every PaymentIntent. Needed: idempotency keys, metadata, webhooks, refunds, and Radar as a comparison baseline. Test mode only.

**The planner's decision tree has no path for an off-session, server-initiated payment.** The closest path was: Stripe only → web → no Managed Payments → no invoices → no payment links → "own the checkout state". The resulting blueprint is "Accept a payment with PaymentElement".

| Topic | Planner / blueprint | This integration | Decision |
|---|---|---|---|
| Who confirms | Client: PaymentElement + `stripe.confirmPayment` + `return_url` | Server: `confirm: true, off_session: true` with the saved card | Keep server-side. No customer is present when the agent pays; this is the documented "charge a saved payment method later" pattern. |
| Payment methods | `automatic_payment_methods: { enabled: true }` | Before this change: not set | **Adopted**, with `allow_redirects: 'never'`. Off-session payments cannot redirect, and without this setting confirming without a `return_url` can fail. |
| Webhooks | `succeeded`, `processing`, `payment_failed` | `succeeded`, `payment_failed`, `charge.refunded`, `charge.dispute.created` | **Adopted** `processing` (stored and mapped to its verdict, no ledger action). Refund and dispute events stay; they are required by the test plan. |
| Webhook verification | Verify with the signing secret | `constructEvent` with the signing secret; livemode events rejected | Matches. |
| Link, dynamic payment methods, Adaptive Pricing | Recommended for conversion | Not used | Not applicable: there is no checkout page, the agent pays with one saved card. |
| Idempotency, metadata | Not in the blueprint | `idempotencyKey = attestationHash`; metadata includes mandateHash, attestationHash, verdictId, verifierPubkey, liabilityModel | As specified in the test plan. |
| Refunds, disputes | Not in the blueprint | Refund in scenario J, dispute test card in scenario K, evidence package built but not submitted | As specified in the test plan. |
| Radar | Outside the planner's coverage | Comparison column taken from the docs | Marked "not tested (per docs)". |
