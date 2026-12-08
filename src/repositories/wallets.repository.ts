import type { PoolClient } from 'pg';
import { pool } from '../db/pool.js';

export type WalletRow = {
  id: string;
  account_id: string | null;
  name: string | null;
  kind: 'user' | 'system';
  currency: string;
  balance_minor: string;
  created_at: Date;
};

const columns =
  'id, account_id, name, kind, currency, balance_minor, created_at';

export async function insertUserWallet(client: PoolClient, accountId: string) {
  const result = await client.query<WalletRow>(
    `INSERT INTO wallets (account_id, kind) VALUES ($1, 'user') RETURNING ${columns}`,
    [accountId],
  );
  return result.rows[0]!;
}

export async function findAccountWallets(accountId: string) {
  const result = await pool.query<WalletRow>(
    `SELECT ${columns} FROM wallets WHERE account_id = $1 ORDER BY id`,
    [accountId],
  );
  return result.rows;
}

export async function findAccountWallet(accountId: string, walletId: string) {
  const result = await pool.query<WalletRow>(
    `SELECT ${columns} FROM wallets WHERE account_id = $1 AND id = $2`,
    [accountId, walletId],
  );
  return result.rows[0];
}
