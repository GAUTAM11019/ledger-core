import type { PoolClient } from 'pg';
import { pool } from '../db/pool.js';

export async function insertApiKey(
  client: PoolClient,
  accountId: string,
  hash: string,
  prefix: string,
) {
  await client.query(
    'INSERT INTO api_keys (account_id, key_hash, key_prefix) VALUES ($1, $2, $3)',
    [accountId, hash, prefix],
  );
}

export async function findActiveApiKey(hash: string) {
  const result = await pool.query<{ id: string; account_id: string }>(
    'SELECT id, account_id FROM api_keys WHERE key_hash = $1 AND revoked_at IS NULL',
    [hash],
  );
  return result.rows[0];
}
