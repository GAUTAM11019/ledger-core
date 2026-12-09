import type { PoolClient } from 'pg';
import { pool } from '../db/pool.js';
import type { WalletRow } from './wallets.repository.js';

export type TransferRow = {
  id: string;
  seq: string;
  type: 'transfer' | 'deposit' | 'withdrawal' | 'reversal';
  status: 'completed';
  amount_minor: string;
  from_wallet_id: string;
  to_wallet_id: string;
  reverses_transfer_id: string | null;
  idempotency_key: string;
  request_hash: string;
  initiated_by_account_id: string | null;
  description: string | null;
  created_at: Date;
};

export type TransferInsert = {
  type: TransferRow['type'];
  amount: string;
  from: string;
  to: string;
  accountId: string | null;
  key: string;
  hash: string;
  description: string | null;
  reversesTransferId?: string;
};

export async function insertTransfer(
  client: PoolClient,
  input: TransferInsert,
) {
  const values = [
    input.type,
    input.amount,
    input.from,
    input.to,
    input.accountId,
    input.key,
    input.hash,
    input.description,
    input.reversesTransferId ?? null,
  ];
  const result =
    input.accountId === null
      ? await client.query<TransferRow>(
          `INSERT INTO transfers (type, status, amount_minor, from_wallet_id, to_wallet_id,
         initiated_by_account_id, idempotency_key, request_hash, description, reverses_transfer_id)
       VALUES ($1, 'completed', $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (idempotency_key) WHERE initiated_by_account_id IS NULL
       DO NOTHING RETURNING *`,
          values,
        )
      : await client.query<TransferRow>(
          `INSERT INTO transfers (type, status, amount_minor, from_wallet_id, to_wallet_id,
         initiated_by_account_id, idempotency_key, request_hash, description, reverses_transfer_id)
       VALUES ($1, 'completed', $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (initiated_by_account_id, idempotency_key) WHERE initiated_by_account_id IS NOT NULL
       DO NOTHING RETURNING *`,
          values,
        );
  return result.rows[0];
}

export type TransferDetails = TransferRow & {
  from_account_id: string | null;
  to_account_id: string | null;
  reversed_by: string | null;
};

export async function findTransfer(id: string, client?: PoolClient) {
  const result = await (client ?? pool).query<TransferDetails>(
    `SELECT t.*, sender.account_id AS from_account_id,
       recipient.account_id AS to_account_id, reversal.id AS reversed_by
     FROM transfers t
     JOIN wallets sender ON sender.id = t.from_wallet_id
     JOIN wallets recipient ON recipient.id = t.to_wallet_id
     LEFT JOIN transfers reversal ON reversal.reverses_transfer_id = t.id
     WHERE t.id = $1`,
    [id],
  );
  return result.rows[0];
}

export async function findIdempotentTransfer(
  client: PoolClient,
  accountId: string | null,
  key: string,
) {
  const result = await client.query<TransferRow>(
    `SELECT * FROM transfers
     WHERE initiated_by_account_id IS NOT DISTINCT FROM $1::uuid AND idempotency_key = $2`,
    [accountId, key],
  );
  return result.rows[0];
}

export async function lockWallets(client: PoolClient, ids: string[]) {
  const result = await client.query<WalletRow>(
    'SELECT * FROM wallets WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE',
    [ids],
  );
  return result.rows;
}

export async function insertEntries(
  client: PoolClient,
  transferId: string,
  from: string,
  to: string,
  amount: string,
) {
  await client.query(
    `INSERT INTO ledger_entries (transfer_id, wallet_id, amount_minor)
     VALUES ($1, $2, -$4::bigint), ($1, $3, $4::bigint)`,
    [transferId, from, to, amount],
  );
}

export async function updateBalances(
  client: PoolClient,
  from: string,
  to: string,
  amount: string,
) {
  await client.query(
    `UPDATE wallets SET balance_minor = balance_minor +
       CASE WHEN id = $1::uuid THEN -$3::bigint ELSE $3::bigint END
     WHERE id = ANY($2::uuid[])`,
    [from, [from, to], amount],
  );
}
