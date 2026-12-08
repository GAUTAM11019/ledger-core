import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestPool,
  externalWalletId,
  migrateTestDatabase,
  resetDatabase,
} from './database.js';

const pool = createTestPool();
let accountId: string;
let walletId: string;
let transferId: string;

async function transaction<T>(fn: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

type TransferOptions = {
  reversalOf?: string;
  key?: string;
  initiator?: string | null;
  amount?: string;
};

async function insertTransfer(
  client: PoolClient,
  options: TransferOptions = {},
) {
  const id = randomUUID();
  const from = options.reversalOf ? walletId : externalWalletId;
  const to = options.reversalOf ? externalWalletId : walletId;
  const amount = options.amount ?? '100';
  await client.query(
    'SELECT id FROM wallets WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE',
    [[from, to]],
  );
  await client.query(
    `INSERT INTO transfers
      (id, type, status, amount_minor, from_wallet_id, to_wallet_id,
       reverses_transfer_id, idempotency_key, request_hash, initiated_by_account_id)
     VALUES ($1, $2, 'completed', $3, $4, $5, $6, $7, $8, $9)`,
    [
      id,
      options.reversalOf ? 'reversal' : 'deposit',
      amount,
      from,
      to,
      options.reversalOf ?? null,
      options.key ?? randomUUID(),
      'a'.repeat(64),
      options.initiator === undefined ? accountId : options.initiator,
    ],
  );
  return { id, from, to, amount };
}

async function postTransfer(options: TransferOptions = {}) {
  return transaction(async (client) => {
    const { id, from, to, amount } = await insertTransfer(client, options);
    await client.query(
      `INSERT INTO ledger_entries (transfer_id, wallet_id, amount_minor)
       VALUES ($1, $2, -$4::bigint), ($1, $3, $4::bigint)`,
      [id, from, to, amount],
    );
    await client.query(
      `UPDATE wallets SET balance_minor = balance_minor +
         CASE WHEN id = $1 THEN -$3::bigint ELSE $3::bigint END
       WHERE id IN ($1, $2)`,
      [from, to, amount],
    );
    return id;
  });
}

beforeEach(async () => {
  await resetDatabase(pool);
  accountId = randomUUID();
  walletId = randomUUID();
  await pool.query(
    `INSERT INTO accounts (id, name, email) VALUES ($1, 'Test', 'test@example.com')`,
    [accountId],
  );
  await pool.query(
    `INSERT INTO wallets (id, account_id, kind) VALUES ($1, $2, 'user')`,
    [walletId, accountId],
  );
  transferId = await postTransfer();
});

afterAll(async () => {
  try {
    await resetDatabase(pool);
  } finally {
    await pool.end();
  }
});

describe('ledger schema integrity', () => {
  it('commits balanced entries and keeps the seeded system wallet negative', async () => {
    const entries = await pool.query(
      'SELECT SUM(amount_minor)::text AS total, COUNT(*)::int AS count FROM ledger_entries WHERE transfer_id = $1',
      [transferId],
    );
    expect(entries.rows).toEqual([{ total: '0', count: 2 }]);
    const system = await pool.query(
      'SELECT name, kind, account_id, balance_minor FROM wallets WHERE id = $1',
      [externalWalletId],
    );
    expect(system.rows).toEqual([
      {
        name: 'EXTERNAL',
        kind: 'system',
        account_id: null,
        balance_minor: '-100',
      },
    ]);
  });

  it.each([
    'UPDATE ledger_entries SET amount_minor = amount_minor',
    'DELETE FROM ledger_entries',
    'TRUNCATE ledger_entries',
    'UPDATE transfers SET description = description',
    'DELETE FROM transfers',
    'TRUNCATE transfers, ledger_entries',
  ])('rejects append-only mutation: %s', async (sql) => {
    await expect(pool.query(sql)).rejects.toMatchObject({
      code: 'P0001',
      message: 'append-only table',
    });
  });

  it('allows an intermediate imbalance but rejects it at COMMIT and rolls everything back', async () => {
    const client = await pool.connect();
    let unbalancedId: string | undefined;
    try {
      await client.query('BEGIN');
      const transfer = await insertTransfer(client);
      unbalancedId = transfer.id;
      await expect(
        client.query(
          'INSERT INTO ledger_entries (transfer_id, wallet_id, amount_minor) VALUES ($1, $2, 100)',
          [unbalancedId, walletId],
        ),
      ).resolves.toMatchObject({ rowCount: 1 });
      await client.query(
        'UPDATE wallets SET balance_minor = balance_minor + 100 WHERE id = $1',
        [walletId],
      );
      await expect(client.query('COMMIT')).rejects.toMatchObject({
        code: '23514',
        constraint: 'ledger_entries_transfer_balanced',
      });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    expect(
      (
        await pool.query('SELECT id FROM transfers WHERE id = $1', [
          unbalancedId,
        ])
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await pool.query(
          'SELECT id FROM ledger_entries WHERE transfer_id = $1',
          [unbalancedId],
        )
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await pool.query('SELECT balance_minor FROM wallets WHERE id = $1', [
          walletId,
        ])
      ).rows[0]?.balance_minor,
    ).toBe('100');
  });

  it('checks balance separately for each transfer, not the whole transaction', async () => {
    await expect(
      transaction(async (client) => {
        const first = await insertTransfer(client);
        const second = await insertTransfer(client);
        await client.query(
          `INSERT INTO ledger_entries (transfer_id, wallet_id, amount_minor)
         VALUES ($1, $3, -100), ($2, $3, 100)`,
          [first.id, second.id, walletId],
        );
      }),
    ).rejects.toMatchObject({ constraint: 'ledger_entries_transfer_balanced' });
  });

  it('rejects negative user wallet balances on update and insert', async () => {
    await expect(
      pool.query('UPDATE wallets SET balance_minor = -1 WHERE id = $1', [
        walletId,
      ]),
    ).rejects.toMatchObject({
      code: '23514',
      constraint: 'wallets_user_nonnegative',
    });
    await expect(
      pool.query(
        `INSERT INTO wallets (account_id, kind, balance_minor) VALUES ($1, 'user', -1)`,
        [accountId],
      ),
    ).rejects.toMatchObject({
      code: '23514',
      constraint: 'wallets_user_nonnegative',
    });
  });

  it('requires an account for a user wallet', async () => {
    await expect(
      pool.query(`INSERT INTO wallets (kind) VALUES ('user')`),
    ).rejects.toMatchObject({
      code: '23514',
      constraint: 'wallets_user_account_required',
    });
  });

  it('rejects a second reversal of the same transfer at the database level', async () => {
    await postTransfer({ reversalOf: transferId });
    await expect(
      postTransfer({ reversalOf: transferId }),
    ).rejects.toMatchObject({
      code: '23505',
      constraint: 'transfers_reverses_transfer_id_key',
    });
    expect(
      (
        await pool.query(
          'SELECT id FROM transfers WHERE reverses_transfer_id = $1',
          [transferId],
        )
      ).rowCount,
    ).toBe(1);
  });

  it('enforces idempotency for NULL admin accounts', async () => {
    await postTransfer({ initiator: null, key: 'admin-key' });
    await expect(
      postTransfer({ initiator: null, key: 'admin-key' }),
    ).rejects.toMatchObject({
      code: '23505',
      constraint: 'transfers_admin_idempotency_unique',
    });
    // Admin and account namespaces remain independent.
    await expect(postTransfer({ key: 'admin-key' })).resolves.toEqual(
      expect.any(String),
    );
  });

  it('enforces account-scoped idempotency while allowing different accounts', async () => {
    await postTransfer({ key: 'account-key' });
    await expect(postTransfer({ key: 'account-key' })).rejects.toMatchObject({
      code: '23505',
      constraint: 'transfers_account_idempotency_unique',
    });
    const otherAccount = randomUUID();
    await pool.query(
      `INSERT INTO accounts (id, name, email) VALUES ($1, 'Other', 'other@example.com')`,
      [otherAccount],
    );
    await expect(
      postTransfer({ key: 'account-key', initiator: otherAccount }),
    ).resolves.toEqual(expect.any(String));
  });

  it('retains exact BIGINT amounts beyond JavaScript safe integers', async () => {
    const id = await postTransfer({ amount: '9007199254740993' });
    expect(
      (
        await pool.query('SELECT amount_minor FROM transfers WHERE id = $1', [
          id,
        ])
      ).rows[0]?.amount_minor,
    ).toBe('9007199254740993');
    expect(
      (
        await pool.query(
          'SELECT SUM(amount_minor)::text AS total FROM ledger_entries WHERE transfer_id = $1',
          [id],
        )
      ).rows[0]?.total,
    ).toBe('0');
  });

  it('restores triggers and foreign keys after the privileged test reset', async () => {
    expect(
      (await pool.query('SHOW session_replication_role')).rows[0]
        ?.session_replication_role,
    ).toBe('origin');
    await expect(
      pool.query(`INSERT INTO wallets (account_id, kind) VALUES ($1, 'user')`, [
        randomUUID(),
      ]),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(pool.query('DELETE FROM ledger_entries')).rejects.toThrow(
      'append-only table',
    );
  });

  it('rolls both migrations down and reapplies them with the seed intact', async () => {
    try {
      await migrateTestDatabase('down');
      const result = await pool.query(
        `SELECT to_regclass('public.accounts') AS accounts, to_regclass('public.ledger_entries') AS entries, to_regprocedure('check_transfer_balanced()') AS balance_function`,
      );
      expect(result.rows).toEqual([
        { accounts: null, entries: null, balance_function: null },
      ]);
    } finally {
      await migrateTestDatabase('up');
    }
    expect(
      (
        await pool.query(
          'SELECT name, balance_minor FROM wallets WHERE id = $1',
          [externalWalletId],
        )
      ).rows,
    ).toEqual([{ name: 'EXTERNAL', balance_minor: '0' }]);
    await expect(pool.query('TRUNCATE ledger_entries')).rejects.toThrow(
      'append-only table',
    );
  });
});
