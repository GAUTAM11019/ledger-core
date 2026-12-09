import { randomUUID } from 'node:crypto';
import request, { type Response } from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { pool } from '../../src/db/pool.js';
import { createAccount } from '../../src/services/accounts.service.js';
import {
  deposit,
  transfer,
  withdraw,
  reverseTransfer,
} from '../../src/services/transferService.js';
import { resetDatabase } from './database.js';

const app = createApp();
let alice: Awaited<ReturnType<typeof createAccount>>;
let bob: Awaited<ReturnType<typeof createAccount>>;
let secondWallet: string;
let reversedId: string;

function entries(
  query: Record<string, unknown> = {},
  walletId = alice.wallet.id,
  key = alice.apiKey,
) {
  return request(app)
    .get(`/v1/wallets/${walletId}/entries`)
    .auth(key, { type: 'bearer' })
    .query(query);
}
function transfers(query: Record<string, unknown> = {}, key = alice.apiKey) {
  return request(app)
    .get('/v1/transfers')
    .auth(key, { type: 'bearer' })
    .query(query);
}
beforeEach(async () => {
  await resetDatabase(pool);
  alice = await createAccount({ name: 'Alice', email: 'alice@example.com' });
  bob = await createAccount({ name: 'Bob', email: 'bob@example.com' });
  secondWallet = randomUUID();
  await pool.query(
    `INSERT INTO wallets (id, account_id, kind) VALUES ($1, $2, 'user')`,
    [secondWallet, alice.account.id],
  );
  await deposit(randomUUID(), { walletId: alice.wallet.id, amountMinor: 1000 });
  await deposit(randomUUID(), { walletId: bob.wallet.id, amountMinor: 1000 });
  await transfer(bob.account.id, randomUUID(), {
    fromWalletId: bob.wallet.id,
    toWalletId: alice.wallet.id,
    amountMinor: 20,
  });
  const sent = await transfer(alice.account.id, randomUUID(), {
    fromWalletId: alice.wallet.id,
    toWalletId: bob.wallet.id,
    amountMinor: 30,
  });
  const reversal = await reverseTransfer(
    { role: 'admin' },
    randomUUID(),
    sent.transfer.id,
  );
  reversedId = reversal.transfer.id;
  await transfer(alice.account.id, randomUUID(), {
    fromWalletId: alice.wallet.id,
    toWalletId: secondWallet,
    amountMinor: 40,
  });
  await withdraw(randomUUID(), { walletId: alice.wallet.id, amountMinor: 50 });
});
afterAll(async () => {
  try {
    await resetDatabase(pool);
  } finally {
    await pool.end();
  }
});

describe('keyset history', () => {
  it.each(['entries', 'transfers'])(
    '%s pages have no duplicates or gaps while new rows are inserted',
    async (kind) => {
      for (let i = 0; i < 27; i++)
        await deposit(randomUUID(), {
          walletId: alice.wallet.id,
          amountMinor: i + 1,
        });
      const expected =
        kind === 'entries'
          ? await pool.query<{ id: string }>(
              'SELECT id FROM ledger_entries WHERE wallet_id = $1 ORDER BY id DESC',
              [alice.wallet.id],
            )
          : await pool.query<{ id: string }>(
              `SELECT t.id FROM transfers t WHERE EXISTS (SELECT 1 FROM wallets w WHERE w.account_id = $1 AND w.id IN (t.from_wallet_id, t.to_wallet_id)) ORDER BY t.seq DESC`,
              [alice.account.id],
            );
      const fetch = kind === 'entries' ? entries : transfers;
      expect((await fetch().expect(200)).body.data).toHaveLength(25);
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const response: Response = await fetch({
          limit: 4,
          ...(cursor ? { cursor } : {}),
        }).expect(200);
        seen.push(...response.body.data.map((row: { id: string }) => row.id));
        cursor = response.body.nextCursor;
        if (cursor)
          await deposit(randomUUID(), {
            walletId: alice.wallet.id,
            amountMinor: 1,
          });
      } while (cursor);
      expect(seen).toEqual(expected.rows.map((row) => row.id));
      expect(new Set(seen).size).toBe(seen.length);
    },
  );

  it('filters signed entries and uses inclusive date bounds', async () => {
    for (const direction of ['debit', 'credit']) {
      const response = await entries({
        direction,
        from: '2000-01-01',
        to: '2100-01-01T00:00:00+00:00',
      }).expect(200);
      expect(response.body.data.length).toBeGreaterThan(0);
      for (const entry of response.body.data) {
        expect(Number.isSafeInteger(entry.amount_minor)).toBe(true);
        expect(
          direction === 'debit'
            ? entry.amount_minor < 0
            : entry.amount_minor > 0,
        ).toBe(true);
        expect(typeof entry.id).toBe('string');
      }
    }
    expect((await entries({ from: '2100-01-01' }).expect(200)).body).toEqual({
      data: [],
      nextCursor: null,
    });
    expect((await entries({ to: '2000-01-01' }).expect(200)).body.data).toEqual(
      [],
    );
  });

  it('lists incoming, outgoing, funding and reversal rows, deduplicating internal transfers', async () => {
    const response = await transfers().expect(200);
    expect(response.body.data).toHaveLength(6);
    expect(
      new Set(response.body.data.map((row: { id: string }) => row.id)).size,
    ).toBe(6);
    const filtered = await transfers({
      type: 'transfer',
      minAmountMinor: 20,
      maxAmountMinor: 30,
      from: '2000-01-01',
      to: '2100-01-01',
      walletId: alice.wallet.id,
    }).expect(200);
    expect(
      filtered.body.data.map(
        (row: { amount_minor: number }) => row.amount_minor,
      ),
    ).toEqual([30, 20]);
    expect(
      (await transfers({ type: 'reversal' }).expect(200)).body.data[0].id,
    ).toBe(reversedId);
    expect(
      (await transfers({ walletId: secondWallet }).expect(200)).body.data,
    ).toHaveLength(1);
    expect(
      (await transfers({ minAmountMinor: 40, maxAmountMinor: 40 }).expect(200))
        .body.data[0].amount_minor,
    ).toBe(40);
    expect(
      (await transfers({ from: '2100-01-01' }).expect(200)).body.data,
    ).toEqual([]);
    expect(
      (await transfers({ to: '2000-01-01' }).expect(200)).body.data,
    ).toEqual([]);
  });

  it('applies filters before paginating', async () => {
    const collected: string[] = [];
    let cursor: string | null = null;
    do {
      const result: Response = await transfers({
        type: 'transfer',
        limit: 1,
        ...(cursor ? { cursor } : {}),
      }).expect(200);
      collected.push(...result.body.data.map((row: { id: string }) => row.id));
      cursor = result.body.nextCursor;
    } while (cursor);
    expect(collected).toEqual(
      (await transfers({ type: 'transfer' }).expect(200)).body.data.map(
        (row: { id: string }) => row.id,
      ),
    );
    expect(collected).toHaveLength(3);
  });

  it('enforces ownership even with a wallet filter or a borrowed cursor', async () => {
    await entries({}, bob.wallet.id).expect(404);
    await entries({}, randomUUID()).expect(404);
    await transfers({ walletId: bob.wallet.id }).expect(404);
    await transfers({ walletId: randomUUID() }).expect(404);
    await request(app).get('/v1/transfers').expect(401);
    await transfers({}, 'test-admin-key').expect(403);
    const other = await entries({ limit: 1 }, bob.wallet.id, bob.apiKey).expect(
      200,
    );
    const own = await entries({ cursor: other.body.nextCursor }).expect(200);
    expect(
      own.body.data.every(
        (row: { wallet_id: string }) => row.wallet_id === alice.wallet.id,
      ),
    ).toBe(true);
  });

  it.each([
    '!',
    '123',
    '',
    'MQ==',
    Buffer.from('0').toString('base64url'),
    Buffer.from('-1').toString('base64url'),
    Buffer.from('1.5').toString('base64url'),
    Buffer.from('01').toString('base64url'),
    Buffer.from('9223372036854775808').toString('base64url'),
  ])('rejects malformed or out-of-range cursor %s', async (cursor) => {
    for (const call of [entries({ cursor }), transfers({ cursor })]) {
      const response = await call.expect(400);
      expect(response.body.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it.each([
    { limit: 0 },
    { limit: 101 },
    { limit: 1.5 },
    { from: 'invalid' },
    { from: '2026-02-30' },
    { from: '2100-01-01', to: '2000-01-01' },
  ])('validates shared filters %j', async (query) => {
    await entries(query).expect(400);
    await transfers(query).expect(400);
  });
  it.each([
    { minAmountMinor: '-1' },
    { maxAmountMinor: '1.5' },
    { maxAmountMinor: '9007199254740992' },
    { minAmountMinor: '20', maxAmountMinor: '10' },
    { walletId: 'invalid' },
    { type: 'unknown' },
  ])('validates transfer filters %j', async (query) => {
    await transfers(query).expect(400);
  });

  it('preserves bigint cursors above Number.MAX_SAFE_INTEGER and terminates exact-size pages', async () => {
    await pool.query(
      `SELECT setval(pg_get_serial_sequence('ledger_entries', 'id'), 9007199254740993, false)`,
    );
    await pool.query(
      `SELECT setval(pg_get_serial_sequence('transfers', 'seq'), 9007199254740993, false)`,
    );
    await deposit(randomUUID(), { walletId: alice.wallet.id, amountMinor: 1 });
    await deposit(randomUUID(), { walletId: alice.wallet.id, amountMinor: 2 });
    for (const fetch of [entries, transfers]) {
      const first = await fetch({ limit: 1 }).expect(200);
      expect(
        BigInt(Buffer.from(first.body.nextCursor, 'base64url').toString()),
      ).toBeGreaterThan(BigInt(Number.MAX_SAFE_INTEGER));
      const next = await fetch({
        limit: 1,
        cursor: first.body.nextCursor,
      }).expect(200);
      expect(next.body.data[0].amount_minor).toBe(1);
    }
    const single = await transfers({ walletId: secondWallet, limit: 1 }).expect(
      200,
    );
    expect(single.body.data).toHaveLength(1);
    expect(single.body.nextCursor).toBeNull();
    expect(
      (
        await entries({
          cursor: Buffer.from('1').toString('base64url'),
        }).expect(200)
      ).body,
    ).toEqual({ data: [], nextCursor: null });
  });
});
