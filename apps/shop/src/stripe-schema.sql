-- Merchant-side tables for the Stripe integration (shop database).

-- One row per PaymentIntent the shop created, linked to the verdict that allowed it.
CREATE TABLE IF NOT EXISTS stripe_payments (
  payment_intent_id TEXT PRIMARY KEY,
  verdict_id        INT,              -- NULL only for FAIL_MODE=open (verifier unavailable)
  attestation_hash  TEXT,
  mandate_hash      TEXT,
  amount            BIGINT NOT NULL,
  currency          TEXT NOT NULL,
  mode              TEXT NOT NULL,    -- enforce | shadow | off
  verdict_decision  TEXT,             -- APPROVE | REJECT | unavailable | none
  status            TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Every Stripe webhook event, mapped to the verdict (idempotent by event id).
CREATE TABLE IF NOT EXISTS stripe_events (
  event_id          TEXT PRIMARY KEY,
  type              TEXT NOT NULL,
  verdict_id        INT,
  payment_intent_id TEXT,
  object_id         TEXT,
  amount            BIGINT,
  ledger_action     TEXT,
  stripe_created    BIGINT,
  received_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  payload           JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stripe_events_verdict ON stripe_events (verdict_id);
CREATE INDEX IF NOT EXISTS idx_stripe_events_pi ON stripe_events (payment_intent_id);
