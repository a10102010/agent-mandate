-- Mandate Clearing: Verifier persistence layer

CREATE TABLE IF NOT EXISTS nonces (
  attestation_hash TEXT PRIMARY KEY,
  mandate_id       TEXT NOT NULL,
  seen_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ledger (
  mandate_id       TEXT PRIMARY KEY,
  spent            BIGINT NOT NULL DEFAULT 0,
  orders           INT NOT NULL DEFAULT 0,
  principal_pubkey TEXT,
  revoked_at       TIMESTAMPTZ NULL
);

CREATE TABLE IF NOT EXISTS verdicts (
  id                SERIAL PRIMARY KEY,
  mandate_hash      TEXT NOT NULL,
  order_hash        TEXT NOT NULL,
  attestation_hash  TEXT NOT NULL,
  trace_hash        TEXT,
  agent_pubkey      TEXT,
  decision          TEXT NOT NULL CHECK (decision IN ('APPROVE', 'REJECT')),
  liability         TEXT NOT NULL CHECK (liability IN ('PRINCIPAL', 'AGENT_PROVIDER', 'NONE')),
  violations        JSONB NOT NULL DEFAULT '[]',
  remaining_budget  BIGINT,
  verdict_signature TEXT,
  verifier_pubkey   TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_verdicts_mandate ON verdicts (mandate_hash);
CREATE INDEX IF NOT EXISTS idx_verdicts_attestation ON verdicts (attestation_hash);
CREATE INDEX IF NOT EXISTS idx_verdicts_created ON verdicts (created_at);
CREATE INDEX IF NOT EXISTS idx_verdicts_agent ON verdicts (agent_pubkey);

-- Merchant registry: which Ed25519 keys may sign carts for which merchant.
-- The verifier looks up active keys for order.merchant and passes them to verifyOrder.
CREATE TABLE IF NOT EXISTS merchants (
  merchant_id TEXT NOT NULL,
  pubkey      TEXT NOT NULL,
  added_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at  TIMESTAMPTZ NULL,
  PRIMARY KEY (merchant_id, pubkey)
);
