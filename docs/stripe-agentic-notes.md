# Stripe agentic building blocks: where a Fivefield mandate could travel

Research only, nothing built. Checked 2026-12-04, only against Stripe's own docs and repos. Anything marked *not found in docs* was not assumed. ⚠️ means a Preview product with its own terms; nobody accepts those terms without asking first.

## What exists

- **Shared Payment Tokens (SPT).** The agent side issues a token, and the seller charges with it.
  - Available in the US, CA and selected EU countries, AT and DE among them.
  - ⚠️ Preview terms ("Agentic Commerce … Services Preview"). The examples use `Stripe-Version: 2026-09-30.preview`.
  - Usable in a sandbox: there is a test helper `POST /v1/test_helpers/shared_payment/granted_tokens`.
  - Docs: [agent side](https://docs.stripe.com/agentic-commerce/concepts/shared-payment-tokens.md?agent-seller=agent), [seller side](https://docs.stripe.com/agentic-commerce/concepts/shared-payment-tokens.md?agent-seller=seller)
- **Agentic Commerce Protocol (ACP).** An open standard from Stripe, OpenAI and Meta covering checkout, delegated payment and orders.
  - Spec version 2026-04-17.
  - Docs: [docs.stripe.com/agentic-commerce/acp](https://docs.stripe.com/agentic-commerce/acp), [JSON schema](https://github.com/agentic-commerce-protocol/agentic-commerce-protocol/tree/main/spec/2026-04-17/json-schema)
  - Release stage and sandbox support: *not found in docs*.
- **Stripe MCP server** at `https://mcp.stripe.com`. It works with OAuth, for live accounts or sandboxes, or with an Agent API key. From 11 Jan 2027 it no longer accepts full secret keys. [docs.stripe.com/mcp](https://docs.stripe.com/mcp)
- **Agent Toolkit** (`@stripe/agent-toolkit`, `@stripe/mcp`): **deprecated**, with no more security fixes. [github.com/stripe/agent-toolkit](https://github.com/stripe/agent-toolkit)
- **Issuing for agents**: cards for agents, with spend controls. Needs an application ("apply or contact us"). [docs.stripe.com/issuing/agents](https://docs.stripe.com/issuing/agents)

## Where the mandate could travel

| Place | Limits (docs) | Fivefield fit |
|---|---|---|
| SPT `usage_limits` | `currency`, `max_amount`, `expires_at`, plus `recurring_interval` on granted tokens ([API](https://docs.stripe.com/api/shared-payment/issued-token/create)). A usage-count limit: *not found in docs* | Covers amount, currency and time. **Not covered:** category, SKU, merchant list, cumulative budget across several tokens, revocation semantics |
| SPT `seller_details` | `network_business_profile`, `external_id` | Binds the token to one seller, which is roughly the merchant check |
| SPT `shared_metadata` | Visible to the seller by default | `mandateHash`, `verdictId` and a verdict signature reference can travel here, so the seller can check them |
| ACP `CheckoutSession.metadata` | "Arbitrary metadata for merchant use", `additionalProperties: true` | Room for a mandate reference and the attestation |
| ACP `Allowance` | `max_amount`, `currency`, `merchant_id`, `expires_at`, `checkout_session_id`, `reason` (only `one_time`) | A single-purchase limit. A multi-order budget is not modelled |
| ACP `capabilities.extensions` | Reverse-domain extensions with their own `schema` | The cleanest place for a standardized "fivefield mandate" extension |
| PaymentIntent `metadata` (what this test uses) | 50 keys, key ≤ 40 characters, value ≤ 500 characters. Copied to the Charge as a **one-time snapshot** ([metadata](https://docs.stripe.com/metadata)) | Works today without Preview terms. Whether the metadata is visible in a dispute: *not found in docs* |

## Radar, for the comparison table

- Custom rules exist only in **Radar Plus/Pro** and are created in the Dashboard. A rules API: *not found in docs*. [radar/rules](https://docs.stripe.com/radar/rules), [how-radar-works](https://docs.stripe.com/radar/how-radar-works)
- Rules can read payment metadata (`::key::`) and velocity attributes such as `total_charges_per_customer_hourly`. Velocity counts exclude the current payment. [rules reference](https://docs.stripe.com/radar/rules/reference)
- Whether custom rules are evaluated in a sandbox: *not found in docs*. For that reason Radar was not tested in the sandbox run.

## Test cards (relevant to the sandbox run)

- `pm_card_chargeDeclined` does not appear in the docs. The documented card is `pm_card_visa_chargeDeclined`.
- The docs also say "You can't attach cards that simulate issuer declines to a Customer object". So a card saved for off-session use cannot be one of those.
- Scenario I therefore uses `pm_card_chargeCustomerFail`: attaching succeeds, charges fail. [testing](https://docs.stripe.com/testing)
- Scenario K uses `pm_card_createDispute`.
