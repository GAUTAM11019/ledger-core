import type { PoolClient } from 'pg';
import { assertTestDatabase, createTestPool } from './database.js';

// Dedicated privileged test connection; never import this helper in app code.
export async function withDisabledTestTriggers(
  fn: (client: PoolClient) => Promise<void>,
) {
  const pool = createTestPool();
  try {
    const client = await pool.connect();
    try {
      await assertTestDatabase(client);
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await fn(client);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}
