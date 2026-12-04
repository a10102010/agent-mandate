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

-- Signed verdict timestamp (part of the signed payload, needed to re-verify the signature)
ALTER TABLE verdicts ADD COLUMN IF NOT EXISTS verdict_ts TEXT;

-- Verdicts produced by test runs against a live deployment (excluded from public counts)
ALTER TABLE verdicts ADD COLUMN IF NOT EXISTS test BOOLEAN NOT NULL DEFAULT false;

-- Schema v2: which allowlists were the wildcard "*" (part of the signed verdict); NULL for v1
ALTER TABLE verdicts ADD COLUMN IF NOT EXISTS wildcard JSONB;

-- Append-only budget ledger. ledger.spent is a running counter kept in the same
-- transaction; ledger_entries is the audit trail (never updated, never deleted).
-- RESERVE: +amount on APPROVE. RELEASE_*: -amount when the payment did not happen
-- (PSP decline) or was refunded. SUM(amount) per mandate must equal ledger.spent.
CREATE TABLE IF NOT EXISTS ledger_entries (
  id          SERIAL PRIMARY KEY,
  mandate_id  TEXT NOT NULL,
  verdict_id  INT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('RESERVE', 'RELEASE_PAYMENT_FAILED', 'RELEASE_REFUND')),
  amount      BIGINT NOT NULL,
  ref         TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (verdict_id, kind, ref)
);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_mandate ON ledger_entries (mandate_id);

-- Merchant registry: which Ed25519 keys may sign carts for which merchant.
-- The verifier looks up active keys for order.merchant and passes them to verifyOrder.
CREATE TABLE IF NOT EXISTS merchants (
  merchant_id TEXT NOT NULL,
  pubkey      TEXT NOT NULL,
  added_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at  TIMESTAMPTZ NULL,
  PRIMARY KEY (merchant_id, pubkey)
);
