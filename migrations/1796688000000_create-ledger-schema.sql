-- Up Migration

CREATE TABLE accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id),
  key_hash TEXT UNIQUE NOT NULL CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  key_prefix TEXT NOT NULL CHECK (char_length(key_prefix) = 8),
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE wallets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID REFERENCES accounts(id),
  -- Optional display name, including the seeded EXTERNAL system wallet.
  name TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('user', 'system')),
  currency CHAR(3) NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  balance_minor BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT wallets_user_nonnegative CHECK (kind <> 'user' OR balance_minor >= 0),
  CONSTRAINT wallets_user_account_required CHECK (kind <> 'user' OR account_id IS NOT NULL)
);

-- Stable identifier for funds entering or leaving the platform.
INSERT INTO wallets (id, account_id, name, kind)
VALUES ('00000000-0000-0000-0000-000000000001', NULL, 'EXTERNAL', 'system');

CREATE TABLE transfers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seq BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  type TEXT NOT NULL CHECK (type IN ('transfer', 'deposit', 'withdrawal', 'reversal')),
  status TEXT NOT NULL CHECK (status IN ('completed')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  from_wallet_id UUID NOT NULL REFERENCES wallets(id),
  to_wallet_id UUID NOT NULL REFERENCES wallets(id),
  reverses_transfer_id UUID UNIQUE REFERENCES transfers(id),
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  initiated_by_account_id UUID REFERENCES accounts(id),
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT transfers_distinct_wallets CHECK (from_wallet_id <> to_wallet_id)
);

-- Ordinary UNIQUE treats NULL accounts as distinct. Separate partial indexes
-- enforce one admin namespace and one namespace per account without reserving
-- a sentinel UUID that could collide with a real account.
CREATE UNIQUE INDEX transfers_account_idempotency_unique
  ON transfers (initiated_by_account_id, idempotency_key)
  WHERE initiated_by_account_id IS NOT NULL;
CREATE UNIQUE INDEX transfers_admin_idempotency_unique
  ON transfers (idempotency_key)
  WHERE initiated_by_account_id IS NULL;

CREATE TABLE ledger_entries (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transfer_id UUID NOT NULL REFERENCES transfers(id),
  wallet_id UUID NOT NULL REFERENCES wallets(id),
  amount_minor BIGINT NOT NULL CHECK (amount_minor <> 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ledger_entries_wallet_id_id_idx ON ledger_entries (wallet_id, id DESC);
CREATE INDEX ledger_entries_transfer_id_idx ON ledger_entries (transfer_id);

-- Down Migration

DROP TABLE ledger_entries;
DROP TABLE transfers;
DROP TABLE wallets;
DROP TABLE api_keys;
DROP TABLE accounts;
