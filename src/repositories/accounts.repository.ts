import type { PoolClient } from 'pg';

export type Account = {
  id: string;
  name: string;
  email: string;
  created_at: Date;
};

export async function insertAccount(
  client: PoolClient,
  name: string,
  email: string,
) {
  const result = await client.query<Account>(
    'INSERT INTO accounts (name, email) VALUES ($1, $2) RETURNING id, name, email, created_at',
    [name, email],
  );
  return result.rows[0]!;
}
