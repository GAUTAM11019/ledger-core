import { readFileSync } from 'node:fs';
import SwaggerParser from '@apidevtools/swagger-parser';
import request from 'supertest';
import { expect, it } from 'vitest';
import { createApp } from '../src/app.js';

it('validates OpenAPI 3 and documents every API operation and money header', async () => {
  const specification = await SwaggerParser.validate('openapi.yaml');
  for (const [path, method] of [
    ['/health', 'get'],
    ['/v1/accounts', 'post'],
    ['/v1/wallets', 'get'],
    ['/v1/wallets/{id}', 'get'],
    ['/v1/wallets/{id}/entries', 'get'],
    ['/v1/transfers', 'get'],
    ['/v1/transfers', 'post'],
    ['/v1/transfers/{id}', 'get'],
    ['/v1/transfers/{id}/reverse', 'post'],
    ['/v1/deposits', 'post'],
    ['/v1/withdrawals', 'post'],
    ['/v1/admin/reconciliation', 'get'],
  ] as const)
    expect(specification.paths?.[path]?.[method]).toBeDefined();
  for (const path of [
    '/v1/transfers',
    '/v1/deposits',
    '/v1/withdrawals',
    '/v1/transfers/{id}/reverse',
  ]) {
    const operation = specification.paths?.[path]?.post;
    expect(operation?.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'Idempotency-Key',
          in: 'header',
          required: true,
        }),
      ]),
    );
    expect(operation?.responses['200']).toMatchObject({
      headers: { 'Idempotent-Replay': expect.any(Object) },
    });
  }
});

it('serves Swagger UI, local assets and both spec formats without weakening script CSP', async () => {
  const app = createApp();
  const html = await request(app).get('/docs').expect(200);
  expect(html.text).toContain('Ledgerly API documentation');
  expect(html.headers['content-security-policy']).toContain(
    "script-src 'self'",
  );
  expect(html.text).not.toMatch(/<script>(?!<)/);
  for (const asset of [
    'swagger-ui.css',
    'swagger-ui-bundle.js',
    'swagger-ui-standalone-preset.js',
    'init.js',
  ]) {
    await request(app).get(`/docs/${asset}`).expect(200);
  }
  const json = await request(app).get('/docs/openapi.json').expect(200);
  expect(json.body.openapi).toBe('3.0.3');
  expect((await request(app).get('/openapi.yaml').expect(200)).text).toBe(
    readFileSync('openapi.yaml', 'utf8'),
  );
});

it('exports a secret-free Postman walkthrough with identical replay body and key', () => {
  const collection = JSON.parse(
    readFileSync('postman_collection.json', 'utf8'),
  ) as {
    info: { schema: string };
    variable: { key: string; value: string }[];
    item: {
      name: string;
      request: {
        body?: { raw: string };
        header: { key: string; value: string }[];
      };
    }[];
  };
  expect(collection.info.schema).toContain('/v2.1.0/');
  for (const variable of collection.variable.filter((entry) =>
    entry.key.toLowerCase().includes('key'),
  ))
    expect(variable.value).toBe('');
  const first = collection.item.find((item) => item.name === 'Transfer')!;
  const replay = collection.item.find(
    (item) => item.name === 'Replay same transfer',
  )!;
  expect(replay.request.body).toEqual(first.request.body);
  expect(replay.request.header).toEqual(first.request.header);
});
