-- Up Migration

-- Insert-before-lock idempotency must not take FK KEY SHARE locks on wallets
-- before the single, ascending FOR UPDATE query. Two transactions could
-- otherwise deadlock while upgrading those earlier locks, even with sorting.
ALTER TABLE transfers ALTER CONSTRAINT transfers_from_wallet_id_fkey
  DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE transfers ALTER CONSTRAINT transfers_to_wallet_id_fkey
  DEFERRABLE INITIALLY DEFERRED;

-- Down Migration

ALTER TABLE transfers ALTER CONSTRAINT transfers_to_wallet_id_fkey
  NOT DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE transfers ALTER CONSTRAINT transfers_from_wallet_id_fkey
  NOT DEFERRABLE INITIALLY IMMEDIATE;
