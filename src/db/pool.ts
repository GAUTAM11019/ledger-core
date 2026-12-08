import { Pool, type PoolClient } from 'pg';
import { config } from '../config.js';

export const pool = new Pool({ connectionString: config.DATABASE_URL });

const isolationLevels = [
  'READ COMMITTED',
  'REPEATABLE READ',
  'SERIALIZABLE',
] as const;
type Isolation = (typeof isolationLevels)[number];

export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
  { isolation }: { isolation?: Isolation } = {},
): Promise<T> {
  if (isolation !== undefined && !isolationLevels.includes(isolation)) {
    throw new Error('Invalid transaction isolation level');
  }
  const client = await pool.connect();
  let releaseError: Error | undefined;
  try {
    await client.query(
      isolation ? `BEGIN ISOLATION LEVEL ${isolation}` : 'BEGIN',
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
