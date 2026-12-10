import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import pino from 'pino';
import { afterAll, beforeEach, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { pool } from '../../src/db/pool.js';
import { createAccount } from '../../src/services/accounts.service.js';
import { deposit } from '../../src/services/transferService.js';
import { resetDatabase } from './database.js';

beforeEach(async () => resetDatabase(pool));
afterAll(async () => {
  try {
    await resetDatabase(pool);
  } finally {
    await pool.end();
  }
});
const enabled = {
  enabled: true,
  windowMs: 60000,
  globalMax: 100,
  accountsMax: 2,
  moneyMax: 1,
};

it('returns the standard global 429 with request ID and Retry-After', async () => {
  const app = createApp({ rateLimits: { ...enabled, globalMax: 1 } });
  await request(app).get('/missing').expect(404);
  const response = await request(app)
    .get('/missing')
    .set('x-request-id', 'limited')
    .expect(429);
  expect(response.body).toEqual({
    error: {
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Too many requests',
      requestId: 'limited',
    },
  });
  expect(Number(response.headers['retry-after'])).toBeGreaterThan(0);
  expect(response.headers['x-request-id']).toBe('limited');
});

it('applies the stricter signup limit separately from the global limit', async () => {
  const app = createApp({ rateLimits: enabled });
  for (const email of ['one@example.com', 'two@example.com'])
    await request(app)
      .post('/v1/accounts')
      .send({ name: 'Test', email })
      .expect(201);
  const blocked = await request(app)
    .post('/v1/accounts')
    .send({ name: 'Test', email: 'three@example.com' })
    .expect(429);
  expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  expect((await pool.query('SELECT id FROM accounts')).rowCount).toBe(2);
  await request(app).get('/missing').expect(404);
});

it('keys money limits by account, sharing across API keys but not other accounts on the same IP', async () => {
  const alice = await createAccount({ name: 'A', email: 'a@example.com' });
  const bob = await createAccount({ name: 'B', email: 'b@example.com' });
  const secondKey = 'lk_' + randomUUID();
  await pool.query(
    'INSERT INTO api_keys (account_id, key_hash, key_prefix) VALUES ($1, $2, $3)',
    [
      alice.account.id,
      createHash('sha256').update(secondKey).digest('hex'),
      secondKey.slice(0, 8),
    ],
  );
  await deposit(randomUUID(), { walletId: alice.wallet.id, amountMinor: 10 });
  const app = createApp({ rateLimits: enabled });
  const send = (key: string, from: string, to: string) =>
    request(app)
      .post('/v1/transfers')
      .auth(key, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({ fromWalletId: from, toWalletId: to, amountMinor: 1 });
  await send(alice.apiKey, alice.wallet.id, bob.wallet.id).expect(201);
  const blocked = await send(secondKey, alice.wallet.id, bob.wallet.id).expect(
    429,
  );
  expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  await send(bob.apiKey, bob.wallet.id, alice.wallet.id).expect(201);
  await request(app)
    .get('/v1/wallets')
    .auth(alice.apiKey, { type: 'bearer' })
    .expect(200);
});

it('shares the admin money bucket across deposits, withdrawals and reversals', async () => {
  const account = await createAccount({ name: 'A', email: 'a@example.com' });
  const app = createApp({ rateLimits: enabled });
  const result = await request(app)
    .post('/v1/deposits')
    .auth('test-admin-key', { type: 'bearer' })
    .set('Idempotency-Key', randomUUID())
    .send({ walletId: account.wallet.id, amountMinor: 1 })
    .expect(201);
  await request(app)
    .post('/v1/withdrawals')
    .auth('test-admin-key', { type: 'bearer' })
    .set('Idempotency-Key', randomUUID())
    .send({ walletId: account.wallet.id, amountMinor: 1 })
    .expect(429);
  await request(app)
    .post(`/v1/transfers/${result.body.transfer.id}/reverse`)
    .type('json')
    .auth('test-admin-key', { type: 'bearer' })
    .set('Idempotency-Key', randomUUID())
    .expect(429);
});

it('disables limits by default in tests', async () => {
  const app = createApp({ rateLimits: { globalMax: 1 } });
  await request(app).get('/missing').expect(404);
  await request(app).get('/missing').expect(404);
});

it.each(['text/plain', 'application/x-www-form-urlencoded'])(
  'rejects non-JSON POST content %s with 415',
  async (type) => {
    const response = await request(createApp())
      .post('/v1/accounts')
      .set('Content-Type', type)
      .send('name=test')
      .expect(415);
    expect(response.body.error).toMatchObject({
      code: 'UNSUPPORTED_MEDIA_TYPE',
      requestId: response.headers['x-request-id'],
    });
  },
);
it('rejects missing POST content type and enforces the 10kb JSON limit', async () => {
  const app = createApp();
  await request(app).post('/v1/accounts').expect(415);
  const response = await request(app)
    .post('/v1/accounts')
    .send({ name: 'a'.repeat(10240), email: 'large@example.com' })
    .expect(413);
  expect(response.body.error).toMatchObject({
    code: 'PAYLOAD_TOO_LARGE',
    requestId: response.headers['x-request-id'],
  });
  expect((await pool.query('SELECT id FROM accounts')).rowCount).toBe(0);
});
it('sets Helmet headers, removes x-powered-by, and parses vendor JSON', async () => {
  const response = await request(createApp())
    .post('/v1/accounts')
    .set('Content-Type', 'application/vnd.ledgerly+json')
    .send(JSON.stringify({ name: 'A', email: 'a@example.com' }))
    .expect(201);
  expect(response.headers['x-powered-by']).toBeUndefined();
  expect(response.headers['x-content-type-options']).toBe('nosniff');
  expect(response.headers['content-security-policy']).toEqual(
    expect.any(String),
  );
});

it('logs committed money movements once and never logs headers, keys or descriptions', async () => {
  let output = '';
  const logger = pino(
    { level: 'info' },
    {
      write: (chunk: string) => {
        output += chunk;
      },
    },
  );
  const app = createApp({ logger });
  const signup = await request(app)
    .post('/v1/accounts')
    .send({ name: 'A', email: 'a@example.com' })
    .expect(201);
  const other = await createAccount({ name: 'B', email: 'b@example.com' });
  const walletId = signup.body.wallet.id;
  const apiKey: string = signup.body.apiKey;
  const admin = 'test-admin-key';
  const key = randomUUID();
  const fund = () =>
    request(app)
      .post('/v1/deposits')
      .auth(admin, { type: 'bearer' })
      .set('Idempotency-Key', key)
      .set('x-request-id', 'deposit-log')
      .send({ walletId, amountMinor: 10 });
  const first = await fund().expect(201);
  await fund().expect(200);
  await request(app)
    .post('/v1/transfers')
    .auth(apiKey, { type: 'bearer' })
    .set('Idempotency-Key', randomUUID())
    .send({
      fromWalletId: walletId,
      toWalletId: other.wallet.id,
      amountMinor: 1,
      description: apiKey,
    })
    .expect(201);
  const withdrawal = await request(app)
    .post('/v1/withdrawals')
    .auth(admin, { type: 'bearer' })
    .set('Idempotency-Key', randomUUID())
    .send({ walletId, amountMinor: 1 })
    .expect(201);
  await request(app)
    .post(`/v1/transfers/${withdrawal.body.transfer.id}/reverse`)
    .type('json')
    .auth(admin, { type: 'bearer' })
    .set('Idempotency-Key', randomUUID())
    .expect(201);
  await request(app)
    .post('/v1/transfers')
    .auth(apiKey, { type: 'bearer' })
    .set('Idempotency-Key', randomUUID())
    .send({
      fromWalletId: walletId,
      toWalletId: other.wallet.id,
      amountMinor: 999,
    })
    .expect(422);
  await request(app)
    .post('/v1/accounts')
    .type('json')
    .auth(apiKey, { type: 'bearer' })
    .send('{"secret":"' + apiKey)
    .expect(400);
  await request(app)
    .get('/v1/wallets')
    .auth('invalid-secret-key', { type: 'bearer' })
    .expect(401);
  const events = output
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((event) => event.event === 'money_movement');
  expect(events).toHaveLength(4);
  expect(events[0]).toMatchObject({
    level: 30,
    transferId: first.body.transfer.id,
    type: 'deposit',
    amount: 10,
    from: first.body.transfer.from_wallet_id,
    to: walletId,
    requestId: 'deposit-log',
    durationMs: expect.any(Number),
  });
  for (const secret of [
    apiKey,
    admin,
    other.apiKey,
    'invalid-secret-key',
    'Authorization',
    'authorization',
  ])
    expect(output).not.toContain(secret);
});
