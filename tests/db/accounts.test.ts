import { createHash, randomUUID } from 'node:crypto';
import express from 'express';
import { pinoHttp } from 'pino-http';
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
import { z } from 'zod';
import { createApp } from '../../src/app.js';
import { pool } from '../../src/db/pool.js';
import { logger } from '../../src/logger.js';
import { authenticate, requireAdmin } from '../../src/middleware/auth.js';
import { errorHandler } from '../../src/middleware/error-handler.js';
import { validate } from '../../src/middleware/validate.js';
import * as apiKeys from '../../src/repositories/api-keys.repository.js';
import { externalWalletId, resetDatabase } from './database.js';

const app = createApp();
const middlewareApp = express();
middlewareApp.use(pinoHttp({ logger, genReqId: () => 'middleware-test' }));
middlewareApp.get('/auth', authenticate, (req, res) => res.json(req.auth));
middlewareApp.get('/admin', authenticate, requireAdmin, (req, res) =>
  res.json(req.auth),
);
middlewareApp.get(
  '/query',
  validate('query', z.object({ limit: z.coerce.number().int().positive() })),
  (req, res) => res.json(req.query),
);
middlewareApp.use(errorHandler);

beforeEach(async () => {
  await resetDatabase(pool);
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  try {
    await resetDatabase(pool);
  } finally {
    await pool.end();
  }
});

async function signup(email = 'alice@example.com') {
  return request(app)
    .post('/v1/accounts')
    .send({ name: 'Alice', email })
    .expect(201);
}

describe('accounts and wallet authentication', () => {
  it('creates an account, one wallet and one usable 32-byte API key', async () => {
    const response = await signup();
    const { account, wallet, apiKey } = response.body;
    expect(account).toMatchObject({
      id: expect.any(String),
      name: 'Alice',
      email: 'alice@example.com',
      created_at: expect.any(String),
    });
    expect(wallet).toMatchObject({
      id: expect.any(String),
      account_id: account.id,
      kind: 'user',
      currency: 'INR',
      balance_minor: 0,
    });
    expect(apiKey).toMatch(/^lk_[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(apiKey.slice(3), 'base64url')).toHaveLength(32);
    expect(response.headers['cache-control']).toBe('no-store');
    const keys = await pool.query('SELECT id, account_id FROM api_keys');
    expect(keys.rowCount).toBe(1);
    const auth = await request(middlewareApp)
      .get('/auth')
      .auth(apiKey, { type: 'bearer' })
      .expect(200);
    expect(auth.body).toEqual({
      accountId: account.id,
      keyId: keys.rows[0].id,
    });
    const list = await request(app)
      .get('/v1/wallets')
      .auth(apiKey, { type: 'bearer' })
      .expect(200);
    expect(list.body).toEqual({ wallets: [wallet] });
    const detail = await request(app)
      .get(`/v1/wallets/${wallet.id}`)
      .auth(apiKey, { type: 'bearer' })
      .expect(200);
    expect(detail.body).toEqual({ wallet });
    expect(JSON.stringify(list.body)).not.toContain(apiKey);
    expect(JSON.stringify(detail.body)).not.toContain(apiKey);
  });

  it('stores only the SHA-256 digest and eight-character prefix, never the plaintext key', async () => {
    const { body } = await signup();
    const stored = await pool.query('SELECT * FROM api_keys');
    expect(stored.rows[0]).toMatchObject({
      account_id: body.account.id,
      key_hash: createHash('sha256').update(body.apiKey).digest('hex'),
      key_prefix: body.apiKey.slice(0, 8),
      revoked_at: null,
    });
    for (const table of ['accounts', 'wallets', 'api_keys']) {
      const rows = await pool.query(`SELECT * FROM ${table}`);
      expect(JSON.stringify(rows.rows)).not.toContain(body.apiKey);
    }
  });

  it('returns 409 for a duplicate email without creating extra records', async () => {
    await signup();
    const response = await request(app)
      .post('/v1/accounts')
      .send({ name: 'Other', email: 'alice@example.com' })
      .expect(409);
    expect(response.body).toEqual({
      error: {
        code: 'CONFLICT',
        message: 'An account with this email already exists',
        requestId: response.headers['x-request-id'],
      },
    });
    const counts = await pool.query(
      `SELECT (SELECT COUNT(*)::int FROM accounts) AS accounts, (SELECT COUNT(*)::int FROM wallets WHERE kind = 'user') AS wallets, (SELECT COUNT(*)::int FROM api_keys) AS keys`,
    );
    expect(counts.rows).toEqual([{ accounts: 1, wallets: 1, keys: 1 }]);
  });

  it('handles simultaneous duplicate signups atomically', async () => {
    const responses = await Promise.all(
      [1, 2].map(() =>
        request(app)
          .post('/v1/accounts')
          .send({ name: 'Alice', email: 'alice@example.com' }),
      ),
    );
    expect(responses.map((response) => response.status).sort()).toEqual([
      201, 409,
    ]);
    expect((await pool.query('SELECT * FROM accounts')).rowCount).toBe(1);
    expect((await pool.query('SELECT * FROM api_keys')).rowCount).toBe(1);
  });

  it('rolls back the account and wallet when key creation fails', async () => {
    vi.spyOn(apiKeys, 'insertApiKey').mockRejectedValueOnce(
      new Error('injected key insert failure'),
    );
    await request(app)
      .post('/v1/accounts')
      .send({ name: 'Alice', email: 'alice@example.com' })
      .expect(500);
    expect((await pool.query('SELECT * FROM accounts')).rowCount).toBe(0);
    expect(
      (await pool.query(`SELECT * FROM wallets WHERE kind = 'user'`)).rowCount,
    ).toBe(0);
    expect((await pool.query('SELECT * FROM api_keys')).rowCount).toBe(0);
  });

  it.each([
    undefined,
    'Bearer invalid',
    'Basic invalid',
    'Bearer',
    'Bearer first second',
  ])('rejects missing or invalid authorization: %s', async (authorization) => {
    const call = request(app).get('/v1/wallets');
    if (authorization !== undefined) call.set('Authorization', authorization);
    const response = await call.expect(401);
    expect(response.body.error).toMatchObject({
      code: 'UNAUTHORIZED',
      requestId: response.headers['x-request-id'],
    });
  });

  it('rejects a revoked API key immediately', async () => {
    const { body } = await signup();
    await request(app)
      .get('/v1/wallets')
      .auth(body.apiKey, { type: 'bearer' })
      .expect(200);
    await pool.query(
      'UPDATE api_keys SET revoked_at = now() WHERE account_id = $1',
      [body.account.id],
    );
    await request(app)
      .get('/v1/wallets')
      .auth(body.apiKey, { type: 'bearer' })
      .expect(401);
  });

  it('hides other accounts, system wallets, and nonexistent wallets behind the same 404', async () => {
    const alice = (await signup()).body;
    const bob = (await signup('bob@example.com')).body;
    for (const id of [bob.wallet.id, externalWalletId, randomUUID()]) {
      const response = await request(app)
        .get(`/v1/wallets/${id}`)
        .auth(alice.apiKey, { type: 'bearer' })
        .expect(404);
      expect(response.body).toEqual({
        error: {
          code: 'NOT_FOUND',
          message: 'Wallet not found',
          requestId: response.headers['x-request-id'],
        },
      });
    }
    const list = await request(app)
      .get('/v1/wallets')
      .auth(alice.apiKey, { type: 'bearer' })
      .expect(200);
    expect(
      list.body.wallets.map((wallet: { id: string }) => wallet.id),
    ).toEqual([alice.wallet.id]);
  });

  it('authenticates the admin and rejects normal keys on admin-only routes', async () => {
    const admin = await request(middlewareApp)
      .get('/admin')
      .auth('test-admin-key', { type: 'bearer' })
      .expect(200);
    expect(admin.body).toEqual({ role: 'admin' });
    const user = (await signup()).body;
    const forbidden = await request(middlewareApp)
      .get('/admin')
      .auth(user.apiKey, { type: 'bearer' })
      .expect(403);
    expect(forbidden.body.error.code).toBe('FORBIDDEN');
    await request(middlewareApp)
      .get('/admin')
      .auth('test-admin-key-extra', { type: 'bearer' })
      .expect(401);
    await request(middlewareApp).get('/admin').expect(401);
    await request(app)
      .get('/v1/wallets')
      .auth('test-admin-key', { type: 'bearer' })
      .expect(403);
  });

  it.each([
    { name: '', email: 'alice@example.com' },
    { name: '  ', email: 'alice@example.com' },
    { name: 'Alice', email: 'invalid' },
    { email: 'alice@example.com' },
  ])('validates signup input %j', async (body) => {
    const response = await request(app)
      .post('/v1/accounts')
      .send(body)
      .expect(400);
    expect(response.body.error).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: {
        location: 'body',
        issues: expect.arrayContaining([
          expect.objectContaining({
            path: expect.any(Array),
            code: expect.any(String),
            message: expect.any(String),
          }),
        ]),
      },
      requestId: response.headers['x-request-id'],
    });
    expect((await pool.query('SELECT * FROM accounts')).rowCount).toBe(0);
  });

  it('validates wallet UUID parameters', async () => {
    const { body } = await signup();
    const response = await request(app)
      .get('/v1/wallets/not-a-uuid')
      .auth(body.apiKey, { type: 'bearer' })
      .expect(400);
    expect(response.body.error.details).toMatchObject({
      location: 'params',
      issues: [expect.objectContaining({ path: ['id'] })],
    });
  });

  it('validates and applies parsed query values', async () => {
    const valid = await request(middlewareApp)
      .get('/query?limit=2')
      .expect(200);
    expect(valid.body).toEqual({ limit: 2 });
    const invalid = await request(middlewareApp)
      .get('/query?limit=bad')
      .expect(400);
    expect(invalid.body.error.details).toMatchObject({
      location: 'query',
      issues: [expect.objectContaining({ path: ['limit'] })],
    });
  });

  it('never silently rounds a BIGINT balance in a JSON response', async () => {
    const { body } = await signup();
    // Serializer boundary fixture; no money-moving operation is exposed here.
    await pool.query('UPDATE wallets SET balance_minor = $1 WHERE id = $2', [
      '9007199254740993',
      body.wallet.id,
    ]);
    const response = await request(app)
      .get(`/v1/wallets/${body.wallet.id}`)
      .auth(body.apiKey, { type: 'bearer' })
      .expect(422);
    expect(response.body.error.code).toBe('UNPROCESSABLE');
  });
});
