import { Pool, type PoolClient } from 'pg';
import { config } from '../config.js';
import { randomInt } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { AppError } from '../errors.js';

export const pool = new Pool({
  connectionString: config.DATABASE_URL,
  max: config.DB_POOL_MAX,
});

// Isolate an expected constraint error without aborting the enclosing transaction.
export async function withSavepoint<T>(
  client: PoolClient,
  fn: () => Promise<T>,
): Promise<T> {
  await client.query('SAVEPOINT transfer_insert');
  try {
    const result = await fn();
    await client.query('RELEASE SAVEPOINT transfer_insert');
    return result;
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT transfer_insert');
    await client.query('RELEASE SAVEPOINT transfer_insert');
    throw error;
  }
}

const isolationLevels = [
  'READ COMMITTED',
  'REPEATABLE READ',
  'SERIALIZABLE',
] as const;
type Isolation = (typeof isolationLevels)[number];

async function transactionAttempt<T>(
  fn: (client: PoolClient) => Promise<T>,
  {
    isolation,
    readOnly = false,
  }: { isolation?: Isolation; readOnly?: boolean } = {},
): Promise<T> {
  if (isolation !== undefined && !isolationLevels.includes(isolation)) {
    throw new Error('Invalid transaction isolation level');
  }
  const client = await pool.connect();
  let releaseError: Error | undefined;
  try {
    await client.query(
      (isolation ? `BEGIN ISOLATION LEVEL ${isolation}` : 'BEGIN') +
        (readOnly ? ' READ ONLY' : ''),
    );
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      releaseError =
        rollbackError instanceof Error
          ? rollbackError
          : new Error('Rollback failed');
    }
    throw error;
  } finally {
    client.release(releaseError);
  }
}

// Callbacks may run again: keep non-database side effects (including movement
// logs) outside this helper. Retry only PostgreSQL's definitive aborted-tx codes,
// never ambiguous network/connection errors after COMMIT.
export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
  options: { isolation?: Isolation; readOnly?: boolean } = {},
): Promise<T> {
  for (let retry = 0; ; retry++) {
    try {
      return await transactionAttempt(fn, options);
    } catch (error) {
      const transient =
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        (error.code === '40001' || error.code === '40P01');
      if (!transient) throw error;
      if (retry === 3)
        throw new AppError(
          503,
          'SERVICE_UNAVAILABLE',
          'Transaction could not be completed; retry later',
        );
      // Each failed attempt has rolled back and released its client before waiting.
      await delay(randomInt(10, 31) * 2 ** retry);
    }
  }
}
