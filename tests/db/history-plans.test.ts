import { afterAll, expect, it } from 'vitest';
import { pool, withTransaction } from '../../src/db/pool.js';
import {
  entriesQuery,
  ownedWalletsQuery,
  transfersQuery,
} from '../../src/repositories/history.repository.js';
import { resetDatabase } from './database.js';

afterAll(async () => {
  try {
    await resetDatabase(pool);
  } finally {
    await pool.end();
  }
});

it('uses wallet/cursor indexes on representative history without forcing planner settings', async () => {
  await resetDatabase(pool);
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO accounts (name, email) SELECT 'Plan', 'plan-' || n || '@example.com' FROM generate_series(1, 500) n`,
    );
    await client.query(
      `INSERT INTO wallets (account_id, kind) SELECT id, 'user' FROM accounts`,
    );
    await client.query('SELECT id FROM wallets ORDER BY id FOR UPDATE');
    await client.query(`INSERT INTO transfers (type, status, amount_minor, from_wallet_id, to_wallet_id, idempotency_key, request_hash)
      SELECT 'deposit', 'completed', n, '00000000-0000-0000-0000-000000000001', w.id, gen_random_uuid()::text, repeat('a',64)
      FROM wallets w CROSS JOIN generate_series(1, 20) n WHERE w.kind = 'user'`);
    await client.query(`INSERT INTO ledger_entries (transfer_id, wallet_id, amount_minor)
      SELECT id, from_wallet_id, -amount_minor FROM transfers UNION ALL SELECT id, to_wallet_id, amount_minor FROM transfers`);
    await client.query(
      `UPDATE wallets w SET balance_minor = (SELECT SUM(amount_minor) FROM ledger_entries WHERE wallet_id = w.id)`,
    );
  });
  await pool.query('ANALYZE accounts, wallets, transfers, ledger_entries');
  const wallet = (
    await pool.query<{ id: string; account_id: string }>(
      `SELECT id, account_id FROM wallets WHERE kind = 'user' LIMIT 1`,
    )
  ).rows[0]!;
  const cases = [
    {
      query: ownedWalletsQuery(wallet.account_id),
      indexes: ['wallets_account_id_id_idx'],
    },
    {
      query: entriesQuery(wallet.id, { limit: 25 }),
      indexes: ['ledger_entries_wallet_id_id_idx'],
    },
    {
      query: entriesQuery(wallet.id, {
        limit: 5,
        cursor: '19000',
        direction: 'credit',
        from: '2000-01-01',
        to: '2100-01-01',
      }),
      indexes: ['ledger_entries_wallet_id_id_idx'],
    },
    {
      query: transfersQuery([wallet.id], { limit: 25 }),
      indexes: ['transfers_from_wallet_seq_idx', 'transfers_to_wallet_seq_idx'],
    },
    {
      query: transfersQuery([wallet.id], {
        limit: 5,
        cursor: '9000',
        type: 'deposit',
        minAmountMinor: 5,
        maxAmountMinor: 15,
        from: '2000-01-01',
        to: '2100-01-01',
      }),
      indexes: ['transfers_from_wallet_seq_idx', 'transfers_to_wallet_seq_idx'],
    },
  ];
  for (const { query, indexes } of cases) {
    const result = await pool.query(
      'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + query.text,
      query.values,
    );
    const plan = JSON.stringify(result.rows[0]['QUERY PLAN']);
    for (const name of indexes) expect(plan).toContain(name);
  }
}, 30000);
