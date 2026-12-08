-- Up Migration

CREATE FUNCTION reject_append_only_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'append-only table';
END;
$$;

CREATE TRIGGER ledger_entries_append_only
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_mutation();
CREATE TRIGGER ledger_entries_no_truncate
  BEFORE TRUNCATE ON ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_mutation();
CREATE TRIGGER transfers_append_only
  BEFORE UPDATE OR DELETE ON transfers
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_mutation();
CREATE TRIGGER transfers_no_truncate
  BEFORE TRUNCATE ON transfers
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_mutation();

CREATE FUNCTION check_transfer_balanced() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- SUM(BIGINT) is NUMERIC in PostgreSQL: exact and safe from BIGINT overflow.
  -- Deferred execution sees every entry inserted by this transaction.
  IF (SELECT SUM(amount_minor) FROM ledger_entries WHERE transfer_id = NEW.transfer_id) <> 0 THEN
    RAISE EXCEPTION 'unbalanced transfer: %', NEW.transfer_id
      USING ERRCODE = '23514', CONSTRAINT = 'ledger_entries_transfer_balanced';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER ledger_entries_transfer_balanced
  AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_transfer_balanced();

-- Down Migration

DROP TRIGGER ledger_entries_transfer_balanced ON ledger_entries;
DROP FUNCTION check_transfer_balanced();
DROP TRIGGER transfers_no_truncate ON transfers;
DROP TRIGGER transfers_append_only ON transfers;
DROP TRIGGER ledger_entries_no_truncate ON ledger_entries;
DROP TRIGGER ledger_entries_append_only ON ledger_entries;
DROP FUNCTION reject_append_only_mutation();
