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
import { resetDatabase } from './database.js';

const app = createApp();
const admin = 'test-admin-key';
let alice: Awaited<ReturnType<typeof createAccount>>;
let bob: Awaited<ReturnType<typeof createAccount>>;
let outsider: Awaited<ReturnType<typeof createAccount>>;
let depositId: string;
let originalId: string;

function funding(
  path: 'deposits' | 'withdrawals',
  walletId: string,
  amountMinor: number,
) {
  return request(app)
    .post(`/v1/${path}`)
    .auth(admin, { type: 'bearer' })
    .set('Idempotency-Key', randomUUID())
    .send({ walletId, amountMinor });
}
function reverse(id = originalId, key = randomUUID(), token = bob.apiKey) {
  return request(app)
    .post(`/v1/transfers/${id}/reverse`)
    .type('json')
    .auth(token, { type: 'bearer' })
    .set('Idempotency-Key', key);
}
function read(id = originalId, token = alice.apiKey) {
  return request(app)
    .get(`/v1/transfers/${id}`)
    .auth(token, { type: 'bearer' });
}
async function send(amountMinor = 100) {
  return request(app)
    .post('/v1/transfers')
    .auth(alice.apiKey, { type: 'bearer' })
    .set('Idempotency-Key', randomUUID())
    .send({
      fromWalletId: alice.wallet.id,
      toWalletId: bob.wallet.id,
      amountMinor,
    })
    .expect(201);
}
beforeEach(async () => {
  await resetDatabase(pool);
  alice = await createAccount({ name: 'Alice', email: 'alice@example.com' });
  bob = await createAccount({ name: 'Bob', email: 'bob@example.com' });
  outsider = await createAccount({ name: 'Other', email: 'other@example.com' });
  depositId = (await funding('deposits', alice.wallet.id, 1000).expect(201))
    .body.transfer.id;
  originalId = (await send()).body.transfer.id;
});
afterEach(async () => {
  vi.restoreAllMocks();
  expect(
    (
      await pool.query(
        `SELECT t.id FROM transfers t LEFT JOIN ledger_entries e ON e.transfer_id = t.id GROUP BY t.id HAVING COUNT(e.id) <> 2 OR SUM(e.amount_minor) <> 0`,
      )
    ).rows,
  ).toEqual([]);
  expect(
    (
      await pool.query(
        `SELECT w.id FROM wallets w LEFT JOIN ledger_entries e ON e.wallet_id = w.id GROUP BY w.id HAVING w.balance_minor <> COALESCE(SUM(e.amount_minor), 0)`,
      )
    ).rows,
  ).toEqual([]);
});
afterAll(async () => {
  try {
    await resetDatabase(pool);
  } finally {
    await pool.end();
  }
});

describe('transfer reversals and reads', () => {
  it('lets the recipient append a compensating transfer without touching originals', async () => {
    const before = await pool.query('SELECT * FROM transfers WHERE id = $1', [
      originalId,
    ]);
    const entries = await pool.query(
      'SELECT * FROM ledger_entries WHERE transfer_id = $1 ORDER BY id',
      [originalId],
    );
    const result = await reverse().expect(201);
    expect(result.body.transfer).toMatchObject({
      type: 'reversal',
      status: 'completed',
      from_wallet_id: bob.wallet.id,
      to_wallet_id: alice.wallet.id,
      amount_minor: 100,
      reverses_transfer_id: originalId,
      initiated_by_account_id: bob.account.id,
    });
    expect(
      (await pool.query('SELECT * FROM transfers WHERE id = $1', [originalId]))
        .rows,
    ).toEqual(before.rows);
    expect(
      (
        await pool.query(
          'SELECT * FROM ledger_entries WHERE transfer_id = $1 ORDER BY id',
          [originalId],
        )
      ).rows,
    ).toEqual(entries.rows);
    expect(
      (
        await pool.query(
          'SELECT wallet_id, amount_minor FROM ledger_entries WHERE transfer_id = $1',
          [result.body.transfer.id],
        )
      ).rows,
    ).toEqual(
      expect.arrayContaining([
        { wallet_id: bob.wallet.id, amount_minor: '-100' },
        { wallet_id: alice.wallet.id, amount_minor: '100' },
      ]),
    );
    expect((await read().expect(200)).body.transfer.reversedBy).toBe(
      result.body.transfer.id,
    );
    expect(
      (await read(result.body.transfer.id).expect(200)).body.transfer
        .reversedBy,
    ).toBeNull();
  });

  it('allows either owner or admin to read and hides transfers from outsiders', async () => {
    for (const key of [alice.apiKey, bob.apiKey, admin]) {
      const response = await read(originalId, key).expect(200);
      expect(response.body.transfer.reversedBy).toBeNull();
      expect(response.body.transfer).not.toHaveProperty('request_hash');
    }
    await read(originalId, outsider.apiKey).expect(404);
    await read(randomUUID(), admin).expect(404);
    await read('invalid', admin).expect(400);
    await request(app).get(`/v1/transfers/${originalId}`).expect(401);
  });

  it('rejects the original sender and unrelated callers', async () => {
    await reverse(originalId, randomUUID(), alice.apiKey).expect(403);
    await reverse(originalId, randomUUID(), outsider.apiKey).expect(404);
    await reverse(randomUUID(), randomUUID(), admin).expect(404);
    expect(
      (await pool.query(`SELECT id FROM transfers WHERE type = 'reversal'`))
        .rowCount,
    ).toBe(0);
  });

  it('requires idempotency, authentication and valid params, and rejects an unexpected body', async () => {
    await request(app)
      .post(`/v1/transfers/${originalId}/reverse`)
      .type('json')
      .expect(401);
    await request(app)
      .post(`/v1/transfers/${originalId}/reverse`)
      .type('json')
      .auth(admin, { type: 'bearer' })
      .expect(400);
    await reverse('invalid', randomUUID(), admin).expect(400);
    await reverse().send({ amountMinor: 1 }).expect(400);
  });

  it('allows admin to reverse an ordinary transfer', async () => {
    const result = await reverse(originalId, randomUUID(), admin)
      .send({})
      .expect(201);
    expect(result.body.transfer.initiated_by_account_id).toBeNull();
  });

  it('replays with the same key and maps a second reversal to ALREADY_REVERSED', async () => {
    const key = randomUUID();
    const first = await reverse(originalId, key).expect(201);
    const replay = await reverse(originalId.toUpperCase(), key).expect(200);
    expect(replay.body).toEqual(first.body);
    expect(replay.headers['idempotent-replay']).toBe('true');
    for (const token of [bob.apiKey, admin]) {
      const duplicate = await reverse(originalId, randomUUID(), token).expect(
        409,
      );
      expect(duplicate.body.error.code).toBe('ALREADY_REVERSED');
    }
  });

  it('rejects reversing a reversal with 409', async () => {
    const result = await reverse().expect(201);
    for (const token of [alice.apiKey, admin]) {
      const response = await reverse(
        result.body.transfer.id,
        randomUUID(),
        token,
      ).expect(409);
      expect(response.body.error.code).toBe('CONFLICT');
    }
  });

  it('rolls back insufficient funds and allows the same key after funding', async () => {
    await funding('withdrawals', bob.wallet.id, 100).expect(201);
    const key = randomUUID();
    const failure = await reverse(originalId, key).expect(422);
    expect(failure.body.error.code).toBe('INSUFFICIENT_FUNDS');
    expect(
      (
        await pool.query(
          'SELECT id FROM transfers WHERE reverses_transfer_id = $1',
          [originalId],
        )
      ).rowCount,
    ).toBe(0);
    expect((await read().expect(200)).body.transfer.reversedBy).toBeNull();
    await funding('deposits', bob.wallet.id, 100).expect(201);
    await reverse(originalId, key).expect(201);
  });

  it('keeps deposit and withdrawal reversals admin-only and checks user funds', async () => {
    await reverse(depositId, randomUUID(), alice.apiKey).expect(403);
    const key = randomUUID();
    const insufficient = await reverse(depositId, key, admin).expect(422);
    expect(insufficient.body.error.code).toBe('INSUFFICIENT_FUNDS');
    await reverse().expect(201);
    const depositReversal = await reverse(depositId, key, admin).expect(201);
    expect(depositReversal.body.transfer.amount_minor).toBe(1000);
    await funding('deposits', alice.wallet.id, 100).expect(201);
    const withdrawal = await funding(
      'withdrawals',
      alice.wallet.id,
      100,
    ).expect(201);
    await reverse(
      withdrawal.body.transfer.id,
      randomUUID(),
      alice.apiKey,
    ).expect(403);
    const reversed = await reverse(
      withdrawal.body.transfer.id,
      randomUUID(),
      admin,
    ).expect(201);
    expect(reversed.body.transfer.to_wallet_id).toBe(alice.wallet.id);
  });

  it('allows a negative EXTERNAL balance when reversing a withdrawal', async () => {
    const withdrawal = await funding(
      'withdrawals',
      alice.wallet.id,
      100,
    ).expect(201);
    await reverse(withdrawal.body.transfer.id, randomUUID(), admin).expect(201);
    expect(
      (
        await pool.query(
          `SELECT balance_minor FROM wallets WHERE name = 'EXTERNAL'`,
        )
      ).rows[0].balance_minor,
    ).toBe('-1000');
  });

  it('includes the original transfer ID in reversal idempotency semantics', async () => {
    const secondId = (await send()).body.transfer.id;
    const key = randomUUID();
    await reverse(originalId, key).expect(201);
    const reused = await reverse(secondId, key).expect(422);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(
      (await read(secondId).expect(200)).body.transfer.reversedBy,
    ).toBeNull();
  });

  it('posts one reversal for concurrent identical retries', async () => {
    const key = randomUUID();
    const responses = await Promise.all(
      Array.from({ length: 6 }, () => reverse(originalId, key)),
    );
    expect(
      responses.filter((response) => response.status === 201),
    ).toHaveLength(1);
    expect(
      responses.filter((response) => response.status === 200),
    ).toHaveLength(5);
    expect(
      new Set(responses.map((response) => response.body.transfer.id)).size,
    ).toBe(1);
  });

  it('lets only one concurrent reversal with different keys commit', async () => {
    const responses = await Promise.all([
      reverse(),
      reverse(originalId, randomUUID(), admin),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([
      201, 409,
    ]);
    expect(
      responses.find((response) => response.status === 409)?.body.error.code,
    ).toBe('ALREADY_REVERSED');
    expect(
      (
        await pool.query(
          'SELECT id FROM transfers WHERE reverses_transfer_id = $1',
          [originalId],
        )
      ).rowCount,
    ).toBe(1);
  });

  it('rolls back a posting failure without reserving the reversal or its key', async () => {
    const key = randomUUID();
    vi.spyOn(repository, 'updateBalances').mockRejectedValueOnce(
      new Error('injected cache failure'),
    );
    await reverse(originalId, key).expect(500);
    expect((await read().expect(200)).body.transfer.reversedBy).toBeNull();
    await reverse(originalId, key).expect(201);
  });
});
