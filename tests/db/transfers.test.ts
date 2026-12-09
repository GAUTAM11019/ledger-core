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
import { pool } from '../../src/db/pool.js';
import { createAccount } from '../../src/services/accounts.service.js';
import * as repository from '../../src/repositories/transfers.repository.js';
import { externalWalletId, resetDatabase } from './database.js';

const app = createApp();
let alice: Awaited<ReturnType<typeof createAccount>>;
let bob: Awaited<ReturnType<typeof createAccount>>;

function funding(
  path: 'deposits' | 'withdrawals',
  walletId: string,
  amountMinor: number,
  key = randomUUID(),
) {
  return request(app)
    .post(`/v1/${path}`)
    .auth('test-admin-key', { type: 'bearer' })
    .set('Idempotency-Key', key)
    .send({ walletId, amountMinor });
}
function send(
  amountMinor = 100,
  key = randomUUID(),
  overrides: Record<string, unknown> = {},
  apiKey?: string,
) {
  return request(app)
    .post('/v1/transfers')
    .auth(apiKey ?? alice.apiKey, { type: 'bearer' })
    .set('Idempotency-Key', key)
    .send({
      fromWalletId: alice.wallet.id,
      toWalletId: bob.wallet.id,
      amountMinor,
      ...overrides,
    });
}
async function balance(id: string) {
  const result = await pool.query<{ balance_minor: string }>(
    'SELECT balance_minor FROM wallets WHERE id = $1',
    [id],
  );
  return result.rows[0]?.balance_minor;
}

beforeEach(async () => {
  await resetDatabase(pool);
  alice = await createAccount({ name: 'Alice', email: 'alice@example.com' });
  bob = await createAccount({ name: 'Bob', email: 'bob@example.com' });
});
afterEach(async () => {
  vi.restoreAllMocks();
  // Every successful test posting must leave both source of truth and cache
  // consistent, including after concurrency and injected failures.
  const invalid = await pool.query(`
    SELECT t.id FROM transfers t LEFT JOIN ledger_entries e ON e.transfer_id = t.id
    GROUP BY t.id HAVING COUNT(e.id) <> 2 OR SUM(e.amount_minor) <> 0
  `);
  expect(invalid.rows).toEqual([]);
  const mismatch = await pool.query(`
    SELECT w.id FROM wallets w LEFT JOIN ledger_entries e ON e.wallet_id = w.id
    GROUP BY w.id HAVING w.balance_minor <> COALESCE(SUM(e.amount_minor), 0)
  `);
  expect(mismatch.rows).toEqual([]);
});
afterAll(async () => {
  try {
    await resetDatabase(pool);
  } finally {
    await pool.end();
  }
});

describe('money transfers', () => {
  it('posts deposits, transfers and withdrawals as balanced entries and cached balances', async () => {
    await funding('deposits', alice.wallet.id, 1000).expect(201);
    const response = await send(300, randomUUID(), {
      description: 'Lunch',
    }).expect(201);
    expect(response.body.transfer).toMatchObject({
      type: 'transfer',
      status: 'completed',
      amount_minor: 300,
      description: 'Lunch',
      from_wallet_id: alice.wallet.id,
      to_wallet_id: bob.wallet.id,
      initiated_by_account_id: alice.account.id,
    });
    expect(response.headers['idempotent-replay']).toBeUndefined();
    expect(response.body.transfer.seq).toEqual(expect.any(String));
    const entries = await pool.query(
      'SELECT wallet_id, amount_minor FROM ledger_entries WHERE transfer_id = $1',
      [response.body.transfer.id],
    );
    expect(entries.rows).toEqual(
      expect.arrayContaining([
        { wallet_id: alice.wallet.id, amount_minor: '-300' },
        { wallet_id: bob.wallet.id, amount_minor: '300' },
      ]),
    );
    await funding('withdrawals', bob.wallet.id, 200).expect(201);
    expect(await balance(alice.wallet.id)).toBe('700');
    expect(await balance(bob.wallet.id)).toBe('100');
    expect(await balance(externalWalletId)).toBe('-800');
  });

  it('replays a committed transfer even when the sender can no longer fund it', async () => {
    await funding('deposits', alice.wallet.id, 100).expect(201);
    const key = randomUUID();
    const first = await send(100, key).expect(201);
    const replay = await send(100, key).expect(200);
    expect(replay.body).toEqual(first.body);
    expect(replay.headers['idempotent-replay']).toBe('true');
    expect(await balance(alice.wallet.id)).toBe('0');
    expect(await balance(bob.wallet.id)).toBe('100');
  });

  it('canonicalizes UUID casing and property order', async () => {
    await funding('deposits', alice.wallet.id, 100).expect(201);
    const key = randomUUID();
    const first = await send(100, key).expect(201);
    const replay = await request(app)
      .post('/v1/transfers')
      .auth(alice.apiKey, { type: 'bearer' })
      .set('Idempotency-Key', key)
      .send({
        amountMinor: 100,
        toWalletId: bob.wallet.id.toUpperCase(),
        fromWalletId: alice.wallet.id.toUpperCase(),
      })
      .expect(200);
    expect(replay.body).toEqual(first.body);
  });

  it.each([
    { amountMinor: 99 },
    { description: '' },
    { toWalletId: randomUUID() },
    { fromWalletId: randomUUID() },
  ])('rejects reused keys with different semantics: %j', async (overrides) => {
    await funding('deposits', alice.wallet.id, 100).expect(201);
    const key = randomUUID();
    await send(100, key).expect(201);
    const response = await send(100, key, overrides).expect(422);
    expect(response.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('allows retry after insufficient funds because the pending claim rolls back', async () => {
    const key = randomUUID();
    const failed = await send(100, key).expect(422);
    expect(failed.body.error.code).toBe('INSUFFICIENT_FUNDS');
    expect((await pool.query('SELECT id FROM transfers')).rowCount).toBe(0);
    await funding('deposits', alice.wallet.id, 100).expect(201);
    await send(100, key).expect(201);
  });

  it('rolls back entries and the idempotency claim if cache update fails', async () => {
    await funding('deposits', alice.wallet.id, 100).expect(201);
    const key = randomUUID();
    vi.spyOn(repository, 'updateBalances').mockRejectedValueOnce(
      new Error('injected cache failure'),
    );
    await send(100, key).expect(500);
    expect(
      (
        await pool.query(
          'SELECT id FROM transfers WHERE idempotency_key = $1',
          [key],
        )
      ).rowCount,
    ).toBe(0);
    expect(await balance(alice.wallet.id)).toBe('100');
    expect(await balance(bob.wallet.id)).toBe('0');
    await send(100, key).expect(201);
  });

  it('posts one transfer under concurrent identical requests', async () => {
    await funding('deposits', alice.wallet.id, 1000).expect(201);
    const key = randomUUID();
    const responses = await Promise.all(
      Array.from({ length: 8 }, () => send(100, key)),
    );
    expect(responses.filter((res) => res.status === 201)).toHaveLength(1);
    expect(responses.filter((res) => res.status === 200)).toHaveLength(7);
    expect(new Set(responses.map((res) => res.body.transfer.id)).size).toBe(1);
    expect(await balance(alice.wallet.id)).toBe('900');
    expect(await balance(bob.wallet.id)).toBe('100');
  });

  it('rejects one of two concurrent conflicting requests with the same key', async () => {
    await funding('deposits', alice.wallet.id, 1000).expect(201);
    const key = randomUUID();
    const responses = await Promise.all([send(100, key), send(200, key)]);
    expect(responses.map((res) => res.status).sort()).toEqual([201, 422]);
    expect(responses.find((res) => res.status === 422)?.body.error.code).toBe(
      'IDEMPOTENCY_KEY_REUSED',
    );
  });

  it('serializes concurrent spending without overspending', async () => {
    await funding('deposits', alice.wallet.id, 100).expect(201);
    const responses = await Promise.all([send(80), send(80)]);
    expect(responses.map((res) => res.status).sort()).toEqual([201, 422]);
    expect(responses.find((res) => res.status === 422)?.body.error.code).toBe(
      'INSUFFICIENT_FUNDS',
    );
    expect(await balance(alice.wallet.id)).toBe('20');
  });

  it('handles opposing concurrent transfers without deadlocks', async () => {
    await funding('deposits', alice.wallet.id, 1000).expect(201);
    await funding('deposits', bob.wallet.id, 1000).expect(201);
    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        i % 2 === 0
          ? send(10)
          : send(
              10,
              randomUUID(),
              { fromWalletId: bob.wallet.id, toWalletId: alice.wallet.id },
              bob.apiKey,
            ),
      ),
    );
    expect(responses.map((res) => res.status)).toEqual(Array(8).fill(201));
    expect(await balance(alice.wallet.id)).toBe('1000');
    expect(await balance(bob.wallet.id)).toBe('1000');
  });

  it('requires sender ownership and does not retain rejected transfers', async () => {
    await send(100, randomUUID(), {}, bob.apiKey).expect(404);
    await send(100, randomUUID(), { fromWalletId: randomUUID() }).expect(404);
    await send(100, randomUUID(), { toWalletId: randomUUID() }).expect(404);
    await send(100, randomUUID(), { toWalletId: alice.wallet.id }).expect(422);
    expect((await pool.query('SELECT id FROM transfers')).rowCount).toBe(0);
  });

  it('requires admin credentials for funding and rejects system-wallet targets', async () => {
    for (const path of ['deposits', 'withdrawals']) {
      await request(app)
        .post(`/v1/${path}`)
        .auth(alice.apiKey, { type: 'bearer' })
        .set('Idempotency-Key', randomUUID())
        .send({ walletId: alice.wallet.id, amountMinor: 100 })
        .expect(403);
      await request(app)
        .post(`/v1/${path}`)
        .send({ walletId: alice.wallet.id, amountMinor: 100 })
        .expect(401);
    }
    await funding('deposits', externalWalletId, 100).expect(422);
    await funding('withdrawals', alice.wallet.id, 100).expect(422);
    expect((await pool.query('SELECT id FROM transfers')).rowCount).toBe(0);
  });

  it('shares admin idempotency across funding routes and replays deposits and withdrawals', async () => {
    const key = randomUUID();
    const first = await funding('deposits', alice.wallet.id, 100, key).expect(
      201,
    );
    const replay = await funding('deposits', alice.wallet.id, 100, key).expect(
      200,
    );
    expect(replay.body).toEqual(first.body);
    expect(replay.headers['idempotent-replay']).toBe('true');
    const reused = await funding(
      'withdrawals',
      alice.wallet.id,
      100,
      key,
    ).expect(422);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const withdrawalKey = randomUUID();
    const withdrawn = await funding(
      'withdrawals',
      alice.wallet.id,
      100,
      withdrawalKey,
    ).expect(201);
    expect(
      (
        await funding(
          'withdrawals',
          alice.wallet.id,
          100,
          withdrawalKey,
        ).expect(200)
      ).body,
    ).toEqual(withdrawn.body);
  });

  it('uses separate account idempotency namespaces', async () => {
    const key = randomUUID();
    await funding('deposits', alice.wallet.id, 100, key).expect(201);
    await send(100, key).expect(201);
    await send(
      100,
      key,
      { fromWalletId: bob.wallet.id, toWalletId: alice.wallet.id },
      bob.apiKey,
    ).expect(201);
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '100', null])(
    'rejects invalid amount %s before posting',
    async (amountMinor) => {
      await send(100, randomUUID(), { amountMinor }).expect(400);
      expect((await pool.query('SELECT id FROM transfers')).rowCount).toBe(0);
    },
  );

  it.each([undefined, 'short', 'x'.repeat(65)])(
    'requires a valid idempotency key: %s',
    async (key) => {
      const call = request(app)
        .post('/v1/transfers')
        .auth(alice.apiKey, { type: 'bearer' });
      if (key !== undefined) call.set('Idempotency-Key', key);
      const response = await call
        .send({
          fromWalletId: alice.wallet.id,
          toWalletId: bob.wallet.id,
          amountMinor: 1,
        })
        .expect(400);
      expect(response.body.error.details.location).toBe('headers');
    },
  );

  it('handles the largest safe amount exactly', async () => {
    await funding('deposits', alice.wallet.id, Number.MAX_SAFE_INTEGER).expect(
      201,
    );
    const result = await send(Number.MAX_SAFE_INTEGER).expect(201);
    expect(result.body.transfer.amount_minor).toBe(Number.MAX_SAFE_INTEGER);
    expect(await balance(bob.wallet.id)).toBe('9007199254740991');
  });
});
