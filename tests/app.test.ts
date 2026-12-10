import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { pool } from '../src/db/pool.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import * as errors from '../src/errors.js';
import express from 'express';
import { pinoHttp } from 'pino-http';
import { logger } from '../src/logger.js';

afterEach(() => vi.restoreAllMocks());
describe('HTTP API', () => {
  it.each([
    ['23505', 409, 'CONFLICT'],
    ['23514', 422, 'UNPROCESSABLE'],
    ['40001', 503, 'SERVICE_UNAVAILABLE'],
    ['40P01', 503, 'SERVICE_UNAVAILABLE'],
  ] as const)(
    'maps PostgreSQL %s without exposing database details',
    async (code, status, errorCode) => {
      vi.spyOn(pool, 'query').mockRejectedValue({
        code,
        detail: 'private-database-value',
      });
      const response = await request(createApp()).get('/health');
      expect(response.status).toBe(status);
      expect(response.body.error.code).toBe(errorCode);
      expect(response.body.error.requestId).toBe(
        response.headers['x-request-id'],
      );
      expect(response.text).not.toContain('private-database-value');
    },
  );
  it('checks the database for health', async () => {
    const query = vi
      .spyOn(pool, 'query')
      .mockResolvedValue({ rows: [] } as never);
    const response = await request(createApp())
      .get('/health')
      .set('x-request-id', 'health-check');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'ok' });
    expect(query).toHaveBeenCalledWith('SELECT 1');
    expect(response.headers['x-request-id']).toBe('health-check');
  });
  it('returns a standard 404 with a generated request ID', async () => {
    const response = await request(createApp()).get('/missing');
    expect(response.status).toBe(404);
    expect(response.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(response.body).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Route not found',
        requestId: response.headers['x-request-id'],
      },
    });
  });
  it('hides database failure details', async () => {
    vi.spyOn(pool, 'query').mockRejectedValue(
      new Error('secret connection string'),
    );
    const response = await request(createApp()).get('/health');
    expect(response.status).toBe(500);
    expect(response.body.error).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
      requestId: response.headers['x-request-id'],
    });
  });
  it('formats malformed JSON as a validation error', async () => {
    const response = await request(createApp())
      .post('/health')
      .set('Content-Type', 'application/json')
      .send('{');
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
  });
  it.each([
    [errors.ValidationError, 400],
    [errors.UnauthorizedError, 401],
    [errors.ForbiddenError, 403],
    [errors.NotFoundError, 404],
    [errors.ConflictError, 409],
    [errors.UnprocessableError, 422],
    [errors.InsufficientFundsError, 422],
  ] as const)('formats %s', async (ErrorType, status) => {
    const app = express();
    app.use(pinoHttp({ logger, genReqId: () => 'error-test' }));
    app.get('/', () => {
      throw new ErrorType('Example', { field: 'amount' });
    });
    app.use(errorHandler);
    const response = await request(app).get('/');
    expect(response.status).toBe(status);
    expect(response.body).toEqual({
      error: {
        code: new ErrorType().code,
        message: 'Example',
        details: { field: 'amount' },
        requestId: 'error-test',
      },
    });
  });
});
