import { fileURLToPath } from 'node:url';
import { runner } from 'node-pg-migrate';
import { Pool, type PoolClient } from 'pg';

export const testDatabaseUrl =
  'postgresql://ledgerly:ledgerly@localhost:5432/ledgerly_test';
export const externalWalletId = '00000000-0000-0000-0000-000000000001';

export function createTestPool() {
  return new Pool({ connectionString: testDatabaseUrl });
}

export async function assertTestDatabase(client: PoolClient) {
  const result = await client.query<{ name: string }>(
    'SELECT current_database() AS name',
  );
  if (result.rows[0]?.name !== 'ledgerly_test') {
    throw new Error('Database test helpers require ledgerly_test');
  }
}

export async function migrateTestDatabase(direction: 'up' | 'down') {
  const pool = createTestPool();
  const client = await pool.connect();
  try {
    await assertTestDatabase(client);
    await runner({
      dbClient: client,
      dir: fileURLToPath(new URL('../../migrations', import.meta.url)),
      migrationsTable: 'pgmigrations',
      direction,
      count: direction === 'down' ? 2 : Infinity,
      log: () => {},
    });
  } finally {
    client.release();
    await pool.end();
  }
}

// Privileged test-only reset. Truncate the complete FK graph explicitly,
// preserving migration history; never disable integrity in application code.
export async function resetDatabase(pool: Pool) {
  const client = await pool.connect();
  let releaseError: Error | undefined;
  try {
    await assertTestDatabase(client);
    await client.query('BEGIN');
    // LOCAL guarantees restoration on COMMIT or ROLLBACK, including failures.
    await client.query('SET LOCAL session_replication_role = replica');
    await client.query(`
      TRUNCATE TABLE ledger_entries, transfers, api_keys, wallets, accounts
      RESTART IDENTITY
    `);
    await client.query('SET LOCAL session_replication_role = origin');
    await client.query(
      `INSERT INTO wallets (id, name, kind) VALUES ($1, 'EXTERNAL', 'system')`,
      [externalWalletId],
    );
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      releaseError = new Error('Test database rollback failed');
    }
    throw error;
  } finally {
    client.release(releaseError);
  }
}
