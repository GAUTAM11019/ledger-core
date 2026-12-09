import { randomUUID } from 'node:crypto';
import request from 'supertest';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createApp } from '../../src/app.js';
import { pool, withTransaction } from '../../src/db/pool.js';
import { createAccount } from '../../src/services/accounts.service.js';
import { deposit } from '../../src/services/transferService.js';
import * as repository from '../../src/repositories/reconciliation.repository.js';
import { externalWalletId, resetDatabase } from './database.js';
import { withDisabledTestTriggers } from './privileged.js';

const app = createApp();
let account: Awaited<ReturnType<typeof createAccount>>;
let transferId: string;
function check(key = 'test-admin-key') {
  return request(app)
    .get('/v1/admin/reconciliation')
    .auth(key, { type: 'bearer' });
}
beforeEach(async () => {
  await resetDatabase(pool);
  account = await createAccount({
    name: 'Reconcile',
    email: 'reconcile@example.com',
  });
  transferId = (
    await deposit(randomUUID(), {
      walletId: account.wallet.id,
      amountMinor: 1000,
    })
  ).transfer.id;
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  try {
    await resetDatabase(pool);
  } finally {
    await pool.end();
  }
});

describe('admin reconciliation', () => {
  it('returns ok for healthy data with exact counts and a database timestamp', async () => {
    const response = await check().expect(200);
    expect(response.body).toEqual({
      status: 'ok',
      checkedAt: expect.any(String),
      checks: {
        globalEntrySumIsZero: true,
        globalEntrySum: 0,
        unbalancedTransfers: [],
        walletBalanceMismatches: [],
        transfersWithoutEntries: [],
        counts: { wallets: 2, transfers: 1, entries: 2 },
      },
    });
    expect(Number.isNaN(Date.parse(response.body.checkedAt))).toBe(false);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['content-type']).toContain('application/json');
  });

  it('handles an empty ledger and an unused zero-balance wallet', async () => {
    await resetDatabase(pool);
    const response = await check().expect(200);
    expect(response.body.status).toBe('ok');
    expect(response.body.checks.globalEntrySum).toBe(0);
    expect(response.body.checks.counts).toEqual({
      wallets: 1,
      transfers: 0,
      entries: 0,
    });
  });

  it('reports precisely a cached-balance tamper without repairing it or throwing', async () => {
    await withDisabledTestTriggers(async (client) => {
      await client.query(
        'UPDATE wallets SET balance_minor = balance_minor + 37 WHERE id = $1',
        [account.wallet.id],
      );
    });
    const response = await check().expect(200);
    expect(response.body.status).toBe('mismatch');
    expect(response.body.checks).toEqual({
      globalEntrySumIsZero: true,
      globalEntrySum: 0,
      unbalancedTransfers: [],
      walletBalanceMismatches: [
        {
          walletId: account.wallet.id,
          cachedBalance: 1037,
          computedBalance: 1000,
        },
      ],
      transfersWithoutEntries: [],
      counts: { wallets: 2, transfers: 1, entries: 2 },
    });
    expect(
      (
        await pool.query('SELECT balance_minor FROM wallets WHERE id = $1', [
          account.wallet.id,
        ])
      ).rows[0].balance_minor,
    ).toBe('1037');
    expect(
      (await pool.query('SHOW session_replication_role')).rows[0]
        .session_replication_role,
    ).toBe('origin');
    await expect(
      pool.query('DELETE FROM ledger_entries WHERE transfer_id = $1', [
        transferId,
      ]),
    ).rejects.toThrow('append-only table');
  });

  it('reports a nonzero global sum and the exact unbalanced transfer', async () => {
    await withDisabledTestTriggers(async (client) => {
      await client.query(
        'UPDATE ledger_entries SET amount_minor = amount_minor + 1 WHERE transfer_id = $1 AND wallet_id = $2',
        [transferId, account.wallet.id],
      );
    });
    const response = await check().expect(200);
    expect(response.body.status).toBe('mismatch');
    expect(response.body.checks).toMatchObject({
      globalEntrySumIsZero: false,
      globalEntrySum: 1,
      unbalancedTransfers: [transferId],
      walletBalanceMismatches: [
        {
          walletId: account.wallet.id,
          cachedBalance: 1000,
          computedBalance: 1001,
        },
      ],
      transfersWithoutEntries: [],
    });
  });

  it('detects transfers with no entries and treats absent wallet entries as zero', async () => {
    await withDisabledTestTriggers(async (client) => {
      await client.query('DELETE FROM ledger_entries WHERE transfer_id = $1', [
        transferId,
      ]);
    });
    const response = await check().expect(200);
    expect(response.body.status).toBe('mismatch');
    expect(response.body.checks).toMatchObject({
      globalEntrySumIsZero: true,
      globalEntrySum: 0,
      unbalancedTransfers: [],
      transfersWithoutEntries: [transferId],
      counts: { wallets: 2, transfers: 1, entries: 0 },
    });
    expect(response.body.checks.walletBalanceMismatches).toEqual(
      expect.arrayContaining([
        {
          walletId: account.wallet.id,
          cachedBalance: 1000,
          computedBalance: 0,
        },
        {
          walletId: externalWalletId,
          cachedBalance: -1000,
          computedBalance: 0,
        },
      ]),
    );
    expect(response.body.checks.walletBalanceMismatches).toHaveLength(2);
  });

  it('returns exact integer JSON tokens even when aggregate drift exceeds BIGINT', async () => {
    await deposit(randomUUID(), {
      walletId: account.wallet.id,
      amountMinor: 1000,
    });
    await withDisabledTestTriggers(async (client) => {
      await client.query(
        'UPDATE ledger_entries SET amount_minor = 9223372036854775807 WHERE wallet_id = $1',
        [account.wallet.id],
      );
      await client.query(
        'UPDATE wallets SET balance_minor = 9007199254740993 WHERE id = $1',
        [account.wallet.id],
      );
    });
    const response = await check().expect(200);
    expect(response.body.status).toBe('mismatch');
    expect(response.text).toContain('"globalEntrySum":18446744073709549614');
    expect(response.text).toContain('"cachedBalance":9007199254740993');
    expect(response.text).toContain('"computedBalance":18446744073709551614');
    expect(response.body.checks.unbalancedTransfers).toHaveLength(2);
  });

  it('keeps every check on the same read-only repeatable-read snapshot', async () => {
    const originalSummary = repository.reconciliationSummary;
    vi.spyOn(repository, 'reconciliationSummary').mockImplementationOnce(
      async (client) => {
        const settings = await client.query(
          `SELECT current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS read_only`,
        );
        expect(settings.rows).toEqual([
          { isolation: 'repeatable read', read_only: 'on' },
        ]);
        const summary = await originalSummary(client);
        // Commit drift through a separate privileged connection between checks.
        await withDisabledTestTriggers(async (writer) => {
          await writer.query(
            'UPDATE wallets SET balance_minor = balance_minor + 7 WHERE id = $1',
            [account.wallet.id],
          );
        });
        return summary;
      },
    );
    const snapshot = await check().expect(200);
    expect(snapshot.body.status).toBe('ok');
    expect(snapshot.body.checks.walletBalanceMismatches).toEqual([]);
    const nextSnapshot = await check().expect(200);
    expect(nextSnapshot.body.status).toBe('mismatch');
    expect(nextSnapshot.body.checks.walletBalanceMismatches).toEqual([
      {
        walletId: account.wallet.id,
        cachedBalance: 1007,
        computedBalance: 1000,
      },
    ]);
  });

  it('enforces read-only at the database level and restores pooled connection defaults', async () => {
    await expect(
      withTransaction(
        async (client) => {
          await client.query(
            'UPDATE wallets SET balance_minor = balance_minor WHERE id = $1',
            [account.wallet.id],
          );
        },
        { isolation: 'REPEATABLE READ', readOnly: true },
      ),
    ).rejects.toMatchObject({ code: '25006' });
    await deposit(randomUUID(), {
      walletId: account.wallet.id,
      amountMinor: 1,
    });
    expect((await check().expect(200)).body.status).toBe('ok');
  });

  it('requires admin authentication', async () => {
    await request(app).get('/v1/admin/reconciliation').expect(401);
    await check('invalid').expect(401);
    await check(account.apiKey).expect(403);
  });
});
