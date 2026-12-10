import { once } from 'node:events';
import { Agent, createServer } from 'node:http';
import request, { type Response } from 'supertest';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import { createApp } from '../../src/app.js';
import { pool } from '../../src/db/pool.js';
import { reconcile } from '../../src/services/reconciliation.service.js';
import { resetDatabase } from '../db/database.js';

type Account = {
  account: { id: string };
  wallet: { id: string };
  apiKey: string;
};
const server = createServer(createApp());
const httpAgent = new Agent({
  keepAlive: true,
  maxSockets: 300,
  maxFreeSockets: 300,
});
const admin = 'test-admin-key';
let sequence = 0;
const key = () => `concurrency-key-${++sequence}`;

async function settleAll<const T extends readonly PromiseLike<unknown>[]>(
  requests: T,
): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  const results = await Promise.allSettled(requests);
  const failures = results.filter((result) => result.status === 'rejected');
  if (failures.length)
    throw new AggregateError(
      failures.map((result) => result.reason),
      'Concurrent requests failed',
    );
  return results.map((result) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  }) as { -readonly [K in keyof T]: Awaited<T[K]> };
}

async function signup(index: number): Promise<Account> {
  const response = await request(server)
    .post('/v1/accounts')
    .send({
      name: `Account ${index}`,
      email: `concurrency-${index}@example.com`,
    })
    .expect(201);
  return response.body as Account;
}
function fund(account: Account, amountMinor: number) {
  return request(server)
    .post('/v1/deposits')
    .agent(httpAgent)
    .auth(admin, { type: 'bearer' })
    .set('Idempotency-Key', key())
    .send({ walletId: account.wallet.id, amountMinor });
}
function transfer(
  from: Account,
  to: Account,
  amountMinor: number,
  idempotencyKey = key(),
) {
  return request(server)
    .post('/v1/transfers')
    .agent(httpAgent)
    .auth(from.apiKey, { type: 'bearer' })
    .set('Idempotency-Key', idempotencyKey)
    .send({
      fromWalletId: from.wallet.id,
      toWalletId: to.wallet.id,
      amountMinor,
    });
}
function reverse(id: string) {
  return request(server)
    .post(`/v1/transfers/${id}/reverse`)
    .agent(httpAgent)
    .auth(admin, { type: 'bearer' })
    .set('Idempotency-Key', key())
    .send({});
}
async function balance(account: Account) {
  const response = await request(server)
    .get(`/v1/wallets/${account.wallet.id}`)
    .agent(httpAgent)
    .auth(account.apiKey, { type: 'bearer' })
    .expect(200);
  return response.body.wallet.balance_minor as number;
}
// Fixed-seed PRNG: workload and request order repeat exactly; scheduling remains
// genuinely concurrent. No sleeps, fake timers, mocks, or serialized requests.
function rng(seed: number) {
  let state = seed >>> 0;
  return (bound: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % bound;
  };
}

beforeAll(async () => {
  server.listen({ port: 0, host: '127.0.0.1', backlog: 4096 });
  await once(server, 'listening');
  // Hold all connections simultaneously so this proves twenty distinct server
  // backends, rather than repeatedly borrowing a single idle pool connection.
  expect(pool.options.max).toBe(20);
  const clients = await settleAll(
    Array.from({ length: 20 }, () => pool.connect()),
  );
  try {
    const backends = await settleAll(
      clients.map((client) =>
        client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'),
      ),
    );
    expect(new Set(backends.map((result) => result.rows[0]!.pid)).size).toBe(
      20,
    );
  } finally {
    clients.forEach((client) => client.release());
  }
}, 30000);
beforeEach(async () => {
  sequence = 0;
  await resetDatabase(pool);
});
afterEach(async () => {
  const report = await reconcile();
  expect(report.status).toBe('ok');
  expect(
    (
      await pool.query(
        'SELECT COALESCE(SUM(balance_minor), 0)::text AS total FROM wallets',
      )
    ).rows[0].total,
  ).toBe('0');
  // Entries are allocated only after ordered wallet locks. Thus this checks
  // every committed intermediate user balance, not merely the final sample.
  const negativeHistory = await pool.query(`
    SELECT wallet_id FROM (
      SELECT e.wallet_id, SUM(e.amount_minor) OVER (
        PARTITION BY e.wallet_id ORDER BY e.id ROWS UNBOUNDED PRECEDING
      ) AS balance
      FROM ledger_entries e JOIN wallets w ON w.id = e.wallet_id WHERE w.kind = 'user'
    ) history WHERE balance < 0
  `);
  expect(negativeHistory.rows).toEqual([]);
});
afterAll(async () => {
  httpAgent.destroy();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  try {
    await resetDatabase(pool);
  } finally {
    await pool.end();
  }
});

describe('real HTTP / PostgreSQL contention', () => {
  it('allows exactly 10 of 50 overdraft racers and never commits a negative user balance', async () => {
    const [alice, bob] = await settleAll([signup(0), signup(1)]);
    await fund(alice, 1000).expect(201);
    const responses = await settleAll(
      Array.from({ length: 50 }, () => transfer(alice, bob, 100)),
    );
    expect(
      responses.filter((response) => response.status === 201),
    ).toHaveLength(10);
    const failures = responses.filter((response) => response.status !== 201);
    expect(failures).toHaveLength(40);
    for (const response of failures) {
      expect(response.status).toBe(422);
      expect(response.body.error.code).toBe('INSUFFICIENT_FUNDS');
    }
    expect(await balance(alice)).toBe(0);
    expect(await balance(bob)).toBe(1000);
    expect(
      (await pool.query(`SELECT id FROM transfers WHERE type = 'transfer'`))
        .rowCount,
    ).toBe(10);
  }, 60000);

  it('posts one transfer and one pair of entries for 30 identical idempotency racers', async () => {
    const [alice, bob] = await settleAll([signup(0), signup(1)]);
    await fund(alice, 1000).expect(201);
    const sharedKey = key();
    const responses = await settleAll(
      Array.from({ length: 30 }, () => transfer(alice, bob, 100, sharedKey)),
    );
    expect(
      responses.filter((response) => response.status === 201),
    ).toHaveLength(1);
    expect(
      responses.filter((response) => response.status === 200),
    ).toHaveLength(29);
    for (const response of responses) {
      expect(response.body).toEqual(responses[0]!.body);
      if (response.status === 200)
        expect(response.headers['idempotent-replay']).toBe('true');
    }
    const rows = await pool.query<{ id: string }>(
      'SELECT id FROM transfers WHERE initiated_by_account_id = $1 AND idempotency_key = $2',
      [alice.account.id, sharedKey],
    );
    expect(rows.rowCount).toBe(1);
    const entries = await pool.query(
      'SELECT wallet_id, amount_minor FROM ledger_entries WHERE transfer_id = $1',
      [rows.rows[0]!.id],
    );
    expect(entries.rowCount).toBe(2);
    expect(entries.rows).toEqual(
      expect.arrayContaining([
        { wallet_id: alice.wallet.id, amount_minor: '-100' },
        { wallet_id: bob.wallet.id, amount_minor: '100' },
      ]),
    );
    expect(await balance(alice)).toBe(900);
    expect(await balance(bob)).toBe(100);
  }, 60000);

  it('rejects reusing an idempotency key for a different body with 422', async () => {
    const [alice, bob] = await settleAll([signup(0), signup(1)]);
    await fund(alice, 1000).expect(201);
    const sharedKey = key();
    await transfer(alice, bob, 100, sharedKey).expect(201);
    const response = await transfer(alice, bob, 101, sharedKey).expect(422);
    expect(response.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await balance(alice)).toBe(900);
  });

  it('completes 100 seeded random opposing transfers without surfaced deadlocks', async () => {
    const [alice, bob] = await settleAll([signup(0), signup(1)]);
    await fund(alice, 10000).expect(201);
    await fund(bob, 10000).expect(201);
    const random = rng(0xdeadbeef);
    const directions = Array.from({ length: 100 }, () => random(100) < 50);
    expect(directions.some(Boolean) && directions.some((value) => !value)).toBe(
      true,
    );
    const responses = await settleAll(
      directions.map((forward) =>
        forward ? transfer(alice, bob, 10) : transfer(bob, alice, 10),
      ),
    );
    for (const response of responses)
      expect(response.status, JSON.stringify(response.body)).toBe(201);
    const outgoing = directions.filter(Boolean).length;
    expect(await balance(alice)).toBe(
      10000 - outgoing * 10 + (100 - outgoing) * 10,
    );
    expect(await balance(bob)).toBe(
      10000 + outgoing * 10 - (100 - outgoing) * 10,
    );
  }, 60000);

  it('reconciles after 300 concurrent seeded transfers, deposits and reversals across five wallets', async () => {
    const accounts = await settleAll(
      Array.from({ length: 5 }, (_, index) => signup(index)),
    );
    for (const account of accounts) await fund(account, 10000).expect(201);
    const random = rng(0x51a7e);
    // Pre-create distinct reversible transfers. Funds exceed the maximum
    // possible debit workload, so every stress operation must succeed.
    const originals = await settleAll(
      Array.from({ length: 100 }, () => {
        const from = random(5);
        const to = (from + 1 + random(4)) % 5;
        return transfer(accounts[from]!, accounts[to]!, 1 + random(10));
      }),
    );
    for (const response of originals) expect(response.status).toBe(201);
    const work: Array<() => PromiseLike<Response>> = [];
    for (let index = 0; index < 100; index++) {
      const from = random(5);
      const to = (from + 1 + random(4)) % 5;
      const transferAmount = 1 + random(20);
      const depositTo = random(5);
      const depositAmount = 1 + random(20);
      const originalId = originals[index]!.body.transfer.id as string;
      work.push(() => transfer(accounts[from]!, accounts[to]!, transferAmount));
      work.push(() => fund(accounts[depositTo]!, depositAmount));
      work.push(() => reverse(originalId));
    }
    for (let index = work.length - 1; index > 0; index--) {
      const other = random(index + 1);
      [work[index], work[other]] = [work[other]!, work[index]!];
    }
    const responses = await settleAll(work.map((operation) => operation()));
    expect(responses).toHaveLength(300);
    for (const response of responses)
      expect(response.status, JSON.stringify(response.body)).toBe(201);
    const types = await pool.query(
      'SELECT type, COUNT(*)::int AS count FROM transfers GROUP BY type ORDER BY type',
    );
    expect(types.rows).toEqual([
      { type: 'deposit', count: 105 },
      { type: 'reversal', count: 100 },
      { type: 'transfer', count: 200 },
    ]);
    const report = await request(server)
      .get('/v1/admin/reconciliation')
      .agent(httpAgent)
      .auth(admin, { type: 'bearer' })
      .expect(200);
    expect(report.body.status).toBe('ok');
    expect(report.body.checks.counts).toEqual({
      wallets: 6,
      transfers: 405,
      entries: 810,
    });
    expect(
      (
        await pool.query(
          'SELECT SUM(balance_minor)::text AS total FROM wallets',
        )
      ).rows[0].total,
    ).toBe('0');
  }, 60000);

  it('allows exactly one of 20 simultaneous reversals with distinct keys', async () => {
    const [alice, bob] = await settleAll([signup(0), signup(1)]);
    await fund(alice, 1000).expect(201);
    const original = await transfer(alice, bob, 100).expect(201);
    const responses = await settleAll(
      Array.from({ length: 20 }, () => reverse(original.body.transfer.id)),
    );
    expect(
      responses.filter((response) => response.status === 201),
    ).toHaveLength(1);
    const losers = responses.filter((response) => response.status !== 201);
    expect(losers).toHaveLength(19);
    for (const response of losers) {
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('ALREADY_REVERSED');
    }
    const rows = await pool.query<{ id: string }>(
      'SELECT id FROM transfers WHERE reverses_transfer_id = $1',
      [original.body.transfer.id],
    );
    expect(rows.rowCount).toBe(1);
    expect(
      (
        await pool.query(
          'SELECT id FROM ledger_entries WHERE transfer_id = $1',
          [rows.rows[0]!.id],
        )
      ).rowCount,
    ).toBe(2);
    expect(await balance(alice)).toBe(1000);
    expect(await balance(bob)).toBe(0);
  }, 60000);

  it('rejects raw ledger UPDATE and DELETE through the application pool', async () => {
    const account = await signup(0);
    await fund(account, 1000).expect(201);
    const before = await pool.query('SELECT * FROM ledger_entries ORDER BY id');
    expect(before.rowCount).toBe(2);
    await expect(
      pool.query('UPDATE ledger_entries SET amount_minor = amount_minor'),
    ).rejects.toMatchObject({ code: 'P0001', message: 'append-only table' });
    await expect(
      pool.query('DELETE FROM ledger_entries'),
    ).rejects.toMatchObject({ code: 'P0001', message: 'append-only table' });
    expect(
      (await pool.query('SELECT * FROM ledger_entries ORDER BY id')).rows,
    ).toEqual(before.rows);
  });
});
