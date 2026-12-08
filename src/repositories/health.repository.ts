import { pool } from '../db/pool.js';

export async function checkDatabase(): Promise<void> {
  await pool.query('SELECT 1');
}
