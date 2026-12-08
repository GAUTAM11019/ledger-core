import { expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const valid = {
  DATABASE_URL: 'postgresql://localhost/ledgerly_test',
  ADMIN_API_KEY: 'secret',
};
it('applies defaults and retains only the API key hash', () => {
  const config = loadConfig(valid);
  expect(config.PORT).toBe(3000);
  expect(config.ADMIN_API_KEY_HASH).toMatch(/^[a-f0-9]{64}$/);
  expect(config).not.toHaveProperty('ADMIN_API_KEY');
});
it.each([
  { DATABASE_URL: 'https://example.com' },
  { ADMIN_API_KEY: '' },
  { PORT: '0' },
  { PORT: '3.5' },
  { LOG_LEVEL: 'invalid' },
  { NODE_ENV: 'invalid' },
])('rejects invalid configuration %j', (overrides) => {
  expect(() => loadConfig({ ...valid, ...overrides })).toThrow(
    'Invalid configuration',
  );
});
