-- Up Migration

CREATE INDEX wallets_account_id_id_idx ON wallets (account_id, id);
CREATE INDEX transfers_from_wallet_seq_idx ON transfers (from_wallet_id, seq DESC);
CREATE INDEX transfers_to_wallet_seq_idx ON transfers (to_wallet_id, seq DESC);
-- ledger_entries(wallet_id, id DESC) already supports the entries cursor scan.

-- Down Migration

DROP INDEX transfers_to_wallet_seq_idx;
DROP INDEX transfers_from_wallet_seq_idx;
DROP INDEX wallets_account_id_id_idx;
